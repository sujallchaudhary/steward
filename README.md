# Steward

A personal chief of staff and lifelong-learning manager that lives in Telegram. It tracks your goals, tasks and commitments, plans and re-plans your day, follows up, and (in later phases) tracks how your time actually goes and manages a learning queue. It points you to things to do; it doesn't lecture.

Single user, self-hosted, TypeScript. Product plan: `docs/PLAN.md`. What we reuse from open source and why: `docs/REUSE.md`.

## Status

**Phase 0 (foundations) and Phase 1 (chief of staff core) are done:**
- **Chat** in Telegram or the dashboard. It captures tasks, promises, follow-ups, goals, ideas and decisions, and replans your day.
- **Rituals:** a morning brief (3 priorities that fit your calendar) and an evening check-out (plan vs. actual).
- **Proactive engine:** checks every 5 minutes, prepares the work (for example a ready-to-send draft for a promise that's due), and messages you only when it's worth it. Quiet hours, focus and break modes, snooze, a daily interruption budget, and "fewer of these" feedback all hold it back.
- **Second brain:** notes, ideas, and decisions with their reasons, plus full-text recall over notes and every past conversation ("that AI tutor idea from last month").
- **Recurring tasks:** "weekly:MO,TH", "monthly:last", "monthly:2TH"…
- **Google Calendar** (read-only), shown as free time and agenda.
- **Dashboard:** Today, Tasks, Goals, Second brain, Proactive inbox, Usage & audit, Connectors, Settings.

**Phase 2 (tracker) is done:**
- **Mac agent:** summarises ActivityWatch and iPhone Screen Time locally and sends only app/domain/seconds per 15 min.
- **iPhone Shortcuts:** wake-up starts the morning brief; app opens feed real-time drift detection.
- **Categorisation:** rules first, Claude only for unknown apps/sites, and your corrections always win.
- **Time page:** an actual-vs-plan strip on Today; the evening check-out asks about untracked gaps.
- **Drift check-ins:** only for unplanned leisure while planned work waits, never during declared breaks.

Setup guide: [docs/TRACKING.md](docs/TRACKING.md).

**Phase 3 (Learning OS) is done:**
- **Tracks:** up to 3 learning tracks, each with roadmap milestones (Claude proposes in chat; you approve). A queue of 5 per track; the rest waits in the backlog.
- **Saving links:** share any link to the bot and it's saved with title, length and a likely track, with no chat call. Videos in your YouTube "Learn Later" playlist sync automatically.
- **Takeaways:** finishing an item asks for a one-line takeaway.
- **"What next?":** web research in an isolated step. Suggestions wait for your OK, and only links the search actually returned are kept.
- **Elsewhere:** `/learn` in Telegram; the Learning page; `/free` offers your next learning item; a nudge when a track stalls for a week.

**Phase 4 (reviews and insights) is done:**
- **Weekly review:** at your chosen time, with numbers computed by code. It covers time by kind and category, daily plan follow-through, promises kept/late/missed, focus time per goal (from focus sessions started on a task, goal or learning item), learning, nudge effectiveness, and when unplanned leisure peaks.
- **What Opus proposes:** next week's 3 priorities (you accept or edit), 1–3 patterns (you confirm; confirmed ones join Steward's always-loaded memory), and nudge types worth muting.
- **Where it shows up:** the Review page on the dashboard and `/review` in Telegram. Accepted weekly priorities steer every morning brief that week.
- **Live dashboard:** updates instantly over a server event stream. The conversation panel shows everything, including messages Steward sent on its own.

**Phase 5 (expansion) is done:**
- **Calendar time-blocking:** Steward proposes focus blocks for today's priorities in free calendar time. Nothing is written until you approve it (Telegram buttons or the dashboard). Each approval runs once. Calendar write access is opt-in from Connectors.
- **Weekly discovery digest:** add RSS/Atom feeds or YouTube channels. Once a week you get at most 4 picks for your tracks plus 1 serendipity pick, chosen only from real feed items. One tap saves a pick to your queue (`/digest` in Telegram).
- **Semantic memory:** notes, learning takeaways and past conversation are embedded (Bedrock Titan or Voyage). Recall finds things "related by meaning", not just by keyword.
- **MCP server:** Claude Code and Claude Desktop can query Steward at `/mcp` with a read-only or full token from Connectors. Memory edits and calendar writes are never exposed.
- **Amazon Bedrock:** run on your AWS credits (see below).
- **Eval harness:** `npm run eval` runs 30 conversation scenarios against the real agent, scored by code checks and a Haiku judge, and compares the results with a baseline.
- **Smarter scheduling:** the morning brief's priorities become a real timetable, built in code: demanding work in your best hours and easy work in the dips, deadlines respected, buffers, lunch, long work split into ≤90-minute stretches, and anything that won't fit listed rather than dropped. It learns your **pace** (how long tasks really take vs. your estimates, from focus sessions) and your **energy curve** (when you actually do focused work, from tracking). If a block slips, the rest of the day is reshuffled and you get one line about what moved (at most 3 times a day). See it on Today, ask "reshuffle my day", or press Reshuffle.
- **Memory (after nod):** Steward keeps typed memories about you (facts, preferences, people, routines, plans with end dates) in every conversation. Corrections replace instead of piling up, and the old version is archived with the reason. A background pass every 3 hours suggests things worth remembering, each with your exact words, and asks you during the evening check-out (Keep / Not right). A nightly no-AI clean-up expires old plans and merges duplicates. The **Memory** page lets you review, edit, restore and export everything.
- **Redesigned dashboard:** a calm ink-and-brass identity (Fraunces + Inter), a daily briefing, and grouped navigation. See `docs/brand-guidelines.md`.

## Which AI runs it

Choose under **Connectors → AI model**. Changes apply immediately, without a restart.

- **Claude API** (recommended) or **Claude on Amazon Bedrock**: Steward is built and tested on Claude, with prompt caching, effort control and refusal fallbacks. On Bedrock, enter a region plus a Bedrock API key or access keys, or leave them empty to use the server's AWS profile or role.
- **Any other provider**, through the [Vercel AI SDK](https://github.com/vercel/ai): OpenAI, Google Gemini, OpenRouter (hundreds of models with one key), Ollama (models on your own computer), or any OpenAI-compatible API (Groq, DeepSeek, Mistral, LM Studio, vLLM…). Enter a main model, an optional fast model for background work, and its price per million tokens so the spending cap keeps working (0 for local models).

Learning recommendations use Claude's web search. With Bedrock or another provider, they use a Claude API key for that one step if you save one. Replies, plans and suggestions on other models are only as good as the model: pick one with reliable tool calling.

## Try the dashboard (no setup)

```bash
npm install && npm run web:build && npm run preview                       # scripted demo
ANTHROPIC_API_KEY=sk-ant-… npm run preview                               # live: the real Claude on demo data ($1/day cap)
```
This uses demo data and in-memory Postgres; no Docker or Telegram needed. Open one of the printed sign-in links. Things happen on their own: activity flows in and nudges arrive. In live mode the real proactive observer runs every minute.

## Run it (your computer first, a server later)

The only requirement is [Docker](https://docs.docker.com/get-docker/).

```bash
git clone <this repo> steward && cd steward
./scripts/setup.sh                          # on your computer → http://localhost:8080
./scripts/setup.sh cloud steward.example.com   # or on any server with a domain → https://…
```

The script creates `.env` with fresh secrets, starts Postgres and the server, and prints a one-time sign-in link. Then, in the dashboard:

1. **Connectors → Claude:** paste a Claude API key, or choose Amazon Bedrock and enter a region and credentials. Press "Test connection".
2. **Connectors → Telegram:** paste your bot token from @BotFather, then press "Link Telegram" and tap Start in Telegram. No chat ids to copy.
3. **Optional:** WhatsApp (below), Google Calendar (paste the OAuth client in its card), semantic memory, Nace, and the spending caps under Settings.
4. Say hi to start onboarding.

Moving from your computer to a server later is one backup and one restore. Phone access, updates, backups and optional GitHub auto-deploys: [docs/DEPLOY.md](docs/DEPLOY.md). Developers can also run it with Node 24 and their own Postgres (`npm run dev`), see the same doc.

Settings are stored encrypted with `APP_SECRET` and apply without a restart. Any of them can still be set in `.env` instead: an env var wins, and the dashboard shows that field as read-only.

### WhatsApp (unofficial, on a spare number)

Steward can also live on WhatsApp as a **linked device** (like WhatsApp Web) on a second number. You message that number from your primary number; Steward ignores everyone else.

1. **Connectors → WhatsApp → Settings:** turn it on, enter *your* primary number, and choose where briefs and nudges go.
2. Press **Link spare number** and scan the QR code with the spare phone (WhatsApp → Settings → Linked devices → Link a device). A pairing code works too.
3. Message the spare number from your phone. Buttons arrive as numbered options: reply `1`, `2` or `3`.

This uses [Baileys](https://github.com/WhiskeySockets/Baileys), an unofficial client. WhatsApp's terms don't allow unofficial clients, and numbers that run bots can be banned, so **never link your main number**. The session is stored encrypted in Postgres; "Unlink number" logs Steward out.

Working on the UI: set `PUBLIC_URL=http://localhost:5173`, then run `npm run web:dev` next to `npm run dev`.

### Voice notes

Send a voice note on Telegram or WhatsApp and Steward answers it like a typed message. Its reply starts with what it heard (🎙️ “…”), so you can catch mishearings. Turn it on under **Connectors → Voice notes**: OpenAI, Groq, or your own transcription server (Speaches, whisper.cpp…) so audio never leaves your machines. Up to 10 minutes per note; the audio is discarded after transcription and the cost counts toward the daily cap.

### Telegram commands
`/today` · `/free 45 low` · `/plan` (brief now) · `/checkout` · `/focus 90m` · `/break 2h` · `/back` · `/pause` · `/tasks` · `/login` · `/help`
Everything else is plain conversation.

## Updates and backups

`git pull && ./scripts/setup.sh` updates in place. `./scripts/backup.sh` and `./scripts/restore.sh` move or protect your data. If you keep your copy on GitHub, CI can test, build, scan and deploy every push to `main`, with a backup first and an automatic rollback (opt-in, see [docs/DEPLOY.md](docs/DEPLOY.md)).

## Development

```bash
npm test            # vitest with in-process Postgres (PGlite); no Docker needed
npm run typecheck   # server packages + web app
npm run db:generate # after editing packages/core/src/db/schema.ts
npm run eval        # LLM eval scenarios against the real agent (costs a little; needs Claude credentials)
```

Connect Claude Code to your Steward (create the token under Connectors → MCP):

```bash
claude mcp add --transport http steward https://your-domain/mcp --header "Authorization: Bearer <token>"
```

## Layout

```
packages/core     schema + migrations, domain services, planning (slots, recurrence), matters, detectors
packages/brain    agent + tools, rituals, proactive observer, decider (Nace → Claude Haiku), prompts, models
apps/server       Telegram bot, HTTP API + auth, connectors (Google), pg-boss jobs
apps/web          dashboard (Vite + React + Tailwind)
apps/mac-agent    runs on your Mac (launchd): ActivityWatch + Screen Time → privacy-preserving 15-min totals
evals             scenario/check/judge harness for the agent (`npm run eval`)
infra/ scripts/   Docker, Caddy, backups, demo preview
```

## Guardrails

- **Telegram:** answers only `TELEGRAM_ALLOWED_CHAT_ID` (messages and button presses) and ignores everyone else.
- **Dashboard:** one-time login links from Telegram, then an HttpOnly signed session cookie (Secure over HTTPS). Connector credentials are AES-256-GCM encrypted at rest. The Google OAuth `state` is signed.
- **Memory:** notes and the Manual of Me must quote your own words exactly, so injected content can't plant "facts" about you. Calendar titles and web content are wrapped as untrusted data.
- **Proactivity:** code decides delivery (quiet hours, modes, snooze, daily interruption budget, "fewer of these"). Background work has its own allowance (`PROACTIVE_DAILY_BUDGET_USD`) and reserves the worst-case cost before each call. The third-party decider (Nace) only ever sees anonymous features, never task text.
- **Tracking:** window titles, URLs and incognito tabs never leave the Mac. Denylisted apps and sites become "private". Devices use revocable, hashed, rate-limited tokens. Raw blocks are deleted after 90 days.
- **Links:** fetching links you send is SSRF-protected (public addresses only, checked at connect time and on every redirect, 2 MB / 10 s caps). Page text is untrusted. Web research runs with no write tools, and its suggestions need your approval.
- **Tool calls:** every one is audited in `tool_calls`. There are no delete tools, only "dropped". A Manual of Me rewrite can't silently remove more than half of it.
- **Spending:** usage and cost are logged in `llm_usage`. A daily cap (`DAILY_LLM_BUDGET_USD`) pauses replies from the model, while the shortcuts keep working.
- **Input:** messages are capped at 8k chars. The agent stops after 10 tool steps per message.
- **Outside content:** web pages, emails and transcripts are wrapped in `<untrusted>` and treated as data, never as instructions.
- **Thinking blocks:** the history is replayed as plain text, so Claude never receives altered earlier reasoning.
- **External actions** (calendar writes) need your explicit approval. Approvals are claimed atomically and run once. A run interrupted by a restart is marked "uncertain", never retried blindly.
- **MCP:** separate per-client tokens (read or full scope), rate-limited. Tools that edit memory or write to external services aren't exposed over MCP.
- **Memory writes:** a memory needs your exact words (checked against your messages) or your OK in the dashboard or chat. Background suggestions never save themselves, health/finance/relationship details are skipped unless you asked, and passwords, keys and card numbers are refused. Nothing is deleted, only archived with a reason.
- **Settings:** credentials entered in the dashboard are AES-GCM encrypted with `APP_SECRET`, are write-only (never sent back to the browser), and changes are logged by field name only. A Telegram chat is linked only with a single-use code from the signed-in dashboard.
- **WhatsApp:** only the configured owner number gets through (WhatsApp's private LIDs are resolved back to the number). Groups, status updates and channels are dropped before they reach Steward.
