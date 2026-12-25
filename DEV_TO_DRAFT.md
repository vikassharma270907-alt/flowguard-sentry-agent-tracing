---
title: "My Treasury AI Agent Got the Right Answer While Burning 9.5x the Tokens — Here's What Sentry Agent Tracing Caught"
published: false
description: "Instrumenting a multi-step TypeScript treasury agent with @sentry/node v11 Agent Tracing to catch duplicate tool loops, vendor lookup errors, context bloat, and an accidental trace-sharing bug."
tags: devchallenge, sentrychallenge, ai, observability
---

*This is a submission for the [Sentry Agent Tracing Challenge](https://dev.to/challenges/sentry-2026-12-02).*

<!-- TODO before publishing: Add your live demo link/video, optional public GitHub repo URL, and required Sentry dashboard/trace screenshots below. -->

## What I Built

I built **FlowGuard Treasury Copilot**, a multi-step TypeScript/Node.js treasury invoice-review agent (`gpt-4o-mini` schema, deterministic local replay harness + live OpenAI mode) inspired by my earlier treasury project ([flowguard-treasury](https://github.com/vikassharma270907-alt/flowguard-treasury)). Given an incoming vendor invoice (like AWS Cloud Services for `$8,400`), it:

1. Searches policy memory (`gen_ai.memory.client` / `search_memory`)
2. Looks up the vendor's approval limits (`lookup_vendor_policy`)
3. Checks live operating treasury balance and minimum reserve floor (`get_account_balance`)
4. Reviews December 2026 ledger history (`query_ledger_history`)
5. Evaluates policy limits and records a structured decision (`check_policy_limits` + `gen_ai.decide`)
6. Returns `APPROVE`, `ESCALATE`, or `BLOCK` with exact dollar figures

The tricky part with agents isn't just crashes. Both my buggy `v1-buggy` agent and fixed `v2-fixed` agent returned the **exact same policy verdicts** across all 3 test invoices (`ESCALATE`, `APPROVE`, `ESCALATE`). Without tracing, `v1-buggy` looked completely healthy from its output alone.

## Demo

- **Interactive 4-screen trace explorer (live link):** [FlowGuard Treasury Copilot · Sentry Agent Tracing Lab](https://flowguard-treasury-copilot-sentry-agent-tracing-6qg76ujzp5.openbot.site)
- **2-minute walkthrough video (optional bonus):** `[TODO: add YouTube / Loom link]`

## Code

- **GitHub Repository:** [vikassharma270907-alt/flowguard-sentry-agent-tracing](https://github.com/vikassharma270907-alt/flowguard-sentry-agent-tracing)
- **Run it yourself in replay mode ($0):**

```bash
cp .env.example .env
# Add your SENTRY_DSN in .env (optional for local-only mode)
npm install
npm run build
npm test
npm run compare -- --all
```

*Set `AGENT_MODE=live` with `OPENAI_API_KEY` to swap in real provider-reported tokens and latencies with the same spans.*

## How I Traced My Agent with Sentry

I instrumented the agent with the current **`@sentry/node` `11.29.0`** SDK (not deprecated `@sentry/tracing`), `tracesSampleRate: 1.0`, and zero deprecated flags (`streamGenAiSpans`, `enableTruncation`, etc. are omitted):

```ts
import "dotenv/config";
import * as Sentry from "@sentry/node";

Sentry.init({
  dsn: process.env.SENTRY_DSN,
  environment: process.env.SENTRY_ENVIRONMENT || "development",
  release: process.env.SENTRY_RELEASE || "flowguard-copilot@2.0.0",
  tracesSampleRate: 1.0,
  dataCollection: {
    genAI: { inputs: true, outputs: true },
  },
});
```

Each agent run sets `Sentry.setConversationId()` and `Sentry.setUser()` so multi-turn activity groups cleanly in **Sentry Conversations**, and emits modern non-deprecated GenAI attributes (`gen_ai.input.messages`, `gen_ai.output.messages` using `{ role, parts }`, `gen_ai.tool.call.arguments`, `gen_ai.tool.call.result`, and `gen_ai.usage.cache_read.input_tokens` strictly as a subset of `gen_ai.usage.input_tokens`).

A built-in span compliance check (`src/agent/span-audit.ts`) validates every run against those rules and rejects deprecated attributes or invalid token math (`cache_read > input_tokens`).

## What the Traces Showed

### 1. Performance: Before vs. After

> **Honest measurement note:** To avoid spending paid API credits while reproducing and testing, the numbers below come from **`AGENT_MODE=replay`** (deterministic local harness, `$0` spent). Token counts are `Math.ceil(chars / 4)` estimates measured directly from the **actual serialized prompt/response JSON payloads** sent by the agent, and USD costs apply OpenAI's published `gpt-4o-mini` reference rates (`$0.15/1M` input, `$0.075/1M` cached input, `$0.60/1M` output). Wall-clock duration is real local execution time (`REPLAY_SIMULATE_LLM_DELAY_MS=0`, no fake sleep delays). Flip `AGENT_MODE=live` with `OPENAI_API_KEY` to swap in real provider-reported tokens and latencies with the same spans.

### AWS Cloud Services Invoice (`$8,400`, Verdict: `ESCALATE`)

| Metric | `v1-buggy` | `v2-fixed` | Change |
| :--- | ---: | ---: | ---: |
| LLM Calls (`gen_ai.chat`) | 6 | 3 | **-50.0%** |
| Tool Calls (`gen_ai.execute_tool`) | 9 | 4 | **-55.6%** |
| Duplicate Tool Calls | 3 | 0 | **-100.0%** |
| Failed Tool Calls | 2 | 0 | **-100.0%** |
| Ledger Rows Sent to Model | 96 | 2 | **-97.9%** |
| Input Tokens (`est.`) | 27,644 | 2,679 | **-90.3%** |
| Cached Input Tokens (`est.`) | 0 | 770 | **+770** |
| Total Tokens (`est.`) | 28,207 | 2,967 | **-89.5%** |
| Est. Cost USD (published `gpt-4o-mini` rate) | $0.004484 | $0.000517 | **-88.5%** |
| Local Wall-Clock Duration (ms) | 16.35 | 2.71 | **-83.4%** |
| Sentry Spans | 18 | 10 | **-44.4%** |

*(Vercel Pro `$1,850` dropped `28,096 -> 2,941` tokens (`-89.5%`) and Stripe Billing `$9,200` dropped `28,174 -> 2,954` tokens (`-89.5%`). Combined across all 3 invoices: **`84,477 -> 8,862` tokens (`-89.5%`), `$0.013430 -> $0.001547` est. cost (`-88.5%`), `54 -> 30` spans (`-44.4%`), `3/3` verdicts matched.**)*

### 2. What Went Wrong (3 Runtime Bugs)

#### Unnormalized Vendor IDs Triggered Retry Errors
In `v1-buggy`, passing `"AWS Cloud Services Ltd."` directly to `lookup_vendor_policy` triggered `VENDOR_ID_FORMAT_MISMATCH`. The agent retried with the lowercased string (`"aws cloud services ltd."`), failed **a second time**, and only then tried `"aws-cloud"`. Marking failed tool spans with `{ code: 2, message: "internal_error" }` and `error.type` surfaces them directly inside Sentry's Tool Errors tracking.

#### Redundant Tool Calls Across Sequential Turns
With no per-request memoization, `v1-buggy` called `get_account_balance("treasury-ops-usd")` **3 times** and `query_ledger_history("aws-cloud", compact: false)` **2 times** inside a single invoice review — doubling LLM round-trips from 3 to 6.

#### Context Bloat From Dumping All 48 Ledger Rows
Because `query_ledger_history` defaulted to `compact: false`, it returned all 48 raw December ledger rows regardless of vendor — twice (`96 rows` total). Those raw rows stayed in `gen_ai.input.messages` for every subsequent turn, driving input tokens up to **27,644**.

### 3. How I Fixed It

1. **Canonical vendor normalization (`normalizeVendorId`):** Resolve invoice display names (`"AWS Cloud Services Ltd."` -> `"aws-cloud"`) before calling policy tools. Result: **2 -> 0 tool errors**.
2. **Per-request tool cache + batched parallel reads:** Memoize tool results keyed by `toolName + args` and fetch policy, balance, and ledger summary in one parallel batch (`Promise.all`). Result: **9 -> 4 tool calls, 3 -> 0 duplicates, 6 -> 3 LLM calls**.
3. **Compact projected ledger summary (`compact: true`):** Compute exact `monthToDateUsd`, `pendingUsd`, and `flaggedCount` server-side and send only the 2 most recent matched vendor rows. Result: **96 -> 2 rows sent, -89.5% total tokens**.
4. **Accurate prompt cache accounting:** Record static system prompt + tool schema tokens as `gen_ai.usage.cache_read.input_tokens` strictly inside `gen_ai.usage.input_tokens` (so Sentry's cost subtraction never goes negative).
5. **Isolated traces per invocation:** Wrap every run in `Sentry.withIsolationScope()` + `Sentry.startNewTrace()`.

## Traces and Screenshots

<!-- SCREENSHOT PLACEHOLDER 1: Sentry Agents Dashboard (token usage, tool errors, model cost) -->
> **[Screenshot placeholder 1]** *Insert Sentry Agents Dashboard screenshot showing `v1-buggy` vs `v2-fixed` spans and token reduction.*

<!-- SCREENSHOT PLACEHOLDER 2: Side-by-side Sentry Trace Waterfalls (v1-buggy 18 spans vs v2-fixed 10 spans) -->
> **[Screenshot placeholder 2]** *Insert side-by-side Sentry Trace Waterfall screenshots:*
> - **Screenshot note:** Sentry's trace header displays `Errors: 0` (uncaught exceptions only) even though `v1-buggy` contains 2 `span.status:error` tool spans (`VENDOR_ID_FORMAT_MISMATCH`). Expand the red `execute_tool lookup_vendor_policy` span or open the **Tool Errors** view so both failures are visible.

- **AWS `v1-buggy` (18 spans, 12.87 ms in Sentry):** [Trace `966589abcc8b48249bf4555ba972da0a`](https://vikas-sharma-ao.sentry.io/explore/traces/trace/966589abcc8b48249bf4555ba972da0a)
- **AWS `v2-fixed` (10 spans, 2.26 ms in Sentry):** [Trace `868f9970b57e481e8a7d09cce51ab037`](https://vikas-sharma-ao.sentry.io/explore/traces/trace/868f9970b57e481e8a7d09cce51ab037)
- **Vercel `v1-buggy` (18 spans, 4.33 ms in Sentry):** [Trace `271786f50dc8492b9005c06cdbd15c41`](https://vikas-sharma-ao.sentry.io/explore/traces/trace/271786f50dc8492b9005c06cdbd15c41)
- **Vercel `v2-fixed` (10 spans, 1.61 ms in Sentry):** [Trace `4cc5534726ab47e1a5e47d85947de9b1`](https://vikas-sharma-ao.sentry.io/explore/traces/trace/4cc5534726ab47e1a5e47d85947de9b1)
- **Stripe `v1-buggy` (18 spans, 3.27 ms in Sentry):** [Trace `82da83ddf82241119cce3a3bdefa71c8`](https://vikas-sharma-ao.sentry.io/explore/traces/trace/82da83ddf82241119cce3a3bdefa71c8)
- **Stripe `v2-fixed` (10 spans, 1.59 ms in Sentry):** [Trace `e2cc7d8c3edc489d8e02cd1a20dc3401`](https://vikas-sharma-ao.sentry.io/explore/traces/trace/e2cc7d8c3edc489d8e02cd1a20dc3401)
- **All agent runs:** [Sentry Explore (`gen_ai.invoke_agent`)](https://vikas-sharma-ao.sentry.io/explore/traces/?query=span.op%3Agen_ai.invoke_agent&project=4512663731961936)

<!-- SCREENSHOT PLACEHOLDER 3: Sentry Conversations Replay showing tool call + result thread -->
> **[Screenshot placeholder 3]** *Insert Sentry Conversations replay screenshot showing grouped multi-turn messages.*

## Bonus

- **Broken tool calls caught:** `lookup_vendor_policy` failed twice per invoice (`6` total tool errors across 3 invoices in `v1-buggy`) with `VENDOR_ID_FORMAT_MISMATCH` while returning a misleading `Errors: 0` exception count in the trace header.
- **Wasted tokens spotted:** Dumping 48 raw ledger rows twice pushed turn 6 past **10,100 input tokens** on every invoice — an invisible **9.5x token burn** (`28,207` vs `2,967` on AWS) despite identical final verdicts.
- **Conversations & trace-isolation catch:** Using `Sentry.setConversationId()` + `Sentry.setUser()` groups each multi-turn review cleanly in **Sentry Conversations**. On my very first multi-scenario CLI run, all 6 agent invocations printed the **exact same Sentry `trace_id`** (`3a26391d6b5047d393159454b0d43a7f`) because `@sentry/node` reuses the active propagation context inside one process. Wrapping each run in `Sentry.withIsolationScope()` and `Sentry.startNewTrace()` gave every run its own isolated trace and Conversation ID.

## Takeaway

Correct answers hide expensive bugs. Tracing the full `invoke_agent -> chat -> execute_tool -> decide` tree in Sentry turned an "invisible" 9.5x token burn into four obvious, testable fixes — and even caught my own trace-isolation bug before publishing.
