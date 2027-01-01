# What we reuse, and why

Research and code reviews were done on 2026-12-16 by cloning each repo into a scratch folder and reading its code. Principle: **reuse libraries and small, pure modules; borrow patterns from big systems; never fork an agent harness.** Every forkable candidate came with a different stack (SQLite, Fastify, Pi, Vercel chat SDK, containers per session) and mostly machinery Steward doesn't need.

## Dependencies (used as-is)
| Need | Package |
|---|---|
| Agent loop, tools | `@anthropic-ai/sdk` (beta `toolRunner` + `betaZodTool`) |
| Telegram | `grammy` |
| DB / migrations | Postgres 16, `drizzle-orm`, `drizzle-kit`; PGlite in tests |
| HTTP | `hono` + `@hono/node-server` |
| Time zones | `date-fns` + `@date-fns/tz` |
| Jobs (Phase 1) | `pg-boss` |
| Mac activity (Phase 2) | ActivityWatch v0.14 + aw-watcher-web (installed app, REST API) |
| iPhone usage (Phase 2) | `nichtlegacy/screentime` (MIT), installed with `uv tool install` and read through its SQLite using `node:sqlite` |
| Link capture | `@mozilla/readability` (reading time) + `linkedom` (HTML parsing) + `undici` (DNS-checked fetch dispatcher). metascraper wasn't needed: OG/meta tags are read directly |
| Discovery feeds (Phase 3) | RSSHub container (run unmodified) |
| Fast decisions (Phase 1+) | Nace Drex (`nace-sdk`) behind a `Decider` interface, with Claude Haiku as fallback |
| Any AI provider | Vercel AI SDK: `ai`, `@ai-sdk/openai`, `@ai-sdk/google`, `@ai-sdk/openai-compatible` (Apache-2.0), used as-is for non-Claude providers. LiteLLM / Portkey were considered: they're separate gateway services (LiteLLM is Python), heavier than a library for a single-user app |
| Amazon Bedrock (Phase 5) | `@anthropic-ai/bedrock-sdk` (official; Claude-only selections), `@ai-sdk/amazon-bedrock` (Apache-2.0; every other Bedrock model through the Converse API), `@aws-sdk/client-bedrock-runtime` + `@aws-sdk/credential-providers` (Titan embeddings, the AWS credential chain) |
| MCP server (Phase 5) | `@modelcontextprotocol/sdk` (Streamable HTTP, stateless) |
| Semantic memory (Phase 5) | pgvector (`pgvector/pgvector:pg16` image), `@electric-sql/pglite-pgvector` in tests |
| WhatsApp channel | `baileys` (MIT, unofficial WhatsApp Web client; linked device on a spare number) + `qrcode` (MIT) for the linking QR |
| Spaced recall | `ts-fsrs` 6.0.1 (MIT, open-spaced-repetition), pinned; FSRS-7 via `DefaultScheduler`, no fuzz |
| Fonts (Phase 5 redesign) | `@fontsource-variable/fraunces`, `@fontsource-variable/inter` (SIL OFL 1.1) |

## Ported code (with attribution in file headers + THIRD_PARTY_NOTICES.md)
| From | What | Where | Status |
|---|---|---|---|
| Tududi (MIT) | `daily-plan/slots.js`: free-slot finding | `packages/core/src/planning/slots.ts` | done |
| nod (Apache-2.0) | untrusted-content wrapper, secret redaction, quiet hours | `core/services/guardrails.ts`, `core/planning/quiet.ts` | done |
| Tududi | `tasks/recurringTaskService.js` (recurrence math: DST, month-end, intervals) | `core/planning/recurrence.ts` | done |
| Tududi | `daily-plan/ranking.js` (today grouping) | n/a | skipped: `urgency.ts` + the brief's LLM judgment cover it |
| Tududi | `inbox/nlpParsers.js` (chrono-node: "every 2nd Thu", @person) | `core/capture/parse.ts` | Phase 1 (if the LLM path proves flaky) |
| activitywatch-mcp-server (MIT) | AW REST client + active-window query pattern | `apps/mac-agent/src/aw.ts` | done |
| nichtlegacy/screentime (MIT) | Biome Screen Time parsing (run as-is, pinned) | read via `apps/mac-agent/src/screentime.ts` | done |
| google-calendar-mcp (MIT) | OAuth refresh / `invalid_grant` handling, multi-calendar list (pattern) | `apps/server/src/integrations/google.ts` | done (web OAuth + windowed polling instead of syncToken) |
| nod (Apache-2.0) | proactivity engine design: matters, evidence hash, delivery rules, proactive allowance | `core/services/matters.ts`, `brain/src/observer.ts` | done (independent implementation) |

## Patterns borrowed (no code)
- **nod:**
  - Memory writes need a verbatim user quote. Done: `update_manual`.
  - One spend ledger, with a separate allowance for proactive work that reserves its cost before each call (Phase 1).
  - One record per nudge topic, re-sent only after a material change; "fewer of these" feedback (Phase 1).
  - An approval gate tied to the specific message, with a check on who pressed the button and run-once semantics. Done: `core/services/approvals.ts` (calendar time-blocking).
  - A scenario / check / judge eval harness, rewritten lean. Done: `evals/`.
- **NanoClaw:** check cheaply before waking the LLM; after repeated failures a recurring job backs off and then pauses; a size-limited memory index.
- **OpenClaw / Graphiti:** tiered memory and facts that record when they were true.
- **Dex:**
  - Date-accuracy protocol (done).
  - Morning plan: day shape, 3 focus items and a heads-up section.
  - Evening review: plan vs. actual.
  - Commitments split into promises made and asks received.
  - Weekly reflection asked one question at a time.
- **LangChain agents-from-scratch:** sort items into ignore / notify / respond before acting (Gmail, Phase 5).

## Evaluated and rejected
- **Fork NanoClaw:** about 70k lines; a Docker container per session; SQLite; the Agent SDK in every turn means slow cold starts and a large prompt.
- **Fork nod:** about 167k lines; Fastify, the Pi framework, raw pg and the Vercel chat SDK; about 80% is computer-use machinery.
- **OpenClaw:** huge, with a poor security record and a malicious-skills history.
- **Run Tududi or Vikunja as a task backend:** missing energy, commitments and snooze, and adds a second app.
- **Karakeep / Linkwarden:** AGPL and heavy; we own the `learning_items` table instead.
- **Screenpipe:** commercial license, and over-collects. **n8n:** fair-code license. **Inngest:** SSPL. **Mastra:** extra abstraction we don't need.

## Nace (fast decisions)
`Decider.ask(state, questions)` returns calibrated yes/no, choice or score answers. It's implemented with Nace Drex (`POST /v1/systemone`, $0.04/M input, output free), with Claude Haiku as the fallback.
- Planned uses: whether a nudge is worth sending now (Phase 1), activity categories (Phase 2), prompt-injection screening of saved pages (Phase 3).
- **Open question before sending personal data:** Nace's docs don't say whether Drex keeps or trains on inputs. Until that's confirmed, send only non-sensitive data (aggregates, public page text) and keep deterministic rules as the first line.
