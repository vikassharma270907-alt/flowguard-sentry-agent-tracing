# FlowGuard Treasury Copilot — Sentry Agent Tracing Lab

A runnable TypeScript/Node.js multi-step treasury AI agent instrumented with **Sentry Agent Tracing** (`@sentry/node` `11.29.0`) for the DEV Community [Sentry Agent Tracing Challenge](https://dev.to/challenges/sentry-2026-12-02) (`#sentrychallenge`, deadline **December 27, 2026 at 11:59 PM PST**).

- **Live interactive trace explorer (static demo):** https://flowguard-treasury-copilot-sentry-agent-tracing-6qg76ujzp5.openbot.site
- **Repository:** https://github.com/vikassharma270907-alt/flowguard-sentry-agent-tracing

It demonstrates a concrete, reproducible **before (`v1-buggy`) vs. after (`v2-fixed`)** debugging workflow using modern `gen_ai.*` spans (`gen_ai.invoke_agent`, `gen_ai.memory.client`, `gen_ai.chat`, `gen_ai.execute_tool`, `gen_ai.decide`) and isolated per-run Sentry traces/conversations.

## What Was Fixed (`v1-buggy` -> `v2-fixed`)

1. **Vendor ID normalization bug (`VENDOR_ID_FORMAT_MISMATCH`):** `v1-buggy` sends raw display names like `"AWS Cloud Services Ltd."` straight into `lookup_vendor_policy`, failing twice before guessing `"aws-cloud"`. `v2-fixed` normalizes vendor names first (**2 -> 0 failed tool calls**).
2. **Duplicate tool calls & extra LLM turns:** `v1-buggy` re-fetches the same account balance 3x and full ledger 2x across 6 sequential LLM turns. `v2-fixed` batches independent reads in parallel and memoizes tool results per request (**9 -> 4 tool calls, 3 -> 0 duplicates, 6 -> 3 LLM calls**).
3. **Context bloat (full 48-row ledger dump):** `v1-buggy` returns all 48 raw December ledger rows (`compact: false`) twice and keeps them inside every subsequent prompt. `v2-fixed` uses `compact: true` (exact vendor totals + 2 recent matched rows: **96 -> 2 ledger rows sent**).
4. **Prompt caching accounting:** `v2-fixed` tracks cached static prefix tokens using `gen_ai.usage.cache_read.input_tokens` strictly as a subset of `gen_ai.usage.input_tokens` (matching Sentry's Dec 2026 cost formula).
5. **In-process trace isolation catch:** Our first multi-scenario run shared one `trace_id` across all 6 runs because `@sentry/node` reuses the active propagation context. Wrapping each invocation in `Sentry.withIsolationScope()` + `Sentry.startNewTrace()` fixed it so every run gets its own trace and Conversation ID.

## Verified Results (`replay` mode, zero paid LLM credits)

> **Transparency label:** All metrics below were executed locally in `AGENT_MODE=replay` with **zero paid LLM API calls**. Token counts are `Math.ceil(chars / 4)` estimates computed directly from the real serialized prompt/response JSON payloads. Estimated USD costs use OpenAI's published `gpt-4o-mini` reference rates (`$0.15/1M` input, `$0.075/1M` cached input, `$0.60/1M` output). Wall-clock duration is actual local execution time (`REPLAY_SIMULATE_LLM_DELAY_MS=0`, no synthetic sleeps). Switch to `AGENT_MODE=live` with `OPENAI_API_KEY` for live provider tokens and latencies.

| Scenario | Version | LLM Calls | Tool Calls | Dup / Err | Ledger Rows | Input Tokens (Cached) | Total Tokens | Est. Cost USD | Verdict |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- |
| AWS Cloud ($8,400) | `v1-buggy` | 6 | 9 | 3 / 2 | 96 | 27,644 (0) | 28,207 | $0.004484 | ESCALATE |
| AWS Cloud ($8,400) | `v2-fixed` | 3 | 4 | 0 / 0 | 2 | 2,679 (770) | 2,967 | $0.000517 | ESCALATE |
| Vercel Pro ($1,850) | `v1-buggy` | 6 | 9 | 3 / 2 | 96 | 27,537 (0) | 28,096 | $0.004466 | APPROVE |
| Vercel Pro ($1,850) | `v2-fixed` | 3 | 4 | 0 / 0 | 2 | 2,650 (770) | 2,941 | $0.000514 | APPROVE |
| Stripe Billing ($9,200) | `v1-buggy` | 6 | 9 | 3 / 2 | 96 | 27,609 (0) | 28,174 | $0.004480 | ESCALATE |
| Stripe Billing ($9,200) | `v2-fixed` | 3 | 4 | 0 / 0 | 2 | 2,663 (770) | 2,954 | $0.000516 | ESCALATE |

**Per-run reduction (AWS invoice):** **-50.0%** LLM calls, **-55.6%** tool calls, **-100.0%** duplicates & errors, **-97.9%** ledger rows sent, **-89.5%** total tokens, **-88.5%** estimated USD cost — with the exact same policy verdict (`ESCALATE`).

## Environment Variables

Copy `.env.example` to `.env` (never commit `.env`):

| Variable | Required | Default | Purpose |
| :--- | :--- | :--- | :--- |
| `SENTRY_DSN` | For live Sentry ingestion | unset (local-only) | Project DSN from Sentry (`sentry-agent-tracing-lab`) |
| `SENTRY_ENVIRONMENT` | No | `development` | Sentry environment tag |
| `SENTRY_RELEASE` | No | `flowguard-copilot@2.0.0` | Sentry release tag |
| `AGENT_MODE` | No | `replay` | `replay` ($0 local harness) or `live` (OpenAI-compatible API) |
| `AGENT_MODEL` | No | `gpt-4o-mini` | Raw model ID sent to `gen_ai.request.model` |
| `OPENAI_API_KEY` | Only for `AGENT_MODE=live` | empty | API key for live Chat Completions |
| `OPENAI_BASE_URL` | No | `https://api.openai.com/v1` | Compatible endpoint override |
| `DEMO_USER_ID` | No | `vikas-treasury-ops` | Shown in Sentry Conversations User column |
| `DEMO_USERNAME` | No | `vikas` | Shown in Sentry Conversations User column |
| `REPLAY_SIMULATE_LLM_DELAY_MS` | No | `0` | Optional synthetic delay per turn (keep `0` for honest wall-clock) |

## Quick Start

### Node.js 20.19+ / 22.12+

```bash
cp .env.example .env
# Add your SENTRY_DSN to .env (optional for local-only mode)
npm install
npm run build
npm test
npm run compare -- --all
```

### Bun 1.5+

```bash
cp .env.example .env
bun install
bun run build
bun test tests/agent.test.ts
bun run dist/src/cli.js compare --all
```

Single mode runs:

```bash
npm run run:buggy
npm run run:fixed
```

Full JSON run output (including span snapshots and span-spec audit results) is saved to `results/latest-comparison.json`.

## Live Sentry Instrumentation Details

- Uses `@sentry/node` `11.29.0` (not deprecated `@sentry/tracing`).
- Uses `tracesSampleRate: 1.0` and `dataCollection: { genAI: { inputs: true, outputs: true } }`.
- Avoids removed/deprecated flags (`streamGenAiSpans`, `enableTruncation`, `gen_ai.request.messages`, `gen_ai.response.text`, `gen_ai.tool.input`, `gen_ai.usage.input_tokens.cached`).
- Uses `Sentry.withIsolationScope()` + `Sentry.startNewTrace()` + `Sentry.setConversationId()` + `Sentry.setUser()`.
- Automated span compliance checker in `src/agent/span-audit.ts` runs on every test and CLI execution.

## Verified Live Sentry Traces (`vikas-sharma-ao / sentry-agent-tracing-lab`)

- **AWS `v1-buggy` (18 spans, 12.87 ms in Sentry):** [Trace `966589abcc8b48249bf4555ba972da0a`](https://vikas-sharma-ao.sentry.io/explore/traces/trace/966589abcc8b48249bf4555ba972da0a)
- **AWS `v2-fixed` (10 spans, 2.26 ms in Sentry):** [Trace `868f9970b57e481e8a7d09cce51ab037`](https://vikas-sharma-ao.sentry.io/explore/traces/trace/868f9970b57e481e8a7d09cce51ab037)
- **Vercel `v1-buggy` (18 spans, 4.33 ms in Sentry):** [Trace `271786f50dc8492b9005c06cdbd15c41`](https://vikas-sharma-ao.sentry.io/explore/traces/trace/271786f50dc8492b9005c06cdbd15c41)
- **Vercel `v2-fixed` (10 spans, 1.61 ms in Sentry):** [Trace `4cc5534726ab47e1a5e47d85947de9b1`](https://vikas-sharma-ao.sentry.io/explore/traces/trace/4cc5534726ab47e1a5e47d85947de9b1)
- **Stripe `v1-buggy` (18 spans, 3.27 ms in Sentry):** [Trace `82da83ddf82241119cce3a3bdefa71c8`](https://vikas-sharma-ao.sentry.io/explore/traces/trace/82da83ddf82241119cce3a3bdefa71c8)
- **Stripe `v2-fixed` (10 spans, 1.59 ms in Sentry):** [Trace `e2cc7d8c3edc489d8e02cd1a20dc3401`](https://vikas-sharma-ao.sentry.io/explore/traces/trace/e2cc7d8c3edc489d8e02cd1a20dc3401)
- **All runs in Explore:** [`gen_ai.invoke_agent` view](https://vikas-sharma-ao.sentry.io/explore/traces/?query=span.op%3Agen_ai.invoke_agent&project=4512663731961936)

> **Screenshot note:** Sentry's trace header displays `Errors: 0` (uncaught exceptions only) even though `v1-buggy` contains 2 `span.status:error` tool spans (`VENDOR_ID_FORMAT_MISMATCH`). When capturing screenshots or reviewing the waterfall, expand the red `execute_tool lookup_vendor_policy` span or open the **Tool Errors** view.

## Note on Bun Preload Warning

When running with Bun without `--preload @sentry/bun/import`, Sentry logs a warning that channel-based auto-integrations are disabled. Manual `Sentry.startSpan` calls (used throughout this repo) still flush and ingest directly to Sentry.
