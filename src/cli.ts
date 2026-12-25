import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function resolvePackageRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [resolve(here, ".."), resolve(here, "../..")]) {
    if (existsSync(resolve(candidate, "package.json"))) {
      return candidate;
    }
  }
  return process.cwd();
}
import { flushSentry, initSentry } from "./instrument.js";
import { DEMO_SCENARIOS } from "./data/ledger.js";
import { runTreasuryAgent, type RunMetrics } from "./agent/runner.js";

function pctReduction(before: number, after: number): string {
  if (before === 0) return "0%";
  const pct = ((before - after) / before) * 100;
  return `${pct >= 0 ? "-" : "+"}${Math.abs(pct).toFixed(1)}%`;
}

function printSingle(label: string, m: RunMetrics) {
  console.log(`\n=== ${label} (${m.scenarioTitle}) ===`);
  console.log(`Mode: ${m.mode} | Token source: ${m.tokenSource} | Model: ${m.model}`);
  console.log(`Verdict: ${m.verdict} (expected ${m.expectedVerdict}, matched=${m.verdictMatched})`);
  console.log(`Conversation ID: ${m.conversationId}`);
  console.log(`Trace ID: ${m.traceId ?? "local-only (no SENTRY_DSN)"}`);
  console.log(
    `Calls: ${m.llmCalls} LLM | ${m.toolCalls} tools (${m.duplicateToolCalls} duplicates, ${m.failedToolCalls} errors)`,
  );
  console.log(`Ledger rows sent to model: ${m.ledgerRowsSentToModel}`);
  console.log(
    `Tokens: ${m.inputTokens} in (${m.cachedInputTokens} cached) + ${m.outputTokens} out = ${m.totalTokens} total`,
  );
  console.log(`Est. cost (gpt-4o-mini published rates): $${m.estimatedCostUsd.toFixed(6)}`);
  console.log(`Wall-clock duration: ${m.durationMs.toFixed(2)} ms`);
  console.log(`Span audit: ${m.spanAudit.passed ? "PASS" : "FAIL"} (${m.spanAudit.totalSpans} spans)`);
}

function printComparisonTable(before: RunMetrics, after: RunMetrics) {
  console.log(`\n--- Before vs After: ${before.scenarioTitle} ---`);
  const rows = [
    ["LLM Calls", String(before.llmCalls), String(after.llmCalls), pctReduction(before.llmCalls, after.llmCalls)],
    ["Tool Calls", String(before.toolCalls), String(after.toolCalls), pctReduction(before.toolCalls, after.toolCalls)],
    [
      "Duplicate Tool Calls",
      String(before.duplicateToolCalls),
      String(after.duplicateToolCalls),
      pctReduction(before.duplicateToolCalls, after.duplicateToolCalls),
    ],
    [
      "Failed Tool Calls",
      String(before.failedToolCalls),
      String(after.failedToolCalls),
      pctReduction(before.failedToolCalls, after.failedToolCalls),
    ],
    [
      "Ledger Rows Sent to Model",
      String(before.ledgerRowsSentToModel),
      String(after.ledgerRowsSentToModel),
      pctReduction(before.ledgerRowsSentToModel, after.ledgerRowsSentToModel),
    ],
    [
      "Input Tokens",
      String(before.inputTokens),
      String(after.inputTokens),
      pctReduction(before.inputTokens, after.inputTokens),
    ],
    [
      "Cached Input Tokens",
      String(before.cachedInputTokens),
      String(after.cachedInputTokens),
      before.cachedInputTokens === 0 && after.cachedInputTokens > 0 ? `+${after.cachedInputTokens}` : "—",
    ],
    [
      "Total Tokens",
      String(before.totalTokens),
      String(after.totalTokens),
      pctReduction(before.totalTokens, after.totalTokens),
    ],
    [
      "Est. Cost USD (published rate)",
      `$${before.estimatedCostUsd.toFixed(6)}`,
      `$${after.estimatedCostUsd.toFixed(6)}`,
      pctReduction(before.estimatedCostUsd, after.estimatedCostUsd),
    ],
    [
      "Wall-Clock Duration (ms)",
      `${before.durationMs.toFixed(2)}`,
      `${after.durationMs.toFixed(2)}`,
      pctReduction(before.durationMs, after.durationMs),
    ],
    ["Policy Verdict", before.verdict, after.verdict, before.verdict === after.verdict ? "Same" : "DIFF"],
  ];

  console.log("| Metric | v1-buggy | v2-fixed | Change |");
  console.log("| :--- | ---: | ---: | ---: |");
  for (const [metric, b, a, delta] of rows) {
    console.log(`| ${metric} | ${b} | ${a} | ${delta} |`);
  }
}

const VALID_COMMANDS = new Set(["compare", "buggy", "fixed"]);
const VALID_FLAGS = new Set(["--all", "--help", "-h"]);

function printUsage() {
  console.log("Usage: cli [compare|buggy|fixed] [--all]");
  console.log("Options:");
  console.log("  --all       Run all 3 demo scenarios");
  console.log("  -h, --help  Show this help message");
}

function parseCliArgs(argv: string[]): { command: "compare" | "buggy" | "fixed"; allScenarios: boolean; help: boolean } {
  let command: "compare" | "buggy" | "fixed" | undefined;
  let allScenarios = false;
  let help = false;

  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--all") {
      allScenarios = true;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown flag: ${arg}. Valid flags: ${Array.from(VALID_FLAGS).join(", ")}`);
    } else if (!command && VALID_COMMANDS.has(arg)) {
      command = arg as "compare" | "buggy" | "fixed";
    } else if (!command) {
      throw new Error(`Unknown command: ${arg}. Valid commands: ${Array.from(VALID_COMMANDS).join(", ")}`);
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }

  return { command: command ?? "compare", allScenarios, help };
}

async function main() {
  const { command, allScenarios, help } = parseCliArgs(process.argv.slice(2));
  if (help) {
    printUsage();
    return;
  }
  const telemetry = initSentry();

  console.log(
    `Sentry telemetry: ${telemetry.enabled ? `ENABLED (${telemetry.dsnHost}, env=${telemetry.environment})` : "LOCAL ONLY (set SENTRY_DSN in .env to ingest live traces)"}`,
  );

  const scenarios = allScenarios ? DEMO_SCENARIOS : [DEMO_SCENARIOS[0]];
  const comparisons: Array<{ before: RunMetrics; after: RunMetrics }> = [];

  for (const scenario of scenarios) {
    if (command === "buggy") {
      const m = await runTreasuryAgent({ version: "v1-buggy", scenario });
      printSingle("v1-buggy", m);
    } else if (command === "fixed") {
      const m = await runTreasuryAgent({ version: "v2-fixed", scenario });
      printSingle("v2-fixed", m);
    } else {
      const before = await runTreasuryAgent({ version: "v1-buggy", scenario });
      const after = await runTreasuryAgent({ version: "v2-fixed", scenario });
      printSingle("v1-buggy", before);
      printSingle("v2-fixed", after);
      printComparisonTable(before, after);
      comparisons.push({ before, after });
    }
  }

  if (comparisons.length > 0) {
    const resultsDir = resolve(resolvePackageRoot(), "results");
    mkdirSync(resultsDir, { recursive: true });
    const outPath = resolve(resultsDir, "latest-comparison.json");
    writeFileSync(
      outPath,
      JSON.stringify(
        {
          generatedAt: new Date().toISOString(),
          sentryEnabled: telemetry.enabled,
          sentryHost: telemetry.dsnHost,
          sentryEnvironment: telemetry.environment,
          note:
            comparisons[0].before.tokenSource === "replay_char_estimate"
              ? "Replay harness run: zero paid LLM credits spent. Token counts are char/4 estimates measured from the actual serialized messages and tool payloads; USD costs use OpenAI gpt-4o-mini published reference rates ($0.15/1M in, $0.075/1M cached in, $0.60/1M out). Wall-clock duration is real local execution time."
              : "Live LLM run: token counts come directly from provider usage response.",
          comparisons,
        },
        null,
        2,
      ),
      "utf8",
    );
    console.log(`\nSaved run artifact to ${outPath}`);
  }

  if (telemetry.enabled) {
    const flushed = await flushSentry(8000);
    console.log(`Sentry flush: ${flushed ? "OK" : "TIMED_OUT"}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
