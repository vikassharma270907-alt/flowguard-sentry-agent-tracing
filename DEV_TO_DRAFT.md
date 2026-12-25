---
title: "My Treasury AI Agent Got the Right Answer While Burning 9.5x the Tokens — Here's What Sentry Agent Tracing Caught"
published: true
published_url: "https://dev.to/vikas_sharma_ffe81cb77741/my-treasury-ai-agent-got-the-right-answer-while-burning-95x-the-tokens-heres-what-sentry-agent-gbk"
cover_image: "https://dev-to-uploads.s3.us-east-2.amazonaws.com/uploads/articles/v8g2t360q86uytfqin2y.png"
description: "Instrumenting a multi-step TypeScript treasury agent with @sentry/node v11 Agent Tracing to catch duplicate tool loops, vendor lookup errors, context bloat, and an accidental trace-sharing bug."
tags: devchallenge, sentrychallenge, ai, observability
---

*This is a submission for the [Sentry Agent Tracing Challenge](https://dev.to/challenges/sentry-2026-12-02).*

<!-- Published on DEV.to (AI disclosure: Some AI / AI-assisted) -->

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

### Sentry Agents Dashboard

![Sentry Agents Dashboard showing Estimated Cost $0.0449, 18 Agent Runs, 117 Tool Calls, and Conversations comparing v1-buggy with 2 tool errors vs v2-fixed with 0 errors](https://dev-to-uploads.s3.us-east-2.amazonaws.com/uploads/articles/1xvog66yg3hcx3skkirb.png)

### Side-by-Side Trace Waterfalls (`v1-buggy` vs `v2-fixed`)

> **Screenshot note:** Sentry's trace header displays `Issues 0` (Sentry Issues only) even though `v1-buggy` contains 2 `span.status:error` tool spans (`VENDOR_ID_FORMAT_MISMATCH`). The expanded `lookup_vendor_policy` span panel on the right exposes the failure directly alongside the `v2-fixed` waterfall.

**Before — AWS `v1-buggy` (18 spans, 12.87 ms, `Issues 0` header, `VENDOR_ID_FORMAT_MISMATCH` expanded):**

![Sentry v1-buggy trace waterfall showing 18 spans, 12.87ms, Issues 0 in header, and the expanded lookup_vendor_policy span displaying VENDOR_ID_FORMAT_MISMATCH](https://dev-to-uploads.s3.us-east-2.amazonaws.com/uploads/articles/mby0wu0xp3he7pync6ce.png)

**After — AWS `v2-fixed` (10 spans, 2.26 ms, 0 errors, parallel tool batch):**

![Sentry v2-fixed trace waterfall showing 10 spans, 2.26ms, Issues 0, zero tool errors, and batched parallel reads](https://dev-to-uploads.s3.us-east-2.amazonaws.com/uploads/articles/gv6f45cce3n536cfg2gi.png)

- **AWS `v1-buggy` (18 spans, 12.87 ms in Sentry):** [Trace `966589abcc8b48249bf4555ba972da0a`](https://vikas-sharma-ao.sentry.io/explore/traces/trace/966589abcc8b48249bf4555ba972da0a)
- **AWS `v2-fixed` (10 spans, 2.26 ms in Sentry):** [Trace `868f9970b57e481e8a7d09cce51ab037`](https://vikas-sharma-ao.sentry.io/explore/traces/trace/868f9970b57e481e8a7d09cce51ab037)
- **Vercel `v1-buggy` (18 spans, 4.33 ms in Sentry):** [Trace `271786f50dc8492b9005c06cdbd15c41`](https://vikas-sharma-ao.sentry.io/explore/traces/trace/271786f50dc8492b9005c06cdbd15c41)
- **Vercel `v2-fixed` (10 spans, 1.61 ms in Sentry):** [Trace `4cc5534726ab47e1a5e47d85947de9b1`](https://vikas-sharma-ao.sentry.io/explore/traces/trace/4cc5534726ab47e1a5e47d85947de9b1)
- **Stripe `v1-buggy` (18 spans, 3.27 ms in Sentry):** [Trace `82da83ddf82241119cce3a3bdefa71c8`](https://vikas-sharma-ao.sentry.io/explore/traces/trace/82da83ddf82241119cce3a3bdefa71c8)
- **Stripe `v2-fixed` (10 spans, 1.59 ms in Sentry):** [Trace `e2cc7d8c3edc489d8e02cd1a20dc3401`](https://vikas-sharma-ao.sentry.io/explore/traces/trace/e2cc7d8c3edc489d8e02cd1a20dc3401)
- **All agent runs:** [Sentry Explore (`gen_ai.invoke_agent`)](https://vikas-sharma-ao.sentry.io/explore/traces/?query=span.op%3Agen_ai.invoke_agent&project=4512663731961936)

### Sentry Conversations Replay

![Sentry Conversations Replay for AWS v1-buggy showing 7 LLM calls, 28K tokens, 2 failed lookup_vendor_policy calls, duplicate get_account_balance calls, and thinking steps](https://dev-to-uploads.s3.us-east-2.amazonaws.com/uploads/articles/1m2af735bfjyqjv1icb8.png)

## Bonus

- **Broken tool calls caught:** `lookup_vendor_policy` failed twice per invoice (`6` total tool errors across 3 invoices in `v1-buggy`) with `VENDOR_ID_FORMAT_MISMATCH` while showing a misleading `Issues 0` count in the trace header.
- **Wasted tokens spotted:** Dumping 48 raw ledger rows twice pushed turn 6 past **10,100 input tokens** on every invoice — an invisible **9.5x token burn** (`28,207` vs `2,967` on AWS) despite identical final verdicts.
- **Conversations & trace-isolation catch:** Using `Sentry.setConversationId()` + `Sentry.setUser()` groups each multi-turn review cleanly in **Sentry Conversations**. On my very first multi-scenario CLI run, all 6 agent invocations printed the **exact same Sentry `trace_id`** (`3a26391d6b5047d393159454b0d43a7f`) because `@sentry/node` reuses the active propagation context inside one process. Wrapping each run in `Sentry.withIsolationScope()` and `Sentry.startNewTrace()` gave every run its own isolated trace and Conversation ID.
- **Live provider test (`gemini-3.5-flash-lite`):** To verify the same spans against a real LLM API, I also ran the AWS `$8,400` invoice in `AGENT_MODE=live` through Gemini's OpenAI-compatible endpoint under `SENTRY_ENVIRONMENT=live-gemini-test` (keeping the replay benchmark separate). Both initial runs returned `ESCALATE`, flushed 13 spans each (`10` agent spans + `3` `POST generativelanguage.googleapis.com` spans, `Errors: 0`), and reported `2,989` tokens in `2,816 ms` (`v1-buggy`, [trace](https://vikas-sharma-ao.sentry.io/explore/traces/trace/36d65700f96443dfb9f59bd9f2873c8c)) and `2,936` tokens in `2,706 ms` (`v2-fixed`, [trace](https://vikas-sharma-ao.sentry.io/explore/traces/trace/0978c7434df440bc8285d28df8970f19)). Gemini normalized the vendor ID and passed `compact: true` on its own even in `v1-buggy`, which is why the deterministic replay harness stays useful for reproducing the `18 -> 10` bug. The live test also caught a hardcoded `gen_ai.provider.name: "openai"` attribute, now auto-detected from `OPENAI_BASE_URL` / `AGENT_MODEL` (`google_genai` for Gemini per `@sentry/node` v11) with an optional `AGENT_PROVIDER` override and verified on a follow-up live `v2-fixed` run ([trace `04e20931`](https://vikas-sharma-ao.sentry.io/explore/traces/trace/04e20931d01242d5a7d808d33e598ed1), `13` spans, `3,111` tokens, `4,613 ms`). An earlier HTTP `404` when trying retired `gemini-2.5-flash` also surfaced a misleading `"OpenAI API error"` prefix on non-OpenAI errors; commit [`a319e12`](https://github.com/vikassharma270907-alt/flowguard-sentry-agent-tracing/commit/a319e12d338806789ca87ab8bb0eab83770140b2) adds provider-aware JSON error unwrapping (`formatProviderApiError`), and the test alert is resolved in Sentry.

## Takeaway

Correct answers hide expensive bugs. Tracing the full `invoke_agent -> chat -> execute_tool -> decide` tree in Sentry turned an "invisible" 9.5x token burn into four obvious, testable fixes — and even caught my own trace-isolation bug before publishing.