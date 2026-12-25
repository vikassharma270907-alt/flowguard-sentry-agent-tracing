export interface RecordedSpanSnapshot {
  op: string;
  name: string;
  status: "ok" | "error";
  durationMs: number;
  attributes: Record<string, string | number | boolean>;
}

export interface SpanAuditReport {
  totalSpans: number;
  deprecatedAttributesFound: string[];
  invalidJsonAttributes: string[];
  tokenInvariantViolations: string[];
  passed: boolean;
}

const DEPRECATED_ATTRS = new Set([
  "gen_ai.request.messages",
  "gen_ai.request.available_tools",
  "gen_ai.response.text",
  "gen_ai.response.tool_calls",
  "gen_ai.response.time_to_first_token",
  "gen_ai.usage.input_tokens.cached",
  "gen_ai.usage.input_tokens.cache_write",
  "gen_ai.usage.output_tokens.reasoning",
  "gen_ai.tool.type",
  "gen_ai.tool.input",
  "gen_ai.tool.output",
  "streamGenAiSpans",
  "enableTruncation",
]);

const JSON_STRING_ATTRS = new Set([
  "gen_ai.input.messages",
  "gen_ai.output.messages",
  "gen_ai.tool.definitions",
  "gen_ai.tool.call.arguments",
  "gen_ai.response.finish_reasons",
]);

export function auditSpans(spans: RecordedSpanSnapshot[]): SpanAuditReport {
  const deprecatedAttributesFound: string[] = [];
  const invalidJsonAttributes: string[] = [];
  const tokenInvariantViolations: string[] = [];

  for (const span of spans) {
    const attrs = span.attributes;
    for (const key of Object.keys(attrs)) {
      if (DEPRECATED_ATTRS.has(key)) {
        deprecatedAttributesFound.push(`${span.name}: ${key}`);
      }
      if (JSON_STRING_ATTRS.has(key)) {
        const value = attrs[key];
        if (typeof value !== "string") {
          invalidJsonAttributes.push(`${span.name}: ${key} is ${typeof value}, expected string`);
        } else {
          try {
            JSON.parse(value);
          } catch {
            invalidJsonAttributes.push(`${span.name}: ${key} is not valid JSON`);
          }
        }
      }
    }

    const inputTokens = attrs["gen_ai.usage.input_tokens"];
    const cachedTokens = attrs["gen_ai.usage.cache_read.input_tokens"];
    const outputTokens = attrs["gen_ai.usage.output_tokens"];
    const totalTokens = attrs["gen_ai.usage.total_tokens"];

    for (const [label, value] of [
      ["input_tokens", inputTokens],
      ["cache_read", cachedTokens],
      ["output_tokens", outputTokens],
      ["total_tokens", totalTokens],
    ] as const) {
      if (typeof value === "number" && (!Number.isFinite(value) || value < 0)) {
        tokenInvariantViolations.push(`${span.name}: ${label} (${value}) must be a finite non-negative number`);
      }
    }

    if (typeof cachedTokens === "number" && typeof inputTokens !== "number") {
      tokenInvariantViolations.push(`${span.name}: cache_read (${cachedTokens}) present without input_tokens`);
    }
    if (typeof inputTokens === "number" && typeof cachedTokens === "number" && cachedTokens > inputTokens) {
      tokenInvariantViolations.push(
        `${span.name}: cache_read (${cachedTokens}) exceeds input_tokens (${inputTokens})`,
      );
    }
    if (
      typeof inputTokens === "number" &&
      typeof outputTokens === "number" &&
      typeof totalTokens === "number" &&
      totalTokens !== inputTokens + outputTokens
    ) {
      tokenInvariantViolations.push(
        `${span.name}: total_tokens (${totalTokens}) != input (${inputTokens}) + output (${outputTokens})`,
      );
    }
  }

  return {
    totalSpans: spans.length,
    deprecatedAttributesFound,
    invalidJsonAttributes,
    tokenInvariantViolations,
    passed:
      deprecatedAttributesFound.length === 0 &&
      invalidJsonAttributes.length === 0 &&
      tokenInvariantViolations.length === 0,
  };
}
