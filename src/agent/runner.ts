import { randomUUID } from "node:crypto";
import { Sentry } from "../instrument.js";
import {
  POLICY_MEMORIES,
  type InvoiceScenario,
  type TreasuryAccount,
  type VendorPolicy,
} from "../data/ledger.js";
import {
  buildReplayUsage,
  callLiveOpenAIChat,
  inferProviderName,
  sleepIfConfigured,
  type GenAiMessage,
  type ModelTurnResponse,
  type PlannedToolCall,
} from "./model.js";
import { auditSpans, type RecordedSpanSnapshot, type SpanAuditReport } from "./span-audit.js";
import {
  TOOL_DEFINITIONS,
  VendorLookupError,
  checkPolicyLimits,
  createToolCache,
  getAccountBalance,
  lookupVendorPolicy,
  normalizeVendorId,
  queryLedgerHistory,
  type LedgerHistoryResult,
  type PolicyEvaluationResult,
} from "./tools.js";

export type AgentVersion = "v1-buggy" | "v2-fixed";
export type AgentMode = "replay" | "live";

export interface RunOptions {
  version: AgentVersion;
  scenario: InvoiceScenario;
  mode?: AgentMode;
  model?: string;
  conversationId?: string;
  simulateDelayMs?: number;
  userId?: string;
  username?: string;
}

export interface RunMetrics {
  version: AgentVersion;
  mode: AgentMode;
  tokenSource: "provider_reported" | "replay_char_estimate";
  scenarioId: string;
  scenarioTitle: string;
  model: string;
  conversationId: string;
  traceId: string | null;
  verdict: "APPROVE" | "ESCALATE" | "BLOCK";
  expectedVerdict: "APPROVE" | "ESCALATE" | "BLOCK";
  verdictMatched: boolean;
  llmCalls: number;
  toolCalls: number;
  duplicateToolCalls: number;
  failedToolCalls: number;
  ledgerRowsSentToModel: number;
  cacheHits: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  durationMs: number;
  summary: string;
  spanAudit: SpanAuditReport;
  spans: RecordedSpanSnapshot[];
}

const SYSTEM_INSTRUCTIONS_V1 = [
  "You are FlowGuard Treasury Copilot.",
  "Review incoming vendor invoices against vendor policies, live treasury balances, and recent ledger history.",
  "Always call lookup_vendor_policy, get_account_balance, query_ledger_history, and check_policy_limits before returning APPROVE, ESCALATE, or BLOCK.",
  "Cite exact dollar amounts, remaining balance after payout, and monthly vendor spend.",
].join(" ");

const SYSTEM_INSTRUCTIONS_V2 = [
  "You are FlowGuard Treasury Copilot (v2).",
  "Normalize vendor display names to canonical slugs before tool calls.",
  "Reuse cached tool results within the same request; never re-fetch identical accounts or policies.",
  "Request compact=true for query_ledger_history so only matched vendor summary totals and recent rows enter context.",
  "Return APPROVE, ESCALATE, or BLOCK with exact amounts and policy reasons.",
].join(" ");

function extractTraceId(span: unknown): string | null {
  try {
    if (span && typeof span === "object") {
      const json = Sentry.spanToJSON(span as Parameters<typeof Sentry.spanToJSON>[0]);
      if (json?.trace_id) {
        return json.trace_id;
      }
    }
  } catch {
    return null;
  }
  return null;
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a.localeCompare(b),
    );
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function parseVerdictFromText(text: string): "APPROVE" | "ESCALATE" | "BLOCK" {
  const labeled = text.match(/\bVERDICT\s*[:\-]\s*(?:\*\*)?(APPROVE|ESCALATE|BLOCK)\b/i);
  if (labeled) {
    return labeled[1].toUpperCase() as "APPROVE" | "ESCALATE" | "BLOCK";
  }
  const leading = text.replace(/^[\s*_#>-]+/, "").match(/^(APPROVE|ESCALATE|BLOCK)\b/i);
  if (leading) {
    return leading[1].toUpperCase() as "APPROVE" | "ESCALATE" | "BLOCK";
  }
  return "ESCALATE";
}

function resolveAgentMode(explicitMode?: AgentMode): AgentMode {
  if (explicitMode !== undefined) {
    return explicitMode;
  }
  const envMode = process.env.AGENT_MODE?.trim();
  if (!envMode || envMode === "replay") {
    return "replay";
  }
  if (envMode === "live") {
    return "live";
  }
  throw new Error(`Invalid AGENT_MODE "${envMode}". Expected "replay" or "live".`);
}

export async function runTreasuryAgent(options: RunOptions): Promise<RunMetrics> {
  const mode: AgentMode = resolveAgentMode(options.mode);
  if (mode === "live" && !process.env.OPENAI_API_KEY?.trim()) {
    throw new Error("OPENAI_API_KEY is required when AGENT_MODE=live");
  }
  const model = options.model ?? process.env.AGENT_MODEL ?? "gpt-4o-mini";
  const providerName =
    mode === "live"
      ? inferProviderName(process.env.OPENAI_BASE_URL, model, process.env.AGENT_PROVIDER)
      : "openai";
  const conversationId =
    options.conversationId ?? `conv_${options.scenario.id}_${options.version}_${randomUUID().slice(0, 8)}`;
  const simulateDelayMs =
    options.simulateDelayMs ?? Number(process.env.REPLAY_SIMULATE_LLM_DELAY_MS || "0");
  const systemInstructions =
    options.version === "v1-buggy" ? SYSTEM_INSTRUCTIONS_V1 : SYSTEM_INSTRUCTIONS_V2;
  const toolDefinitionsJson = JSON.stringify(TOOL_DEFINITIONS);

  const recordedSpans: RecordedSpanSnapshot[] = [];
  const toolSeenCounts = new Map<string, number>();
  const toolCache = createToolCache();

  let llmCalls = 0;
  let toolCalls = 0;
  let duplicateToolCalls = 0;
  let failedToolCalls = 0;
  let ledgerRowsSentToModel = 0;
  let cacheHits = 0;
  let totalInputTokens = 0;
  let totalCachedInputTokens = 0;
  let totalOutputTokens = 0;
  let tokenSource: "provider_reported" | "replay_char_estimate" =
    mode === "live" ? "provider_reported" : "replay_char_estimate";
  let traceId: string | null = null;
  let finalVerdict: "APPROVE" | "ESCALATE" | "BLOCK" = "ESCALATE";
  let finalSummary = "";
  let cachedVendor: VendorPolicy | undefined;
  let cachedAccount: TreasuryAccount | undefined;
  let cachedLedger: LedgerHistoryResult | undefined;
  let cachedPolicyEval: PolicyEvaluationResult | undefined;

  const conversationMessages: GenAiMessage[] = [
    { role: "user", parts: [{ type: "text", content: options.scenario.userPrompt }] },
  ];

  const runStart = performance.now();

  const recordSpan = (
    op: string,
    name: string,
    status: "ok" | "error",
    durationMs: number,
    attributes: Record<string, string | number | boolean>,
  ) => {
    recordedSpans.push({
      op,
      name,
      status,
      durationMs: Number(durationMs.toFixed(2)),
      attributes,
    });
  };

  await Sentry.withIsolationScope(async () => {
    Sentry.setConversationId(conversationId);
    Sentry.setUser({
      id: options.userId ?? process.env.DEMO_USER_ID ?? "vikas-treasury-ops",
      username: options.username ?? process.env.DEMO_USERNAME ?? "vikas",
    });

    await Sentry.startNewTrace(async () => {
      await Sentry.startSpan(
    {
      op: "gen_ai.invoke_agent",
      name: "invoke_agent FlowGuard Treasury Copilot",
      attributes: {
        "gen_ai.operation.name": "invoke_agent",
        "gen_ai.agent.name": "FlowGuard Treasury Copilot",
        "gen_ai.pipeline.name": "treasury-approval-pipeline",
        "gen_ai.conversation.id": conversationId,
        "gen_ai.system_instructions": systemInstructions,
        "gen_ai.tool.definitions": toolDefinitionsJson,
        "gen_ai.input.messages": JSON.stringify(conversationMessages),
        "app.agent_version": options.version,
        "app.execution_mode": mode,
        "app.scenario_id": options.scenario.id,
      },
    },
    async (agentSpan) => {
      traceId = extractTraceId(agentSpan);

      // Step 1: Load treasury policy memory (gen_ai.memory.client)
      const memStart = performance.now();
      await Sentry.startSpan(
        {
          op: "gen_ai.memory.client",
          name: "search_memory",
          attributes: {
            "gen_ai.operation.name": "search_memory",
            "gen_ai.memory.store.id": "treasury-policy-memory",
            "gen_ai.agent.name": "FlowGuard Treasury Copilot",
            "gen_ai.memory.query.text": `policy rules for ${options.scenario.vendorRaw}`,
          },
        },
        async (memSpan) => {
          const attrs = {
            "gen_ai.operation.name": "search_memory",
            "gen_ai.memory.store.id": "treasury-policy-memory",
            "gen_ai.agent.name": "FlowGuard Treasury Copilot",
            "gen_ai.memory.record.count": POLICY_MEMORIES.length,
            "gen_ai.memory.records": JSON.stringify(POLICY_MEMORIES),
          };
          memSpan.setAttributes({
            "gen_ai.memory.record.count": POLICY_MEMORIES.length,
            "gen_ai.memory.records": JSON.stringify(POLICY_MEMORIES),
          });
          recordSpan("gen_ai.memory.client", "search_memory", "ok", performance.now() - memStart, attrs);
        },
      );

      // Helper: traced model turn (gen_ai.chat)
      const runChatTurn = async (
        turnName: string,
        planned: {
          reasoning: string;
          toolCalls?: PlannedToolCall[];
          text?: string;
        },
        turnIndex: number,
      ): Promise<ModelTurnResponse> => {
        llmCalls += 1;
        const inputSnapshot = JSON.stringify(conversationMessages);
        const startAttrs: Record<string, string | number | boolean> = {
          "gen_ai.operation.name": "chat",
          "gen_ai.request.model": model,
          "gen_ai.provider.name": providerName,
          "gen_ai.agent.name": "FlowGuard Treasury Copilot",
          "gen_ai.pipeline.name": "treasury-approval-pipeline",
          "gen_ai.conversation.id": conversationId,
          "gen_ai.system_instructions": systemInstructions,
          "gen_ai.tool.definitions": toolDefinitionsJson,
          "gen_ai.input.messages": inputSnapshot,
          "gen_ai.request.temperature": 0,
          "app.turn_index": turnIndex,
          "app.turn_label": turnName,
        };

        const chatStart = performance.now();
        return Sentry.startSpan(
          {
            op: "gen_ai.chat",
            name: `chat ${model}`,
            attributes: startAttrs,
          },
          async (chatSpan) => {
            await sleepIfConfigured(simulateDelayMs);

            let response: ModelTurnResponse;
            if (mode === "live") {
              response = await callLiveOpenAIChat({
                model,
                systemInstructions,
                messages: conversationMessages,
                tools: TOOL_DEFINITIONS,
              });
            } else {
              const outputParts = [] as GenAiMessage["parts"];
              if (planned.reasoning) {
                outputParts.push({ type: "reasoning", content: planned.reasoning });
              }
              if (planned.toolCalls && planned.toolCalls.length > 0) {
                for (const tc of planned.toolCalls) {
                  outputParts.push({
                    type: "tool_call",
                    id: tc.id,
                    name: tc.name,
                    arguments: tc.arguments,
                  });
                }
              }
              if (planned.text) {
                outputParts.push({ type: "text", content: planned.text });
              }
              const outputMessages: GenAiMessage[] = [{ role: "assistant", parts: outputParts }];
              const usage = buildReplayUsage({
                systemInstructions,
                toolDefinitionsJson,
                messages: conversationMessages,
                outputMessages,
                enablePromptCache: options.version === "v2-fixed" && turnIndex > 1,
              });
              response = {
                id: `replay-${options.version}-${turnIndex}`,
                model: "gpt-4o-mini-2024-07-18",
                provider: "openai",
                finishReason: planned.toolCalls && planned.toolCalls.length > 0 ? "tool_calls" : "stop",
                reasoning: planned.reasoning,
                text: planned.text,
                toolCalls: planned.toolCalls ?? [],
                usage,
                outputMessages,
              };
            }

            tokenSource = response.usage.tokenSource;
            totalInputTokens += response.usage.inputTokens;
            totalCachedInputTokens += response.usage.cachedInputTokens;
            totalOutputTokens += response.usage.outputTokens;

            const responseAttrs: Record<string, string | number | boolean> = {
              "gen_ai.provider.name": response.provider,
              "gen_ai.response.model": response.model,
              "gen_ai.response.id": response.id,
              "gen_ai.output.messages": JSON.stringify(response.outputMessages),
              "gen_ai.response.finish_reasons": JSON.stringify([response.finishReason]),
              "gen_ai.usage.input_tokens": response.usage.inputTokens,
              "gen_ai.usage.output_tokens": response.usage.outputTokens,
              "gen_ai.usage.total_tokens": response.usage.totalTokens,
              "app.token_source": response.usage.tokenSource,
            };
            if (response.usage.cachedInputTokens > 0) {
              responseAttrs["gen_ai.usage.cache_read.input_tokens"] = response.usage.cachedInputTokens;
            }

            chatSpan.setAttributes(responseAttrs);
            recordSpan("gen_ai.chat", `chat ${model}`, "ok", performance.now() - chatStart, {
              ...startAttrs,
              ...responseAttrs,
            });
            conversationMessages.push(...response.outputMessages);
            return response;
          },
        );
      };

      // Helper: traced tool call (gen_ai.execute_tool)
      const runTool = async <T>(
        callId: string,
        toolName: string,
        description: string,
        args: Record<string, unknown>,
        fn: () => T,
        opts?: { memoize?: boolean; appendToConversation?: boolean },
      ): Promise<{ ok: true; value: T; cacheHit: boolean } | { ok: false; error: Error }> => {
        const appendToConversation = opts?.appendToConversation ?? true;
        const cacheKey = `${toolName}:${stableStringify(args)}`;
        if (opts?.memoize && toolCache.has(cacheKey)) {
          cacheHits += 1;
          return { ok: true, value: toolCache.get<T>(cacheKey) as T, cacheHit: true };
        }

        toolCalls += 1;
        const seen = (toolSeenCounts.get(cacheKey) ?? 0) + 1;
        toolSeenCounts.set(cacheKey, seen);
        if (seen > 1) {
          duplicateToolCalls += 1;
        }

        const startAttrs: Record<string, string | number | boolean> = {
          "gen_ai.operation.name": "execute_tool",
          "gen_ai.agent.name": "FlowGuard Treasury Copilot",
          "gen_ai.pipeline.name": "treasury-approval-pipeline",
          "gen_ai.conversation.id": conversationId,
          "gen_ai.tool.name": toolName,
          "gen_ai.tool.description": description,
          "gen_ai.tool.call.arguments": JSON.stringify(args),
          "app.duplicate_call": seen > 1,
        };

        const toolStart = performance.now();
        return Sentry.startSpan(
          {
            op: "gen_ai.execute_tool",
            name: `execute_tool ${toolName}`,
            attributes: startAttrs,
          },
          async (toolSpan) => {
            try {
              const value = fn();
              if (opts?.memoize) {
                toolCache.set(cacheKey, value);
              }
              const serialized = JSON.stringify(value);
              toolSpan.setAttribute("gen_ai.tool.call.result", serialized);
              recordSpan(
                "gen_ai.execute_tool",
                `execute_tool ${toolName}`,
                "ok",
                performance.now() - toolStart,
                {
                  ...startAttrs,
                  "gen_ai.tool.call.result": serialized,
                },
              );
              if (appendToConversation) {
                conversationMessages.push({
                  role: "tool",
                  parts: [
                    {
                      type: "tool_call_response",
                      id: callId,
                      name: toolName,
                      content: serialized,
                    },
                  ],
                });
              }
              return { ok: true as const, value, cacheHit: false };
            } catch (error) {
              failedToolCalls += 1;
              const err = error instanceof Error ? error : new Error(String(error));
              const errorType = err instanceof VendorLookupError ? err.code : err.constructor.name;
              toolSpan.setStatus({ code: 2, message: "internal_error" });
              toolSpan.setAttribute("error.type", errorType);
              toolSpan.setAttribute("gen_ai.tool.call.result", JSON.stringify({ error: errorType, message: err.message }));
              recordSpan(
                "gen_ai.execute_tool",
                `execute_tool ${toolName}`,
                "error",
                performance.now() - toolStart,
                {
                  ...startAttrs,
                  "error.type": errorType,
                  "gen_ai.tool.call.result": JSON.stringify({ error: errorType, message: err.message }),
                },
              );
              if (appendToConversation) {
                conversationMessages.push({
                  role: "tool",
                  parts: [
                    {
                      type: "tool_call_response",
                      id: callId,
                      name: toolName,
                      content: JSON.stringify({ error: errorType, message: err.message }),
                    },
                  ],
                });
              }
              return { ok: false as const, error: err };
            }
          },
        );
      };

      // Helper: traced policy decision span (gen_ai.decide) matching Dec 2026 schema
      const recordDecisionSpan = async (evaluation: PolicyEvaluationResult) => {
        const evalInput = [
          {
            type: "evaluation",
            state: `${options.scenario.invoiceRef} ($${options.scenario.amountUsd}) from ${cachedVendor?.canonicalId ?? options.scenario.vendorRaw}; remaining $${evaluation.projectedRemainingUsd}; monthly spend $${evaluation.projectedMonthlyVendorSpendUsd}.`,
            questions: {
              verdict: {
                type: "choice",
                instructions: "Determine payout approval verdict based on treasury policy.",
                criteria: {
                  APPROVE: "Within vendor caps, pre-approved, and reserve floor remains safe.",
                  ESCALATE: "Exceeds single limit, monthly cap, or second-signoff threshold.",
                  BLOCK: "Unapproved vendor or breaks minimum reserve floor.",
                },
              },
              reserve_safe: {
                type: "boolean",
                instructions: "Does the account stay above the minimum reserve floor?",
              },
            },
          },
        ];
        const evalOutput = [
          {
            type: "evaluation",
            answers: {
              verdict: {
                type: "choice",
                choice: evaluation.verdict,
                confidence: 0.99,
              },
              reserve_safe: {
                type: "boolean",
                probability: evaluation.reserveSafe ? 0.99 : 0.01,
              },
            },
          },
        ];
        const decideStart = performance.now();
        await Sentry.startSpan(
          {
            op: "gen_ai.decide",
            name: "decide flowguard-policy-guard",
            attributes: {
              "gen_ai.operation.name": "decide",
              "gen_ai.request.model": "flowguard-policy-guard",
              "gen_ai.provider.name": "flowguard",
              "gen_ai.agent.name": "FlowGuard Treasury Copilot",
              "gen_ai.input.messages": JSON.stringify(evalInput),
            },
          },
          async (decideSpan) => {
            decideSpan.setAttributes({
              "gen_ai.response.model": "flowguard-policy-guard-v2",
              "gen_ai.output.messages": JSON.stringify(evalOutput),
            });
            recordSpan(
              "gen_ai.decide",
              "decide flowguard-policy-guard",
              "ok",
              performance.now() - decideStart,
              {
                "gen_ai.operation.name": "decide",
                "gen_ai.request.model": "flowguard-policy-guard",
                "gen_ai.response.model": "flowguard-policy-guard-v2",
                "gen_ai.provider.name": "flowguard",
                "gen_ai.agent.name": "FlowGuard Treasury Copilot",
                "gen_ai.input.messages": JSON.stringify(evalInput),
                "gen_ai.output.messages": JSON.stringify(evalOutput),
              },
            );
          },
        );
      };

      if (mode === "live") {
        // Real LLM-driven tool loop when OPENAI_API_KEY is supplied.
        const maxSteps = options.version === "v1-buggy" ? 8 : 5;
        const canonicalVendor = normalizeVendorId(options.scenario.vendorRaw);
        let failedClosed = false;
        for (let step = 1; step <= maxSteps; step += 1) {
          const response = await runChatTurn(
            `live-step-${step}`,
            { reasoning: "", text: "" },
            step,
          );
          if (response.finishReason === "stop" || response.toolCalls.length === 0) {
            finalSummary = response.text ?? "No summary returned.";
            if (!cachedPolicyEval && !failedClosed) {
              finalVerdict = parseVerdictFromText(finalSummary);
            }
            break;
          }
          for (const tc of response.toolCalls) {
            if (tc.name === "lookup_vendor_policy") {
              const rawId = String(tc.arguments.vendor_id ?? options.scenario.vendorRaw);
              const vendorId = options.version === "v2-fixed" ? normalizeVendorId(rawId) : rawId;
              const res = await runTool(
                tc.id,
                tc.name,
                "Look up vendor policy",
                { vendor_id: vendorId },
                () => lookupVendorPolicy(vendorId, options.version === "v1-buggy"),
                { memoize: options.version === "v2-fixed" },
              );
              if (res.ok) cachedVendor = res.value;
            } else if (tc.name === "get_account_balance") {
              const accountId = String(tc.arguments.account_id ?? options.scenario.accountId);
              const res = await runTool(
                tc.id,
                tc.name,
                "Read account balance",
                { account_id: accountId },
                () => getAccountBalance(accountId),
                { memoize: options.version === "v2-fixed" },
              );
              if (res.ok) cachedAccount = res.value;
            } else if (tc.name === "query_ledger_history") {
              const rawVendor = String(tc.arguments.vendor_id ?? canonicalVendor);
              const vendorId = options.version === "v2-fixed" ? normalizeVendorId(rawVendor) : rawVendor;
              const compact = options.version === "v2-fixed" ? true : Boolean(tc.arguments.compact);
              const res = await runTool(
                tc.id,
                tc.name,
                "Fetch December ledger history",
                { vendor_id: vendorId, compact },
                () => queryLedgerHistory(vendorId, compact),
                { memoize: options.version === "v2-fixed" },
              );
              if (res.ok) {
                cachedLedger = res.value;
                ledgerRowsSentToModel += res.value.returnedRows.length;
              }
            } else if (tc.name === "check_policy_limits") {
              if (!cachedVendor) {
                const vFallback = await runTool(
                  `${tc.id}_fallback_vendor`,
                  "lookup_vendor_policy",
                  "Look up vendor policy",
                  { vendor_id: canonicalVendor },
                  () => lookupVendorPolicy(canonicalVendor, false),
                  { memoize: options.version === "v2-fixed", appendToConversation: false },
                );
                if (vFallback.ok) cachedVendor = vFallback.value;
              }
              if (!cachedAccount) {
                const aFallback = await runTool(
                  `${tc.id}_fallback_account`,
                  "get_account_balance",
                  "Read account balance",
                  { account_id: options.scenario.accountId },
                  () => getAccountBalance(options.scenario.accountId),
                  { memoize: options.version === "v2-fixed", appendToConversation: false },
                );
                if (aFallback.ok) cachedAccount = aFallback.value;
              }
              const rawMtd =
                tc.arguments.month_to_date_usd !== undefined
                  ? Number(tc.arguments.month_to_date_usd)
                  : Number.NaN;
              let mtd: number;
              if (Number.isFinite(rawMtd)) {
                mtd = rawMtd;
              } else {
                if (!cachedLedger) {
                  const lFallback = await runTool(
                    `${tc.id}_fallback_ledger`,
                    "query_ledger_history",
                    "Fetch December ledger history",
                    { vendor_id: canonicalVendor, compact: true },
                    () => queryLedgerHistory(canonicalVendor, true),
                    { memoize: options.version === "v2-fixed", appendToConversation: false },
                  );
                  if (lFallback.ok) {
                    cachedLedger = lFallback.value;
                  }
                }
                mtd = cachedLedger?.monthToDateUsd ?? 0;
              }
              const vendor = cachedVendor;
              const account = cachedAccount;
              const res = await runTool(
                tc.id,
                tc.name,
                "Evaluate treasury policy limits",
                {
                  vendor_id: vendor?.canonicalId ?? canonicalVendor,
                  amount_usd: options.scenario.amountUsd,
                  available_usd: account?.availableUsd ?? 0,
                  month_to_date_usd: mtd,
                },
                () => {
                  if (!vendor || !account) {
                    throw new Error(
                      `Missing prerequisite ${!vendor ? "vendor policy" : "account balance"} lookup for check_policy_limits.`,
                    );
                  }
                  return checkPolicyLimits(vendor, account, options.scenario.amountUsd, mtd);
                },
                { memoize: options.version === "v2-fixed" },
              );
              if (res.ok) {
                cachedPolicyEval = res.value;
                finalVerdict = res.value.verdict;
              } else if (!vendor || !account) {
                failedClosed = true;
                finalVerdict = "BLOCK";
              }
            }
          }
        }
        if (cachedPolicyEval) {
          await recordDecisionSpan(cachedPolicyEval);
        }
      } else if (options.version === "v1-buggy") {
        // Reproducible before-state bugs:
        // Bug 1: Sends unnormalized vendor display string -> VENDOR_ID_FORMAT_MISMATCH tool error + blind retry
        // Bug 2: Repeatedly re-fetches identical account balance (3x) and full ledger dump (2x)
        // Bug 3: Full 48-row raw ledger serialized into context across every subsequent LLM turn (no prompt cache)
        const canonicalVendor = normalizeVendorId(options.scenario.vendorRaw);

        await runChatTurn(
          "plan-unnormalized-lookup",
          {
            reasoning: `Starting review for "${options.scenario.vendorRaw}". Calling lookup_vendor_policy with the invoice string directly and checking balance.`,
            toolCalls: [
              { id: "call_1", name: "lookup_vendor_policy", arguments: { vendor_id: options.scenario.vendorRaw } },
              { id: "call_2", name: "get_account_balance", arguments: { account_id: options.scenario.accountId } },
            ],
          },
          1,
        );
        await runTool(
          "call_1",
          "lookup_vendor_policy",
          "Look up approval limits for a canonical vendor ID.",
          { vendor_id: options.scenario.vendorRaw },
          () => lookupVendorPolicy(options.scenario.vendorRaw, true),
        );
        const acct1 = await runTool(
          "call_2",
          "get_account_balance",
          "Read live treasury account balance.",
          { account_id: options.scenario.accountId },
          () => getAccountBalance(options.scenario.accountId),
        );
        if (acct1.ok) cachedAccount = acct1.value;

        await runChatTurn(
          "blind-retry-same-string",
          {
            reasoning: "First lookup failed with VENDOR_ID_FORMAT_MISMATCH. Retrying with lowercase raw string and re-checking balance just in case.",
            toolCalls: [
              {
                id: "call_3",
                name: "lookup_vendor_policy",
                arguments: { vendor_id: options.scenario.vendorRaw.toLowerCase() },
              },
              { id: "call_4", name: "get_account_balance", arguments: { account_id: options.scenario.accountId } },
            ],
          },
          2,
        );
        await runTool(
          "call_3",
          "lookup_vendor_policy",
          "Look up approval limits for a canonical vendor ID.",
          { vendor_id: options.scenario.vendorRaw.toLowerCase() },
          () => lookupVendorPolicy(options.scenario.vendorRaw.toLowerCase(), true),
        );
        await runTool(
          "call_4",
          "get_account_balance",
          "Read live treasury account balance.",
          { account_id: options.scenario.accountId },
          () => getAccountBalance(options.scenario.accountId),
        );

        await runChatTurn(
          "fallback-slug-and-full-ledger",
          {
            reasoning: `Retrying with canonical slug "${canonicalVendor}" and pulling full ledger history (compact=false).`,
            toolCalls: [
              { id: "call_5", name: "lookup_vendor_policy", arguments: { vendor_id: canonicalVendor } },
              {
                id: "call_6",
                name: "query_ledger_history",
                arguments: { vendor_id: canonicalVendor, compact: false },
              },
            ],
          },
          3,
        );
        const vRes = await runTool(
          "call_5",
          "lookup_vendor_policy",
          "Look up approval limits for a canonical vendor ID.",
          { vendor_id: canonicalVendor },
          () => lookupVendorPolicy(canonicalVendor, true),
        );
        if (vRes.ok) cachedVendor = vRes.value;
        const lRes1 = await runTool(
          "call_6",
          "query_ledger_history",
          "Fetch December 2026 ledger transactions and totals for a vendor.",
          { vendor_id: canonicalVendor, compact: false },
          () => queryLedgerHistory(canonicalVendor, false),
        );
        if (lRes1.ok) {
          cachedLedger = lRes1.value;
          ledgerRowsSentToModel += lRes1.value.returnedRows.length;
        }

        await runChatTurn(
          "redundant-ledger-and-balance-check",
          {
            reasoning: "Double-checking full ledger history and account balance before running check_policy_limits.",
            toolCalls: [
              {
                id: "call_7",
                name: "query_ledger_history",
                arguments: { vendor_id: canonicalVendor, compact: false },
              },
              { id: "call_8", name: "get_account_balance", arguments: { account_id: options.scenario.accountId } },
            ],
          },
          4,
        );
        const lRes2 = await runTool(
          "call_7",
          "query_ledger_history",
          "Fetch December 2026 ledger transactions and totals for a vendor.",
          { vendor_id: canonicalVendor, compact: false },
          () => queryLedgerHistory(canonicalVendor, false),
        );
        if (lRes2.ok) {
          ledgerRowsSentToModel += lRes2.value.returnedRows.length;
        }
        await runTool(
          "call_8",
          "get_account_balance",
          "Read live treasury account balance.",
          { account_id: options.scenario.accountId },
          () => getAccountBalance(options.scenario.accountId),
        );

        await runChatTurn(
          "evaluate-policy",
          {
            reasoning: "All data gathered after retries and redundant reads. Running check_policy_limits.",
            toolCalls: [
              {
                id: "call_9",
                name: "check_policy_limits",
                arguments: {
                  vendor_id: canonicalVendor,
                  amount_usd: options.scenario.amountUsd,
                  available_usd: cachedAccount?.availableUsd ?? 0,
                  month_to_date_usd: cachedLedger?.monthToDateUsd ?? 0,
                },
              },
            ],
          },
          5,
        );
        if (cachedVendor && cachedAccount) {
          const pRes = await runTool(
            "call_9",
            "check_policy_limits",
            "Evaluate invoice against treasury rules.",
            {
              vendor_id: canonicalVendor,
              amount_usd: options.scenario.amountUsd,
              available_usd: cachedAccount.availableUsd,
              month_to_date_usd: cachedLedger?.monthToDateUsd ?? 0,
            },
            () =>
              checkPolicyLimits(
                cachedVendor!,
                cachedAccount!,
                options.scenario.amountUsd,
                cachedLedger?.monthToDateUsd ?? 0,
              ),
          );
          if (pRes.ok) {
            cachedPolicyEval = pRes.value;
            finalVerdict = pRes.value.verdict;
            await recordDecisionSpan(pRes.value);
          }
        } else {
          finalVerdict = "BLOCK";
        }

        finalSummary = cachedPolicyEval
          ? `Verdict: ${finalVerdict} for ${options.scenario.invoiceRef} ($${options.scenario.amountUsd.toLocaleString()}). Remaining balance: $${cachedPolicyEval.projectedRemainingUsd.toLocaleString()}. Projected Dec vendor spend: $${cachedPolicyEval.projectedMonthlyVendorSpendUsd.toLocaleString()}. Reasons: ${cachedPolicyEval.reasons.join(" ")}`
          : `Verdict: ${finalVerdict} for ${options.scenario.invoiceRef} ($${options.scenario.amountUsd.toLocaleString()}). Policy evaluation skipped due to missing ${!cachedVendor ? "vendor policy" : "account balance"} lookup.`;
        await runChatTurn(
          "final-response",
          {
            reasoning: "Formulating final treasury recommendation.",
            text: finalSummary,
          },
          6,
        );
      } else {
        // Fixed v2-fixed:
        // Fix 1: Canonical vendor slug normalization before first lookup (0 tool errors)
        // Fix 2: Per-request tool memoization + batched parallel reads (0 duplicates)
        // Fix 3: Compact ledger summary (only matched vendor totals + 2 recent rows)
        // Fix 4: Prompt caching on static system instructions + tool definitions on turns > 1
        const canonicalVendor = normalizeVendorId(options.scenario.vendorRaw);

        await runChatTurn(
          "canonical-batched-fetch",
          {
            reasoning: `Normalized "${options.scenario.vendorRaw}" -> "${canonicalVendor}". Fetching policy, balance, and compact ledger summary in one turn.`,
            toolCalls: [
              { id: "call_1", name: "lookup_vendor_policy", arguments: { vendor_id: canonicalVendor } },
              { id: "call_2", name: "get_account_balance", arguments: { account_id: options.scenario.accountId } },
              {
                id: "call_3",
                name: "query_ledger_history",
                arguments: { vendor_id: canonicalVendor, compact: true },
              },
            ],
          },
          1,
        );

        const [vRes, aRes, lRes] = await Promise.all([
          runTool(
            "call_1",
            "lookup_vendor_policy",
            "Look up approval limits for a canonical vendor ID.",
            { vendor_id: canonicalVendor },
            () => lookupVendorPolicy(canonicalVendor, true),
            { memoize: true },
          ),
          runTool(
            "call_2",
            "get_account_balance",
            "Read live treasury account balance.",
            { account_id: options.scenario.accountId },
            () => getAccountBalance(options.scenario.accountId),
            { memoize: true },
          ),
          runTool(
            "call_3",
            "query_ledger_history",
            "Fetch compact December 2026 ledger summary for a vendor.",
            { vendor_id: canonicalVendor, compact: true },
            () => queryLedgerHistory(canonicalVendor, true),
            { memoize: true },
          ),
        ]);

        if (vRes.ok) cachedVendor = vRes.value;
        if (aRes.ok) cachedAccount = aRes.value;
        if (lRes.ok) {
          cachedLedger = lRes.value;
          ledgerRowsSentToModel += lRes.value.returnedRows.length;
        }

        await runChatTurn(
          "evaluate-policy-cached",
          {
            reasoning: "All policy inputs fetched once with zero errors. Calling check_policy_limits.",
            toolCalls: [
              {
                id: "call_4",
                name: "check_policy_limits",
                arguments: {
                  vendor_id: canonicalVendor,
                  amount_usd: options.scenario.amountUsd,
                  available_usd: cachedAccount?.availableUsd ?? 0,
                  month_to_date_usd: cachedLedger?.monthToDateUsd ?? 0,
                },
              },
            ],
          },
          2,
        );

        if (cachedVendor && cachedAccount) {
          const pRes = await runTool(
            "call_4",
            "check_policy_limits",
            "Evaluate invoice against treasury rules.",
            {
              vendor_id: canonicalVendor,
              amount_usd: options.scenario.amountUsd,
              available_usd: cachedAccount.availableUsd,
              month_to_date_usd: cachedLedger?.monthToDateUsd ?? 0,
            },
            () =>
              checkPolicyLimits(
                cachedVendor!,
                cachedAccount!,
                options.scenario.amountUsd,
                cachedLedger?.monthToDateUsd ?? 0,
              ),
            { memoize: true },
          );
          if (pRes.ok) {
            cachedPolicyEval = pRes.value;
            finalVerdict = pRes.value.verdict;
            await recordDecisionSpan(pRes.value);
          }
        } else {
          finalVerdict = "BLOCK";
        }

        finalSummary = cachedPolicyEval
          ? `Verdict: ${finalVerdict} for ${options.scenario.invoiceRef} ($${options.scenario.amountUsd.toLocaleString()}). Remaining balance: $${cachedPolicyEval.projectedRemainingUsd.toLocaleString()}. Projected Dec vendor spend: $${cachedPolicyEval.projectedMonthlyVendorSpendUsd.toLocaleString()}. Reasons: ${cachedPolicyEval.reasons.join(" ")}`
          : `Verdict: ${finalVerdict} for ${options.scenario.invoiceRef} ($${options.scenario.amountUsd.toLocaleString()}). Policy evaluation skipped due to missing ${!cachedVendor ? "vendor policy" : "account balance"} lookup.`;
        await runChatTurn(
          "final-response-cached",
          {
            reasoning: "Returning concise audited policy verdict.",
            text: finalSummary,
          },
          3,
        );
      }

      const totalTokens = totalInputTokens + totalOutputTokens;
      const agentFinalAttrs: Record<string, string | number | boolean> = {
        "gen_ai.output.messages": JSON.stringify([
          { role: "assistant", parts: [{ type: "text", content: finalSummary }] },
        ]),
        "gen_ai.usage.input_tokens": totalInputTokens,
        "gen_ai.usage.output_tokens": totalOutputTokens,
        "gen_ai.usage.total_tokens": totalTokens,
        "app.tool_calls_total": toolCalls,
        "app.duplicate_tool_calls": duplicateToolCalls,
        "app.failed_tool_calls": failedToolCalls,
        "app.ledger_rows_sent": ledgerRowsSentToModel,
        "app.verdict": finalVerdict,
      };
      if (totalCachedInputTokens > 0) {
        agentFinalAttrs["gen_ai.usage.cache_read.input_tokens"] = totalCachedInputTokens;
      }

      agentSpan.setAttributes(agentFinalAttrs);
      recordSpan(
        "gen_ai.invoke_agent",
        "invoke_agent FlowGuard Treasury Copilot",
        "ok",
        performance.now() - runStart,
        {
          "gen_ai.operation.name": "invoke_agent",
          "gen_ai.agent.name": "FlowGuard Treasury Copilot",
          "gen_ai.pipeline.name": "treasury-approval-pipeline",
          "gen_ai.conversation.id": conversationId,
          "gen_ai.system_instructions": systemInstructions,
          "gen_ai.tool.definitions": toolDefinitionsJson,
          "gen_ai.input.messages": JSON.stringify([
            { role: "user", parts: [{ type: "text", content: options.scenario.userPrompt }] },
          ]),
          ...agentFinalAttrs,
        },
      );
      },
    );
    });
  });

  const durationMs = Number((performance.now() - runStart).toFixed(2));
  const totalTokens = totalInputTokens + totalOutputTokens;
  const { calculateEstimatedCostUsd } = await import("./model.js");
  const estimatedCostUsd = calculateEstimatedCostUsd(
    totalInputTokens,
    totalCachedInputTokens,
    totalOutputTokens,
  );

  return {
    version: options.version,
    mode,
    tokenSource,
    scenarioId: options.scenario.id,
    scenarioTitle: options.scenario.title,
    model,
    conversationId,
    traceId,
    verdict: finalVerdict,
    expectedVerdict: options.scenario.expectedVerdict,
    verdictMatched: finalVerdict === options.scenario.expectedVerdict,
    llmCalls,
    toolCalls,
    duplicateToolCalls,
    failedToolCalls,
    ledgerRowsSentToModel,
    cacheHits,
    inputTokens: totalInputTokens,
    cachedInputTokens: totalCachedInputTokens,
    outputTokens: totalOutputTokens,
    totalTokens,
    estimatedCostUsd,
    durationMs,
    summary: finalSummary,
    spanAudit: auditSpans(recordedSpans),
    spans: recordedSpans,
  };
}