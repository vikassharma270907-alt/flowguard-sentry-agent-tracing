import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEMO_SCENARIOS } from "../src/data/ledger.js";
import {
  calculateEstimatedCostUsd,
  formatProviderApiError,
  inferProviderName,
} from "../src/agent/model.js";
import { runTreasuryAgent } from "../src/agent/runner.js";
import { auditSpans } from "../src/agent/span-audit.js";
import { normalizeVendorId } from "../src/agent/tools.js";
import { initSentry } from "../src/instrument.js";

describe("FlowGuard Treasury Copilot + Sentry Agent Tracing", () => {
  it("normalizes common vendor display names to canonical slugs", () => {
    assert.equal(normalizeVendorId("AWS Cloud Services Ltd."), "aws-cloud");
    assert.equal(normalizeVendorId("Amazon Web Services"), "aws-cloud");
    assert.equal(normalizeVendorId("Vercel Pro"), "vercel-infra");
    assert.equal(normalizeVendorId("Stripe Billing Inc."), "stripe-billing");
  });

  it("reproduces duplicate tool calls, errors, and ledger bloat in v1-buggy", async () => {
    const res = await runTreasuryAgent({
      version: "v1-buggy",
      scenario: DEMO_SCENARIOS[0],
      mode: "replay",
      simulateDelayMs: 0,
    });

    assert.equal(res.verdictMatched, true);
    assert.equal(res.failedToolCalls, 2);
    assert.ok(res.duplicateToolCalls >= 3, `expected >= 3 duplicate calls, got ${res.duplicateToolCalls}`);
    assert.equal(res.ledgerRowsSentToModel, 96);
    assert.equal(res.cachedInputTokens, 0);
    assert.equal(res.spanAudit.passed, true, JSON.stringify(res.spanAudit));
  });

  it("eliminates errors and duplicates, shrinks context, and keeps the same verdict in v2-fixed", async () => {
    const before = await runTreasuryAgent({
      version: "v1-buggy",
      scenario: DEMO_SCENARIOS[0],
      mode: "replay",
      simulateDelayMs: 0,
    });
    const after = await runTreasuryAgent({
      version: "v2-fixed",
      scenario: DEMO_SCENARIOS[0],
      mode: "replay",
      simulateDelayMs: 0,
    });

    assert.equal(after.verdict, before.verdict);
    assert.equal(after.verdictMatched, true);
    assert.equal(after.failedToolCalls, 0);
    assert.equal(after.duplicateToolCalls, 0);
    assert.ok(after.toolCalls < before.toolCalls);
    assert.ok(after.llmCalls < before.llmCalls);
    assert.ok(after.ledgerRowsSentToModel < before.ledgerRowsSentToModel);
    assert.ok(after.totalTokens < before.totalTokens);
    assert.ok(after.cachedInputTokens > 0);
    assert.ok(after.cachedInputTokens <= after.inputTokens);
    assert.equal(after.inputTokens + after.outputTokens, after.totalTokens);
    assert.equal(after.estimatedCostUsd < before.estimatedCostUsd, true);
    assert.equal(after.spanAudit.passed, true, JSON.stringify(after.spanAudit));
  });

  it("passes across all 3 invoice scenarios with compliant Sentry span attributes", async () => {
    for (const scenario of DEMO_SCENARIOS) {
      const result = await runTreasuryAgent({
        version: "v2-fixed",
        scenario,
        mode: "replay",
        simulateDelayMs: 0,
      });
      assert.equal(result.verdictMatched, true, `${scenario.id}: ${result.verdict} != ${scenario.expectedVerdict}`);
      assert.equal(result.failedToolCalls, 0);
      assert.equal(result.duplicateToolCalls, 0);
      assert.equal(result.spanAudit.passed, true, JSON.stringify(result.spanAudit));
      assert.ok(
        result.spans.some((s) => s.op === "gen_ai.invoke_agent"),
        "missing gen_ai.invoke_agent span",
      );
      assert.ok(
        result.spans.some((s) => s.op === "gen_ai.chat"),
        "missing gen_ai.chat span",
      );
      assert.ok(
        result.spans.some((s) => s.op === "gen_ai.execute_tool"),
        "missing gen_ai.execute_tool span",
      );
      assert.ok(
        result.spans.some((s) => s.op === "gen_ai.decide"),
        "missing gen_ai.decide span",
      );
    }
  });

  it("does not falsely match unrelated vendor names by substring", () => {
    assert.equal(normalizeVendorId("Unverified External Contractor"), "unknown-contractor");
    assert.equal(normalizeVendorId("Laws Corp LLC"), "laws");
    assert.equal(normalizeVendorId("Pinstripe Design"), "pinstripe-design");
    assert.equal(normalizeVendorId("Rawsteel Inc"), "rawsteel");
    assert.equal(normalizeVendorId("Sentryx Labs"), "sentryx-labs");
    assert.equal(normalizeVendorId("Stripe & AWS Hosting"), "stripe-&-aws-hosting");
    assert.equal(normalizeVendorId("   "), "");
  });

  it("rejects invalid SENTRY_DSN formats in initSentry", () => {
    const prevDsn = process.env.SENTRY_DSN;
    try {
      for (const badDsn of [
        "",
        "not-a-url",
        "ftp://foo.com/1",
        "https://example.com/123",
        "https://abc@example.com/not-numeric",
        "https://<key>@o1.ingest.sentry.io/1",
      ]) {
        process.env.SENTRY_DSN = badDsn;
        assert.equal(initSentry().enabled, false, `expected DSN ${JSON.stringify(badDsn)} to be rejected`);
      }
    } finally {
      if (prevDsn === undefined) {
        delete process.env.SENTRY_DSN;
      } else {
        process.env.SENTRY_DSN = prevDsn;
      }
    }
  });

  it("clamps invalid token counts in cost estimation and flags them in span audit", () => {
    assert.equal(calculateEstimatedCostUsd(-100, -50, -20), 0);
    assert.equal(calculateEstimatedCostUsd(Number.NaN, 0, 10), 0.000006);
    assert.equal(calculateEstimatedCostUsd(1000, 5000, 100), 0.000135);

    const negAudit = auditSpans([
      {
        op: "gen_ai.chat",
        name: "chat test",
        status: "ok",
        durationMs: 1,
        attributes: {
          "gen_ai.usage.input_tokens": -10,
          "gen_ai.usage.output_tokens": -5,
          "gen_ai.usage.total_tokens": -15,
        },
      },
    ]);
    assert.equal(negAudit.passed, false);
    assert.ok(negAudit.tokenInvariantViolations.length >= 2);

    const orphanCacheAudit = auditSpans([
      {
        op: "gen_ai.chat",
        name: "chat orphan cache",
        status: "ok",
        durationMs: 1,
        attributes: {
          "gen_ai.usage.cache_read.input_tokens": 50,
        },
      },
    ]);
    assert.equal(orphanCacheAudit.passed, false);
    assert.ok(
      orphanCacheAudit.tokenInvariantViolations.some((v) => v.includes("without input_tokens")),
    );
  });

  it("fails explicitly on AGENT_MODE=live without OPENAI_API_KEY or invalid AGENT_MODE", async () => {
    const prevMode = process.env.AGENT_MODE;
    const prevKey = process.env.OPENAI_API_KEY;
    try {
      process.env.AGENT_MODE = "live";
      delete process.env.OPENAI_API_KEY;
      await assert.rejects(
        () => runTreasuryAgent({ version: "v2-fixed", scenario: DEMO_SCENARIOS[0], simulateDelayMs: 0 }),
        /OPENAI_API_KEY is required/,
      );

      process.env.AGENT_MODE = "bogus";
      await assert.rejects(
        () => runTreasuryAgent({ version: "v2-fixed", scenario: DEMO_SCENARIOS[0], simulateDelayMs: 0 }),
        /Invalid AGENT_MODE/,
      );
    } finally {
      if (prevMode === undefined) delete process.env.AGENT_MODE;
      else process.env.AGENT_MODE = prevMode;
      if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevKey;
    }
  });

  it("fails closed with BLOCK and no TypeError when prerequisite lookups fail", async () => {
    const badVendor = await runTreasuryAgent({
      version: "v2-fixed",
      scenario: { ...DEMO_SCENARIOS[0], id: "bad-vendor", vendorRaw: "Nonexistent Vendor Co." },
      mode: "replay",
      simulateDelayMs: 0,
    });
    assert.equal(badVendor.verdict, "BLOCK");
    assert.equal(badVendor.failedToolCalls, 1);
    assert.equal(badVendor.summary.includes("undefined"), false, badVendor.summary);

    const badAccount = await runTreasuryAgent({
      version: "v2-fixed",
      scenario: { ...DEMO_SCENARIOS[0], id: "bad-account", accountId: "nonexistent-acct" },
      mode: "replay",
      simulateDelayMs: 0,
    });
    assert.equal(badAccount.verdict, "BLOCK");
    assert.equal(badAccount.failedToolCalls, 1);
    assert.equal(badAccount.summary.includes("undefined"), false, badAccount.summary);
  });

  it("traces live-mode fallback lookups, avoids orphan tool responses, handles extra_content, and parses verdicts safely", async () => {
    const prevFetch = globalThis.fetch;
    const prevKey = process.env.OPENAI_API_KEY;
    const seenBodies: Array<Record<string, unknown>> = [];
    let callIdx = 0;

    try {
      process.env.OPENAI_API_KEY = "test-key";
      globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
        seenBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        callIdx += 1;
        if (callIdx === 1) {
          return new Response(
            JSON.stringify({
              id: "cmpl_1",
              model: "mock-gemini",
              choices: [
                {
                  finish_reason: "tool_calls",
                  message: {
                    role: "assistant",
                    tool_calls: [
                      {
                        id: "tc_check",
                        type: "function",
                        extra_content: { google: { thought_signature: "sig-123" } },
                        function: {
                          name: "check_policy_limits",
                          arguments: JSON.stringify({ month_to_date_usd: "$31,192" }),
                        },
                      },
                    ],
                  },
                },
              ],
              usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            id: "cmpl_2",
            model: "mock-gemini",
            choices: [
              {
                finish_reason: "stop",
                message: { role: "assistant", content: "APPROVE. Nothing to block or escalate." },
              },
            ],
            usage: { prompt_tokens: 150, completion_tokens: 15, total_tokens: 165 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch;

      const res = await runTreasuryAgent({
        version: "v2-fixed",
        scenario: DEMO_SCENARIOS[0],
        mode: "live",
        simulateDelayMs: 0,
      });

      const toolSpanNames = res.spans.filter((s) => s.op === "gen_ai.execute_tool").map((s) => s.name);
      assert.deepEqual(toolSpanNames, [
        "execute_tool lookup_vendor_policy",
        "execute_tool get_account_balance",
        "execute_tool query_ledger_history",
        "execute_tool check_policy_limits",
      ]);
      // Non-numeric month_to_date_usd triggers query_ledger_history fallback ($31,192 MTD + $8,400 = $39,592 > $35,000 cap -> ESCALATE),
      // and final text "APPROVE. Nothing to block or escalate." must NOT overwrite the tool-computed verdict.
      assert.equal(res.verdict, "ESCALATE");
      assert.equal(res.spanAudit.passed, true, JSON.stringify(res.spanAudit));

      const secondMessages = seenBodies[1].messages as Array<Record<string, unknown>>;
      const toolMsgs = secondMessages.filter((m) => m.role === "tool");
      assert.deepEqual(toolMsgs.map((m) => m.tool_call_id), ["tc_check"]);
      const assistantMsg = secondMessages.find((m) => m.role === "assistant") as {
        tool_calls: Array<{ extra_content?: { google?: { thought_signature?: string } } }>;
      };
      assert.equal(assistantMsg.tool_calls[0].extra_content?.google?.thought_signature, "sig-123");

      // Fail-closed check when fallback vendor lookup fails in live mode (no uncaught throw)
      callIdx = 0;
      const missingVendor = await runTreasuryAgent({
        version: "v2-fixed",
        scenario: { ...DEMO_SCENARIOS[0], id: "live-missing-vendor", vendorRaw: "Nonexistent Co." },
        mode: "live",
        simulateDelayMs: 0,
      });
      assert.equal(missingVendor.verdict, "BLOCK");
      assert.equal(missingVendor.failedToolCalls, 2);

      // Verdict text parsing without check_policy_limits
      callIdx = 2;
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            id: "cmpl_3",
            model: "mock-gemini",
            choices: [
              {
                finish_reason: "stop",
                message: { role: "assistant", content: "APPROVE. Nothing to block or escalate." },
              },
            ],
            usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )) as typeof fetch;

      const textApprove = await runTreasuryAgent({
        version: "v2-fixed",
        scenario: DEMO_SCENARIOS[1],
        mode: "live",
        simulateDelayMs: 0,
      });
      assert.equal(textApprove.verdict, "APPROVE");

      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            id: "cmpl_4",
            model: "mock-gemini",
            choices: [
              {
                finish_reason: "stop",
                message: { role: "assistant", content: "Looks fine overall, please review." },
              },
            ],
            usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )) as typeof fetch;

      const textAmbiguous = await runTreasuryAgent({
        version: "v2-fixed",
        scenario: DEMO_SCENARIOS[1],
        mode: "live",
        simulateDelayMs: 0,
      });
      assert.equal(textAmbiguous.verdict, "ESCALATE");
    } finally {
      globalThis.fetch = prevFetch;
      if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevKey;
    }
  });

  it("fetches ledger history via traced fallback when check_policy_limits omits month_to_date_usd in live mode", async () => {
    const prevFetch = globalThis.fetch;
    const prevKey = process.env.OPENAI_API_KEY;
    const seenBodies: Array<Record<string, unknown>> = [];
    let callIdx = 0;

    try {
      process.env.OPENAI_API_KEY = "test-key";
      globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
        seenBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        callIdx += 1;
        if (callIdx === 1) {
          return new Response(
            JSON.stringify({
              id: "cmpl_mtd_1",
              model: "mock-gpt",
              choices: [
                {
                  finish_reason: "tool_calls",
                  message: {
                    role: "assistant",
                    tool_calls: [
                      {
                        id: "tc_check_missing_mtd",
                        type: "function",
                        function: {
                          name: "check_policy_limits",
                          arguments: JSON.stringify({}),
                        },
                      },
                    ],
                  },
                },
              ],
              usage: { prompt_tokens: 80, completion_tokens: 15, total_tokens: 95 },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            id: "cmpl_mtd_2",
            model: "mock-gpt",
            choices: [
              {
                finish_reason: "stop",
                message: { role: "assistant", content: "VERDICT: ESCALATE" },
              },
            ],
            usage: { prompt_tokens: 110, completion_tokens: 10, total_tokens: 120 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch;

      const res = await runTreasuryAgent({
        version: "v2-fixed",
        scenario: DEMO_SCENARIOS[0],
        mode: "live",
        simulateDelayMs: 0,
      });

      const toolSpans = res.spans.filter((s) => s.op === "gen_ai.execute_tool");
      assert.deepEqual(
        toolSpans.map((s) => s.name),
        [
          "execute_tool lookup_vendor_policy",
          "execute_tool get_account_balance",
          "execute_tool query_ledger_history",
          "execute_tool check_policy_limits",
        ],
      );
      const checkSpan = toolSpans[3];
      assert.equal(
        JSON.parse(String(checkSpan.attributes["gen_ai.tool.call.arguments"])).month_to_date_usd,
        31192,
      );
      assert.equal(res.verdict, "ESCALATE");
      assert.equal(res.ledgerRowsSentToModel, 0);
      assert.equal(res.spanAudit.passed, true, JSON.stringify(res.spanAudit));

      const secondMessages = seenBodies[1].messages as Array<Record<string, unknown>>;
      const toolMsgs = secondMessages.filter((m) => m.role === "tool");
      assert.deepEqual(toolMsgs.map((m) => m.tool_call_id), ["tc_check_missing_mtd"]);
    } finally {
      globalThis.fetch = prevFetch;
      if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevKey;
    }
  });

  it("infers gen_ai.provider.name dynamically instead of hardcoding openai", async () => {
    assert.equal(inferProviderName("https://api.openai.com/v1", "gpt-4o-mini"), "openai");
    assert.equal(
      inferProviderName("https://generativelanguage.googleapis.com/v1beta/openai", "gemini-3.5-flash-lite"),
      "google_genai",
    );
    assert.equal(
      inferProviderName("https://us-central1-aiplatform.googleapis.com/v1", "gemini-3.5-flash-lite"),
      "gcp.vertex_ai",
    );
    assert.equal(inferProviderName("https://api.anthropic.com/v1", "claude-sonnet-4"), "anthropic");
    assert.equal(inferProviderName("https://custom-proxy.example/v1", "gemini-3.5-flash-lite"), "google_genai");
    assert.equal(inferProviderName("https://custom-proxy.example/v1", "my-model", "custom_provider"), "custom_provider");

    // Verify replay stays "openai" while live Gemini emits "google_genai" on gen_ai.chat spans.
    const replayRes = await runTreasuryAgent({
      version: "v2-fixed",
      scenario: DEMO_SCENARIOS[0],
      mode: "replay",
      simulateDelayMs: 0,
    });
    const replayChat = replayRes.spans.find((s) => s.op === "gen_ai.chat");
    assert.equal(replayChat?.attributes["gen_ai.provider.name"], "openai");

    const prevFetch = globalThis.fetch;
    const prevKey = process.env.OPENAI_API_KEY;
    const prevBase = process.env.OPENAI_BASE_URL;
    try {
      process.env.OPENAI_API_KEY = "test-key";
      process.env.OPENAI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai";
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            id: "cmpl_gemini_prov",
            model: "gemini-3.5-flash-lite",
            choices: [
              {
                finish_reason: "stop",
                message: { role: "assistant", content: "VERDICT: APPROVE" },
              },
            ],
            usage: { prompt_tokens: 40, completion_tokens: 8, total_tokens: 48 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )) as typeof fetch;

      const liveRes = await runTreasuryAgent({
        version: "v2-fixed",
        scenario: DEMO_SCENARIOS[1],
        mode: "live",
        model: "gemini-3.5-flash-lite",
        simulateDelayMs: 0,
      });
      const liveChat = liveRes.spans.find((s) => s.op === "gen_ai.chat");
      assert.equal(liveChat?.attributes["gen_ai.provider.name"], "google_genai");
      assert.equal(liveRes.spanAudit.passed, true);
    } finally {
      globalThis.fetch = prevFetch;
      if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevKey;
      if (prevBase === undefined) delete process.env.OPENAI_BASE_URL;
      else process.env.OPENAI_BASE_URL = prevBase;
    }
  });

  it("formats provider API errors cleanly without misleading OpenAI label or raw JSON arrays", () => {
    const geminiBody = JSON.stringify([
      { error: { code: 404, message: "Model gemini-2.5-flash\nis unavailable." } },
    ]);
    assert.equal(
      formatProviderApiError("google_genai", 404, geminiBody),
      "google_genai API error 404: Model gemini-2.5-flash is unavailable.",
    );

    const openaiBody = JSON.stringify({ error: { message: "Rate limit reached" } });
    assert.equal(
      formatProviderApiError("openai", 429, openaiBody),
      "openai API error 429: Rate limit reached",
    );

    assert.equal(
      formatProviderApiError("google_genai", 502, "Bad   gateway\nerror"),
      "google_genai API error 502: Bad gateway error",
    );
  });
});