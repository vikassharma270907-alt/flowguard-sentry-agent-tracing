# 2-Minute Demo Script — FlowGuard Treasury Copilot × Sentry Agent Tracing

Target length: **2:00** (for YouTube/Loom recording embedded in the `#sentrychallenge` DEV post).
Clearly state on screen/voiceover whether the run is `AGENT_MODE=replay` (deterministic local harness, `$0` spent) or `AGENT_MODE=live`.

## 0:00 – 0:20 | The Problem & Setup
- **Visual:** Split screen showing the repo `README.md` and the Sentry project (`vikas-sharma-ao / sentry-agent-tracing-lab`).
- **Say:** "Most AI agents fail silently by burning tokens and repeating tool calls while still returning the right answer. This is FlowGuard Treasury Copilot, instrumented with `@sentry/node` v11 Agent Tracing using modern `gen_ai.*` spans and per-run conversation isolation."

## 0:20 – 0:50 | Run the Before (`v1-buggy`) vs After (`v2-fixed`) CLI
- **Visual:** Terminal running `npm run compare -- --all` (or `bun run dist/src/cli.js compare --all`).
- **Say:** "I run both versions against the exact same 3 December treasury invoices. Both return the exact same policy verdicts — ESCALATE, APPROVE, ESCALATE — so without tracing you'd never spot what `v1-buggy` is wasting."
- **Highlight:** The printed Markdown table for AWS Cloud ($8,400): `6 -> 3` LLM calls, `9 -> 4` tool calls, `2 -> 0` failed tool calls, `96 -> 2` ledger rows, `28,207 -> 2,967` tokens (`-89.5%`), `$0.004484 -> $0.000517` (`-88.5%`). Mention that replay tokens are `char/4` estimates from real serialized JSON payloads at published `gpt-4o-mini` rates.

## 0:50 – 1:25 | Inspect the Buggy Trace in Sentry
- **Visual:** Open the `v1-buggy` trace waterfall in Sentry (`Explore -> Traces`) and the **Tool Errors** view.
- **Screenshot note:** Sentry's trace header shows `Errors: 0` because that counter tracks uncaught exceptions, even though `v1-buggy` has 2 `span.status:error` tool spans (`VENDOR_ID_FORMAT_MISMATCH`). Expand a red tool span or open the **Tool Errors** view when recording or capturing screenshots.
- **Say:** "In Sentry's waterfall, three bugs jump right off the screen:
  1. `lookup_vendor_policy` fails twice with `VENDOR_ID_FORMAT_MISMATCH` because it passed `'AWS Cloud Services Ltd.'` instead of `'aws-cloud'`.
  2. `get_account_balance` runs three times and `query_ledger_history` runs twice with no cache.
  3. Each `query_ledger_history` call dumps all 48 raw ledger rows (`compact: false`), blowing up every subsequent `gen_ai.chat` prompt."

## 1:25 – 1:50 | Inspect the Fixed Trace & Bonus Catch
- **Visual:** Switch to the `v2-fixed` trace (`10 spans` instead of `18`), then briefly show `src/agent/runner.ts` (`withIsolationScope` + `startNewTrace`).
- **Say:** "After normalizing vendor slugs, memoizing tool reads in parallel, projecting compact ledger summaries, and tracking `gen_ai.usage.cache_read.input_tokens` strictly as a subset of `input_tokens`, the trace drops from 18 spans to 10 with zero errors and zero duplicates. Bonus catch from tracing: my first multi-run script leaked one `trace_id` across all 6 runs until I added `withIsolationScope` and `startNewTrace`."

## 1:50 – 2:00 | Wrap & How to Reproduce
- **Visual:** `bun test tests/agent.test.ts` (or `npm test`) showing `11 pass, 0 fail` plus link to the GitHub repo and DEV post.
- **Say:** "Everything is reproducible in one command in replay mode for zero dollars, or flip `AGENT_MODE=live` with an `OPENAI_API_KEY` for live provider traces. Links are in the post below."
