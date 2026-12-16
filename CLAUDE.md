# Steward: notes for Claude Code

Personal chief-of-staff bot (Telegram + Claude). Single user. Read `docs/design/original-plan.md` for product intent and `docs/REUSE.md` before writing anything that might already exist in open source.

## Commands
- `npm test` runs vitest with PGlite (in-process Postgres); no Docker needed. Run it before claiming anything works.
- `npm run typecheck` runs tsc over every workspace. Keep it clean.
- `npm run db:generate` creates a migration after editing `packages/core/src/db/schema.ts`. Never hand-edit applied migrations.

## Architecture rules
- **Domain data changes only through services** in `packages/core/src/services/*`. The LLM reaches them only via the typed tools in `packages/brain/src/tools.ts`.
- **Services take `now: Date`.** Don't call `new Date()` deep inside logic; it keeps tests deterministic.
- **Prompt caching depends on a stable prefix.** Keep `SYSTEM_PROMPT` and the tool list byte-stable. Per-request state goes in `buildStateSnapshot` (sent as a trailing `role: "system"` message), never in the system prompt.
- **History is replayed as plain text only.** Never replay thinking blocks or edit earlier turns (Opus 5.5 binds thinking to an exact prefix).
- **Model choices live in `packages/brain/src/models.ts`.** Model ids: `claude-opus-5-5` (chat, plans, reviews) and `claude-haiku-5-5` (bulk classification). Opus 5.5 rejects `budget_tokens`, `thinking: disabled`, forced `tool_choice` and prefill; use `output_config.effort`.
- **Ids:** the LLM sees 8-char short ids; services resolve prefixes via `resolveId`.
- **Deterministic before LLM:** rules, triggers, budgets and ranking are plain code. The LLM writes language and makes judgment calls on top.
- **Guardrails** (audit log, spend cap, no deletes, untrusted wrapper, quote-verified memory writes) are features; don't bypass them in new code.
- **Proactive engine** (`core/services/{detectors,matters}.ts`, `brain/src/observer.ts`): detectors are code; evidence holds only material fields; delivery is decided by `decideDelivery` (code), never by the model. New proactive features = a new detector type + buttons, not a new loop.
- **Decider** (`brain/src/decider.ts`): only non-sensitive features (enums/numbers). `assertNoFreeText` enforces it for Nace.
- **Web app** (`apps/web`): its own tsconfig (DOM). Types in `src/lib/api.ts` mirror the server JSON; update both together. Charts follow the dataviz skill (fixed slot order, table view).
- **Tracking privacy** (`apps/mac-agent/src/summarise.ts`): only app/bundle id, domain and seconds per 15-min slot may leave the Mac. There's a test asserting no titles or URLs; keep it passing. Categories: `core/planning/categories.ts` (domain rules beat app rules; user > llm > seed).
- **Fetching URLs**: only through `safeFetch` in `apps/server/src/integrations/web.ts` (SSRF guardrail). Never `fetch` a user-, LLM- or web-supplied URL directly. Page text is untrusted: wrap it with `untrusted()` before any prompt.
- **Web research** (`brain/src/learning.ts` `recommendNext`): the web_search step must have no domain tools; results only become "suggested" items and need approval.
- **Learning limits**: max 3 active tracks and 5 queued per track (`core/services/learning.ts`). These are product decisions, not bugs.
- **Proactive sends** go through `recordingNotifier` (apps/server/src/events.ts) so they're saved to the conversation and pushed live. Never call the Telegram notifier directly.
- **Live updates**: anything that changes data outside an `/api` mutation (jobs, ingest, bot) must call `bus.emit(...)` / `onChange`.
- **Weekly review** numbers come only from `computeWeekMetrics`; the LLM never estimates numbers.
- **Visual check**: `npm run web:build && npm run preview` (demo data, PGlite, no Docker).
- **Providers** (`brain/src/provider.ts`): always create clients with `createClaudeClient` and pass models through `modelFor` / `extrasFor`. Bedrock gets prefixed ids and no `betas`/`fallbacks`. Non-Claude providers (OpenAI, Gemini, OpenRouter, Ollama, OpenAI-compatible) carry `client.ai` and go through the Vercel AI SDK; every Claude SDK call site must branch on `client.ai` (today: `structured` in llm.ts, `respond` in agent.ts, `testConnection`, the eval judge). Routes pick the main or fast model via `tier`. Features only Claude has (web search) throw `FeatureUnavailableError`; don't silently degrade.
- **External actions** (anything that writes outside Steward, such as calendar events) go through `proposeApproval` → user decision → executor in `apps/server/src/approvals.ts`. Never call an external write from a tool directly.
- **MCP** (`apps/server/src/mcp.ts`): tools in `NOT_FOR_MCP` (memory edits, approvals) are never exposed; read tokens get only `READ_ONLY_TOOLS`. New tools must be classified in `tools.ts`.
- **Semantic memory** (`core/services/semantic.ts`): embeddings are indexed in the background by content hash. Search must keep working with embeddings off (keyword fallback).
- **Evals**: run `npm run eval` before changing prompts, tools or models, and compare with `evals/baseline.json`.
- **Memory** (`core/services/memory.ts`, table `insights`): typed memories about the user. Writes go through `remember()` (dedupes into evidence, `replaces` retires the old one as superseded). Never delete: retire with a reason. Background reflection (`brain/src/reflect.ts`) only files *proposals* (status `proposed`) with a verified quote; the user confirms via the evening offer (`offerMemories`) or the Memory page. Confirmed, unexpired memories go into `memoryBlock` with their short ids. Ideas and decisions stay in `notes`.
- **Scheduling** (`core/planning/schedule.ts` pure scheduler + `core/services/schedule.ts`): the LLM picks priorities; the timetable is always built in code (`buildSchedule` → stored on the plan version as `schedule`). Pace comes from focus sessions (`learnedPace`), energy from tracked productive activity (`energyProfile`, default curve until 5 days / 10 h of data). Auto-reshuffle (`reshuffleIfSlipped`, from `observerTick`) saves a new plan version and the `plan_slipping` detector tells the user; delivery rules still apply. Never let the model invent times: it presents the stored timetable. Pins (`core/services/pins.ts`, table `schedule_pins`, parsed by `planning/clock.ts`) are fixed blocks no reshuffle moves; unpin sets `removed_at`. Pace per type of work (`planning/pace.ts`) and lunch/end of day (`planning/rhythm.ts`, `services/rhythm.ts`) are learned with fallbacks and Settings overrides; a learned end of day under 6 h after waking is ignored. Invariants are enforced by `core/test/schedule-properties.test.ts` (10k random days): run it after any scheduler change.
- **Learning** (`core/services/learning.ts`, `recall.ts`; `brain/src/learning.ts`): sessions get a goal and check questions on start (cheap model, deterministic fallback); items link to a roadmap milestone; finishing the last item for a milestone offers to close it (button `lm:`). Every takeaway gets one FSRS recall card (`ts-fsrs`; the session's `recall_question` becomes its prompt); reviews via button `q:`, `/quiz`, the evening offer (≤2/day), the dashboard deck, or the `quiz_*` tools. Never reveal a card's answer before the user tries.
- **Tool coverage**: anything the dashboard or buttons can do should have a tool. Domain tools live in `tools.ts`; server-backed ones in `tools-ops.ts` (rituals, approvals, nudges, usage, health, limits, sign-in link) and `tools-calendar.ts` (events, free time, sync, approval-gated add/move/delete of Steward-created events only), wired through `ToolContext.ops` / `.calendar`. Approving actions, raising spending limits and sign-in links need a verbatim `user_quote`. Secrets, device/WhatsApp linking and data export stay dashboard-only. Classify every new tool in `READ_ONLY_TOOLS` / `NOT_FOR_MCP`.
- **Runtime config** (`apps/server/src/config.ts`): only bootstrap settings (DATABASE_URL, APP_SECRET, PUBLIC_URL, PORT) come from env. Everything else is a field in `SECTIONS`, stored encrypted and editable in the dashboard; an env var with the field's name overrides and locks it. Read values through `config.get()` / `config.limits()` at use time (never capture them at startup), and rebuild clients in the `config.onChange` listener in `index.ts`. Secrets are write-only: `view()` never returns them.
- **Channels**: Telegram (`telegram.ts` runtime + `bot.ts`) and WhatsApp (`whatsapp.ts`, Baileys linked device). Button actions live in `buttons.ts` (`handleButton`), shared by both; WhatsApp shows buttons as numbered options. Proactive sends go through the channel router in `index.ts`, then `recordingNotifier`. Only the owner gets through on either channel; keep the owner checks and the group/status filters. Voice notes (`integrations/voice.ts`): transcribed via the AI SDK, inside the daily budget, never stored; the transcript enters the conversation as `[voice note] …` and the reply opens with `heardLine`.
- **Design system**: `docs/brand-guidelines.md` + `apps/web/design-tokens.json`. Tailwind's stone/amber/emerald/red/sky ramps are remapped to brand ramps in `index.css`; use them and the `--surface` / `--hairline` vars, not raw hex. Page titles use `font-display` via `PageHeader`.

## Deploy
- Provider-neutral, local-first: `scripts/setup.sh` (local) and `scripts/setup.sh cloud <domain>` (any server, Caddy HTTPS). Always run compose through `scripts/compose.sh` (it loads the repo `.env` for interpolation and adds the `cloud` profile). Don't assume a specific host, cloud or GitHub. See `docs/DEPLOY.md`.
- Optional CI/CD: `.github/workflows/ci-cd.yml` (checks → image → smoke + Trivy → deploy only when `vars.DEPLOY_ENABLED == 'true'`). The server side is `infra/deploy.sh` (backup → swap → health → rollback).
- Data moves with `scripts/backup.sh` / `scripts/restore.sh`; keep `APP_SECRET` the same or saved credentials can't be decrypted.
- Migrations must stay backward compatible (expand, then contract in a later release) so automatic rollbacks keep working.

## Conventions
- TypeScript ESM on Node 24, run directly with tsx. Imports use `.ts` extensions inside packages.
- Workspace packages export `src/index.ts` directly; there is no build step.
- Ported third-party code keeps a header naming its origin, plus an entry in `THIRD_PARTY_NOTICES.md`.
- Telegram replies are plain text (no parse_mode); `chunkText` handles the 4096-char limit.
