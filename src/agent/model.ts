export interface GenAiMessagePart {
  type: "text" | "reasoning" | "tool_call" | "tool_call_response";
  content?: string;
  id?: string;
  name?: string;
  arguments?: Record<string, unknown>;
  extraContent?: Record<string, unknown>;
}

export interface GenAiMessage {
  role: "user" | "assistant" | "tool" | "system";
  parts: GenAiMessagePart[];
}

export interface ModelUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  tokenSource: "provider_reported" | "replay_char_estimate";
}

export interface PlannedToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  extraContent?: Record<string, unknown>;
}

export interface ModelTurnResponse {
  id: string;
  model: string;
  provider: string;
  finishReason: "tool_calls" | "stop";
  reasoning?: string;
  text?: string;
  toolCalls: PlannedToolCall[];
  usage: ModelUsage;
  outputMessages: GenAiMessage[];
}

// Published reference rates for gpt-4o-mini (USD per 1M tokens).
// Used transparently for local replay estimates and comparison tables.
export const GPT_4O_MINI_RATES_USD_PER_1M = {
  input: 0.15,
  cachedInput: 0.075,
  output: 0.6,
} as const;

export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 4));
}

export function calculateEstimatedCostUsd(
  inputTokens: number,
  cachedInputTokens: number,
  outputTokens: number,
): number {
  const safeInput = Number.isFinite(inputTokens) ? Math.max(0, inputTokens) : 0;
  const safeCached = Number.isFinite(cachedInputTokens)
    ? Math.min(Math.max(0, cachedInputTokens), safeInput)
    : 0;
  const safeOutput = Number.isFinite(outputTokens) ? Math.max(0, outputTokens) : 0;
  const uncachedInput = safeInput - safeCached;
  const inputCost =
    (uncachedInput * GPT_4O_MINI_RATES_USD_PER_1M.input +
      safeCached * GPT_4O_MINI_RATES_USD_PER_1M.cachedInput) /
    1_000_000;
  const outputCost = (safeOutput * GPT_4O_MINI_RATES_USD_PER_1M.output) / 1_000_000;
  return Number((inputCost + outputCost).toFixed(6));
}

export function buildReplayUsage(params: {
  systemInstructions: string;
  toolDefinitionsJson: string;
  messages: GenAiMessage[];
  outputMessages: GenAiMessage[];
  enablePromptCache: boolean;
}): ModelUsage {
  const staticPrefix = `${params.systemInstructions}\n${params.toolDefinitionsJson}`;
  const dynamicBody = JSON.stringify(params.messages);
  const staticTokens = estimateTokens(staticPrefix);
  const dynamicTokens = estimateTokens(dynamicBody);
  const inputTokens = staticTokens + dynamicTokens;
  const cachedInputTokens = params.enablePromptCache ? staticTokens : 0;
  const outputTokens = estimateTokens(JSON.stringify(params.outputMessages));
  const totalTokens = inputTokens + outputTokens;

  return {
    inputTokens,
    cachedInputTokens,
    outputTokens,
    totalTokens,
    estimatedCostUsd: calculateEstimatedCostUsd(inputTokens, cachedInputTokens, outputTokens),
    tokenSource: "replay_char_estimate",
  };
}

export async function sleepIfConfigured(ms: number): Promise<void> {
  if (ms > 0) {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }
}

export function inferProviderName(
  baseUrl?: string,
  model?: string,
  explicitProvider?: string,
): string {
  const override = explicitProvider?.trim();
  if (override) return override;

  const normalizedUrl = (baseUrl ?? "").trim();
  if (normalizedUrl) {
    try {
      const host = new URL(normalizedUrl).hostname.toLowerCase();
      if (host === "generativelanguage.googleapis.com") return "google_genai";
      if (host.endsWith("aiplatform.googleapis.com")) return "gcp.vertex_ai";
      if (host === "api.anthropic.com") return "anthropic";
      if (host === "api.openai.com") return "openai";
      if (host === "openrouter.ai" || host.endsWith(".openrouter.ai")) return "openrouter";
      if (host === "api.groq.com") return "groq";
    } catch {
      // Ignore malformed URL and fall through to model check / default.
    }
  }

  if ((model ?? "").toLowerCase().includes("gemini")) {
    return "google_genai";
  }
  return "openai";
}

export function formatProviderApiError(
  provider: string,
  status: number,
  rawBody: string,
): string {
  let detail = rawBody;
  try {
    const parsed = JSON.parse(rawBody) as unknown;
    const item = Array.isArray(parsed) ? parsed[0] : parsed;
    if (item && typeof item === "object") {
      const obj = item as { error?: { message?: unknown } | unknown; message?: unknown };
      if (obj.error && typeof obj.error === "object" && "message" in obj.error) {
        const msg = (obj.error as { message?: unknown }).message;
        if (typeof msg === "string" && msg.trim()) detail = msg;
      } else if (typeof obj.error === "string" && obj.error.trim()) {
        detail = obj.error;
      } else if (typeof obj.message === "string" && obj.message.trim()) {
        detail = obj.message;
      }
    }
  } catch {
    // Keep raw text when response body is not JSON.
  }
  const cleanDetail = detail.replace(/\s+/g, " ").trim().slice(0, 300);
  return `${provider} API error ${status}: ${cleanDetail}`;
}

export async function callLiveOpenAIChat(params: {
  model: string;
  systemInstructions: string;
  messages: GenAiMessage[];
  tools: Array<Record<string, unknown>>;
}): Promise<ModelTurnResponse> {
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error("OPENAI_API_KEY is required when AGENT_MODE=live");
  }
  const baseUrl = (process.env.OPENAI_BASE_URL?.trim() || "https://api.openai.com/v1").replace(
    /\/+$/,
    "",
  );

  const openAiMessages: Array<Record<string, unknown>> = [
    { role: "system", content: params.systemInstructions },
  ];

  for (const msg of params.messages) {
    if (msg.role === "user") {
      openAiMessages.push({
        role: "user",
        content: msg.parts.map((p) => p.content ?? "").join("\n"),
      });
    } else if (msg.role === "assistant") {
      const text = msg.parts
        .filter((p) => p.type === "text")
        .map((p) => p.content ?? "")
        .join("\n");
      const calls = msg.parts
        .filter((p) => p.type === "tool_call")
        .map((p) => ({
          id: p.id ?? "call_1",
          type: "function",
          function: { name: p.name ?? "", arguments: JSON.stringify(p.arguments ?? {}) },
          ...(p.extraContent ? { extra_content: p.extraContent } : {}),
        }));
      openAiMessages.push({
        role: "assistant",
        ...(text ? { content: text } : { content: null }),
        ...(calls.length > 0 ? { tool_calls: calls } : {}),
      });
    } else if (msg.role === "tool") {
      for (const part of msg.parts) {
        if (part.type === "tool_call_response") {
          openAiMessages.push({
            role: "tool",
            tool_call_id: part.id ?? "call_1",
            content: part.content ?? "",
          });
        }
      }
    }
  }

  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: params.model,
      temperature: 0,
      messages: openAiMessages,
      tools: params.tools.map((tool) => ({ type: "function", function: tool })),
      tool_choice: "auto",
    }),
  });

  const requestProvider = inferProviderName(baseUrl, params.model, process.env.AGENT_PROVIDER);
  if (!response.ok) {
    const body = await response.text();
    throw new Error(formatProviderApiError(requestProvider, response.status, body));
  }

  const data = (await response.json()) as {
    id?: string;
    model?: string;
    choices?: Array<{
      finish_reason?: string;
      message?: {
        content?: string | null;
        tool_calls?: Array<{
          id: string;
          function: { name: string; arguments: string };
          extra_content?: Record<string, unknown>;
        }>;
      };
    }>;
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
      total_tokens?: number;
      prompt_tokens_details?: { cached_tokens?: number };
    };
  };

  const choice = data.choices?.[0];
  const rawToolCalls = choice?.message?.tool_calls ?? [];
  const toolCalls: PlannedToolCall[] = rawToolCalls.map((tc) => {
    let parsedArgs: Record<string, unknown>;
    try {
      parsedArgs = JSON.parse(tc.function.arguments || "{}") as Record<string, unknown>;
    } catch {
      throw new Error(`Invalid JSON arguments for tool call "${tc.function.name}" (id=${tc.id})`);
    }
    return {
      id: tc.id,
      name: tc.function.name,
      arguments: parsedArgs,
      ...(tc.extra_content ? { extraContent: tc.extra_content } : {}),
    };
  });
  const text = choice?.message?.content ?? undefined;
  const parts: GenAiMessagePart[] = [];
  if (text) {
    parts.push({ type: "text", content: text });
  }
  for (const tc of toolCalls) {
    parts.push({
      type: "tool_call",
      id: tc.id,
      name: tc.name,
      arguments: tc.arguments,
      ...(tc.extraContent ? { extraContent: tc.extraContent } : {}),
    });
  }

  const rawInput = data.usage?.prompt_tokens ?? 0;
  const rawCached = data.usage?.prompt_tokens_details?.cached_tokens ?? 0;
  const rawOutput = data.usage?.completion_tokens ?? 0;
  const inputTokens = Number.isFinite(rawInput) ? Math.max(0, rawInput) : 0;
  const cachedInputTokens = Number.isFinite(rawCached)
    ? Math.min(Math.max(0, rawCached), inputTokens)
    : 0;
  const outputTokens = Number.isFinite(rawOutput) ? Math.max(0, rawOutput) : 0;
  const totalTokens = inputTokens + outputTokens;

  const responseModel = data.model ?? params.model;

  return {
    id: data.id ?? "chatcmpl-live",
    model: responseModel,
    provider: inferProviderName(baseUrl, responseModel, process.env.AGENT_PROVIDER),
    finishReason: toolCalls.length > 0 ? "tool_calls" : "stop",
    text,
    toolCalls,
    usage: {
      inputTokens,
      cachedInputTokens,
      outputTokens,
      totalTokens,
      estimatedCostUsd: calculateEstimatedCostUsd(inputTokens, cachedInputTokens, outputTokens),
      tokenSource: "provider_reported",
    },
    outputMessages: [{ role: "assistant", parts }],
  };
}