# Architecture

Steward is a TypeScript monorepo (npm workspaces, ESM, Node 24, run directly with `tsx`; no build step except the dashboard). One server process handles chat channels, the HTTP API, the MCP endpoint, device ingest and background jobs, on top of a single Postgres database.

## Packages

| Package | Role | Key files |
|---|---|---|
| `packages/core` | Database schema and migrations (Drizzle), domain services, pure planning code, detectors and delivery rules. No LLM calls. | `db/schema.ts`, `services/*`, `planning/schedule.ts`, `services/detectors.ts`, `services/matters.ts`, `services/guardrails.ts` |
| `packages/brain` | Everything that talks to a model: the chat agent and its typed tools, rituals, weekly review, proactive observer, decider, memory reflection, learning recommendations, provider abstraction, model routing, prompts. | `agent.ts`, `tools*.ts`, `observer.ts`, `rituals.ts`, `reflect.ts`, `provider.ts`, `models.ts`, `prompts.ts`, `context.ts` |
| `apps/server` | The process: Telegram and WhatsApp channels, shared button handling, HTTP API and auth, MCP, ingest, integrations (Google, YouTube, feeds, voice, embeddings, safe web fetch), approval executors, runtime config, pg-boss jobs, live-update bus. | `index.ts`, `http.ts`, `bot.ts`, `whatsapp.ts`, `buttons.ts`, `mcp.ts`, `ingest.ts`, `jobs.ts`, `config.ts`, `approvals.ts`, `events.ts`, `integrations/*` |
| `apps/web` | The dashboard: Vite, React 19, Tailwind 4, TanStack Query, Recharts. Built to `apps/web/dist` and served by the server. | `src/pages/*`, `src/lib/api.ts` (types mirror the server JSON) |
| `apps/mac-agent` | A small CLI installed as a launchd job on your Mac: ActivityWatch + Screen Time → 15-minute totals → `POST /ingest/activity`. | `src/summarise.ts`, `src/aw.ts`, `src/screentime.ts` |
| `evals` | Scenario / check / judge harness that runs the real agent against seeded databases. | `scenarios/index.ts`, `src/runner.ts`, `src/judge.ts` |
| `infra`, `scripts` | Dockerfile, Compose (Postgres + server, Caddy in cloud mode), deploy script, setup/backup/restore, demo preview. | |

Workspace packages export `src/index.ts` directly.

## A chat message, end to end

1. **Channel.** Telegram (grammY, long polling) or WhatsApp (Baileys linked device) receives a message. Only the owner gets through: the linked Telegram chat, or the configured WhatsApp number (groups, status updates and channels are dropped). Voice notes are transcribed first. Links shared on their own are captured to the learning queue without a chat call. Dashboard messages arrive via `POST /api/chat`.
2. **Guardrails before the model** (`brain/src/agent.ts` `respond`): messages over 8,000 characters are refused; if today's estimated spend has reached the daily cap, Steward replies that smart replies are paused (shortcuts keep working).
3. **Context.** The last 20 messages are loaded as plain text. The request is assembled as:
   - `system`: `SYSTEM_PROMPT` (byte-stable), then the memory block (Manual of Me + confirmed memories), with a cache breakpoint;
   - the tool definitions (byte-stable);
   - the history and the new user message;
   - a trailing `role: "system"` **state snapshot** (`buildStateSnapshot`): current time and mode, today's plan and timetable, open loops, learning session state, and so on.
4. **Tool loop.** Claude runs through the Anthropic SDK's tool runner (up to 10 iterations); other providers run through the Vercel AI SDK with the same tools and a 10-step cap. Every tool call is written to the `tool_calls` audit log. Tools call domain services; external writes only create approval requests.
5. **Reply.** The answer is saved to `messages`, usage and cost to `llm_usage`, and the reply is sent (chunked for Telegram's 4,096-character limit; buttons become numbered options on WhatsApp). The in-process event bus pushes the change to open dashboards over SSE.

## Background work

pg-boss (a Postgres-backed queue, no Redis) runs the jobs in `apps/server/src/jobs.ts`:

| Job | When | What |
|---|---|---|
| observer tick | every 5 min | Detectors → matters → delivery rules → decider → prepare → send; also auto-reshuffle |
| morning brief, evening check-out | your profile times, in your time zone | Rituals (plus recall cards and memory suggestions after the check-out) |
| weekly review, discovery digest | your chosen day and time | |
| schedules sync | every 15 min | Re-applies ritual times after you change them |
| calendar sync | every 10 min | When Google is connected |
| classify | every 30 min | Categorise unknown apps and sites (fast model) |
| YouTube | every 30 min | "Learn Later" playlist sync |
| embeddings | every 10 min | Index notes, takeaways and messages by content hash (when embeddings are on) |
| reflect | every 3 h | Memory suggestions from new messages |
| feeds | every 3 h | Fetch discovery feeds |
| maintenance | nightly 03:30 | Yesterday's daily review row, pruning activity blocks older than 90 days, memory upkeep |

All proactive sends go through the channel router in `index.ts` and then `recordingNotifier` (`events.ts`), so they're saved to the conversation and pushed live.

## Prompt caching rules

Claude's prompt cache only hits when the prefix is byte-identical. So:

- `SYSTEM_PROMPT` and the tool list must stay **byte-stable**. Never interpolate times, ids or per-request state into them.
- Per-request state goes into the trailing state snapshot, never into the system prompt.
- The memory block sits after the system prompt with a cache breakpoint; it only changes when your memories change.
- **History is replayed as plain text only.** Thinking blocks are never replayed and earlier turns are never edited (Claude binds thinking to an exact prefix).
- With non-Claude providers there is no prompt caching; the snapshot rides with the newest user turn, since not every provider accepts system messages mid-conversation.

The Usage page shows the cache hit rate.

## Deterministic before LLM

Rules, triggers, budgets and ranking are plain code; the model writes language and makes judgment calls on top. Concretely:

| Decided by code | The model's part |
|---|---|
| Timetable placement (`buildSchedule`), pace, energy, lunch and end of day | Choosing up to three priorities; presenting the stored timetable |
| Detectors, matter evidence, delivery (`decideDelivery`), interruption budget, quiet hours | Preparing a useful draft; wording the nudge |
| Weekly review numbers (`computeWeekMetrics`) | Proposing priorities and patterns from those numbers |
| Spend cap and background allowance with worst-case reservation | |
| Learning limits (3 tracks, 5 queued), backlog promotion | Proposing roadmaps; session goals and check questions |
| Recommendation URLs kept only if the search returned them | Researching and explaining |
| Category rules (user > model > seed) | Categorising unknown apps and sites |
| Memory quote verification, secret filter, nightly upkeep | Proposing memories |
| Approval claim and run-once execution | Proposing calendar changes |

Ids: the model sees 8-character short ids; services resolve prefixes via `resolveId`. Services take `now: Date` instead of calling `new Date()`, which keeps tests deterministic.

## Providers

`brain/src/provider.ts` creates every client through `createClaudeClient`; model ids go through `modelFor` / `extrasFor`. The Claude API uses the Anthropic SDK natively; Bedrock does too when the main and fast models are both Claude (prefixed model ids, no betas or fallbacks), and otherwise carries `client.ai` on the Converse API (`@ai-sdk/amazon-bedrock`, one Bedrock API key as a bearer token). OpenAI, Gemini, OpenRouter, Ollama and OpenAI-compatible APIs carry `client.ai` and go through the Vercel AI SDK; each Claude SDK call site branches on it. Routes (`models.ts`: chat, plan, review, observe, classify) pick the main or fast model. Features only Claude has (the `web_search` server tool) throw `FeatureUnavailableError` instead of silently degrading; learning recommendations avoid needing it by searching with Exa or Firecrawl in code when connected.

## Runtime configuration

Only `DATABASE_URL`, `APP_SECRET` and `PORT` (plus `LOG_LEVEL`, and the optional `PUBLIC_URL`) come from the environment. Steward's public address is detected per request (`apps/server/src/public-url.ts`: explicit `PUBLIC_URL` or Settings → General override, else the browser's origin, else the one last used by the owner, else localhost). Everything else is a field in `SECTIONS` (`apps/server/src/config.ts`), stored AES-256-GCM-encrypted in `integrations`; an environment variable with the field's name overrides and locks it. Code reads values at use time via `config.get()` / `config.limits()`, and `config.onChange` listeners in `index.ts` rebuild clients (the Telegram bot, the AI client, WhatsApp) without a restart. See [configuration.md](configuration.md).

## Data model overview

Postgres 16 with pgvector; schema in `packages/core/src/db/schema.ts`, migrations in `packages/core/migrations`.

| Area | Tables |
|---|---|
| You | `profile` (Manual of Me, time zone, settings), `insights` (typed memories, proposed → confirmed → retired/superseded) |
| Planning | `goals`, `tasks` (task / commitment / follow-up, recurrence, snooze), `task_completions`, `modes`, `day_plans` (versioned, with the stored timetable), `schedule_pins`, `weekly_plans`, `check_ins`, `reviews` |
| Proactive | `matters` (one per topic, evidence hash, state), `nudges` (delivery log and responses), `approvals` |
| Conversation and notes | `messages` (full-text indexed), `notes` (full-text indexed), `embeddings` (vector(512)), `job_cursors` |
| Learning | `learning_tracks` (roadmap milestones), `learning_items` (status, session goal, check questions, takeaway), `recall_cards` (FSRS state), `feeds`, `feed_items` |
| Tracking | `activity_blocks` (15-minute slots), `devices` (Mac, iPhone and MCP tokens, hashed), `device_events`, `category_rules`, `calendar_events` |
| System | `integrations` (encrypted settings and OAuth tokens), `whatsapp_auth` (encrypted session), `tool_calls` (audit), `llm_usage` (spend), `login_tokens` |

Tasks, goals, memories and notes are never hard-deleted by the agent: tasks are dropped, memories retired with a reason, notes replaced. The exception is housekeeping: raw activity blocks are pruned after 90 days.

## Live updates

An in-process `EventBus` (`apps/server/src/events.ts`) streams change events to the dashboard over SSE (`/api/events`). Anything that changes data outside an `/api` mutation (jobs, ingest, the bots) must call `bus.emit(...)` / `onChange`.
