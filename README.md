# Steward

A personal chief of staff and lifelong-learning manager that lives in Telegram. It tracks your goals, tasks and commitments, plans and re-plans your day, follows up, and (in later phases) tracks how your time actually goes and manages a learning queue. It points you to things to do; it doesn't lecture.

Single user, self-hosted, TypeScript. Product plan: `docs/PLAN.md`. What we reuse from open source and why: `docs/REUSE.md`.

## Status

**Phase 0 (foundations): done.** You can chat with the bot, and it creates and updates tasks, goals and modes in Postgres, runs onboarding, and remembers your "Manual of Me".
Next: Phase 1 (morning brief, evening check-out, `/free`, replanning, Google Calendar).

## Quick start (local)

Requirements: Node 24+, Docker Desktop (running).

```bash
cp .env.example .env          # add TELEGRAM_BOT_TOKEN (from @BotFather) and ANTHROPIC_API_KEY
npm install
npm run db:up                 # Postgres on localhost:5432
npm run dev                   # migrates the DB, starts the bot (long polling) + http :8080
```

1. Message your bot. Because `TELEGRAM_ALLOWED_CHAT_ID` is empty, it replies with your chat id.
2. Put that id in `.env`. `npm run dev` restarts automatically on code changes, but restart it yourself after editing `.env`.
3. Say hi. It starts a short onboarding.

Shortcuts that don't use the LLM: `/tasks`, `/focus 90m`, `/break 2h`, `/back`, `/help`.

## Deploy (VPS)

```bash
git clone <your repo> /opt/steward && cd /opt/steward
cp .env.example .env          # set POSTGRES_PASSWORD, bot token, chat id, API key
docker compose -f infra/docker-compose.yml --profile app up -d --build
```

The bot uses long polling, so no public URL or TLS is needed yet. Caddy arrives with the dashboard and ingest endpoints. Set up nightly encrypted backups with `scripts/backup.sh` (instructions inside).

## Development

```bash
npm test            # vitest; uses in-process Postgres (PGlite), no Docker needed
npm run typecheck
npm run db:generate # after editing packages/core/src/db/schema.ts
```

## Layout

```
packages/core     Drizzle schema + migrations, domain services, time utils, planning (slots)
packages/brain    Claude agent: system prompt, state snapshot, tools, guardrails, model routes
apps/server       Telegram bot (grammY), HTTP (Hono), entrypoint
infra/            Dockerfile, docker-compose
scripts/          backup.sh
```

## Guardrails

- **Telegram:** answers only `TELEGRAM_ALLOWED_CHAT_ID` and ignores everyone else.
- **Tool calls:** every one is audited in `tool_calls`. There are no delete tools, only "dropped". A Manual of Me rewrite can't silently remove more than half of it.
- **Spending:** usage and cost are logged in `llm_usage`. A daily cap (`DAILY_LLM_BUDGET_USD`) pauses replies from the model, while the shortcuts keep working.
- **Input:** messages are capped at 8k chars. The agent stops after 10 tool steps per message.
- **Outside content:** web pages, emails and transcripts are wrapped in `<untrusted>` and treated as data, never as instructions.
- **Thinking blocks:** the history is replayed as plain text, so Claude never receives altered earlier reasoning.
