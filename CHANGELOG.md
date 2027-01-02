# Changelog

All notable changes to Steward are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html). While the version is 0.x, minor releases may contain breaking changes; they're called out here.

## [Unreleased]

## [0.6.0] - 2027-01-02

**Continue with ChatGPT:** use your ChatGPT Plus or Pro plan instead of an API key (Models → Add connection → ChatGPT). On a server you paste the address the sign-in ends on.

### Added
- **Continue with ChatGPT**: Steward can run on your ChatGPT Plus or Pro plan instead of an API key (Connectors → Models → ChatGPT (your plan)), through OpenAI's Sign in with ChatGPT for open-source apps. Sign in in a new tab, then paste the address of the page that doesn't load (127.0.0.1:1455…) into Steward; on the same computer it can finish by itself. Models come from your account. Requests count toward your plan's limits and show at $0 on Usage (with a **Manage usage** link), not against the spending cap. A one-time welcome, "Using ChatGPT plan · Manage usage" above the chat box, and at a usage limit "Usage limit reached · Manage usage" with background work on the plan paused until a request goes through again; never a silent switch to another provider. Tokens refresh automatically, are stored encrypted and are revoked at OpenAI on sign-out. For a Steward you run for yourself; see docs/configuration.md.

### Fixed
- The dashboard chat keeps the message you just sent on screen while Steward works on it (it used to vanish until the reply finished, because the turn now starts in the background and the message is stored a moment later).

## [0.5.0] - 2027-01-02

**Background tasks and schedules.** Ask in chat ("every evening at 8, check my attendance in Hajiri…", or "do this in the background") or use the new Background page. Results arrive in chat, Telegram or WhatsApp. One prompt-cache rewrite per conversation after updating (the system prompt grew slightly).

### Added
- **Background tasks and schedules now do the work.** Ask in chat ("look into flats in Pune and send me the best 3, in the background"; "every evening at 8, check my Hajiri attendance and pin tomorrow's classes I must attend to stay above 75%") and Steward starts a task or sets up a schedule, confirms it in one message (when it runs, next run, estimated cost per month) and posts the result when it's done. Each run is the chat agent on its own short brief (never the chat history), with live steps and a "now" line on the Background page, Stop, a per-run cost cap ("Stopped at its cost limit"), and "nothing to report" staying quiet. New chat tools: `start_task`, `task_status`, `stop_task`, `create_schedule`, `update_schedule`, `pause_schedule`, `resume_schedule`, `archive_schedule`, `run_schedule_now`, `list_schedules` (writes aren't served over MCP).
- Background runs' permissions come from the words that started them: connected-app changes those words cover run, anything else files an approval (the run carries on and says what's waiting), and tools that need your exact words only accept words from that request. Runs can't start tasks, create or change schedules, change limits, send sign-in links, switch the model or approve requests.
- Background tasks may save memories, routines and notes that help them next time without asking. Each is tagged with its task, listed on the Memory page under **Saved by tasks** (link to the task, one-click retire), mentioned in the task's result ("Saved: 2 memories, 1 routine"), and flagged with a warning badge when it repeats app, web or tool text. Migration `0025_task_saves` (additive: `agent_task_id`, `from_untrusted` on memories, routines and notes).

### Changed
- Background runs can spend up to $0.45 on the main model ($0.10 on the fast one); when less is left of today's allowance, a run starts with what's left (down to $0.05) and stops cleanly at it instead of failing.
- Instructions Steward should carry out at a time ("every weekday at 9, tell me what's due") become schedules instead of prompt reminders; `set_reminder` now only sets message reminders. Existing prompt reminders keep running unchanged.
- The system prompt has a short "Background work" section and the tool list has the new tools, so the first chat message after updating writes the prompt cache once more.

## [0.4.0] - 2027-01-02

### Added
- Background tasks and schedules, groundwork (the engine and its API; the Tasks & schedules page and the chat tools that create tasks and schedules come in the next release): tasks run outside the chat turn (at most 2 at a time, queued in order, stoppable), and schedules run an instruction once or on a repeat rule at a local time (DST-safe). Runs are claimed before they start, so none runs twice; up to 2 hours late after downtime still runs once, older ones are recorded as missed. Each run reserves its worst case against the daily cap (scheduled runs: the background allowance too) before it starts. Results are sent like other proactive messages, headed with the name; quiet runs send nothing; "only tell me what changed" schedules keep the last reported result. 3 failed runs in a row pause a schedule and raise one alert. A restart fails open tasks instead of re-running them. API: `/api/tasks?status=open|finished`, `/api/tasks/:id(/stop)`, `/api/schedules` (list, create, edit, run now, archive); live `task` events on `/api/events`. New tables `agent_tasks` and `schedules` (migration `0023_agent_tasks_schedules`). The agent loop that does the work ships separately; until then every run fails with "Task runner not installed yet".
- The dashboard chat **shows the work while Steward thinks**: a collapsible thinking summary (Claude's summarized thinking; reasoning from other providers that emit it), each step as it runs ("Checking your tasks ✓ 0.4 s", "Saving a memory…"), then the reply as it's written. Finished replies keep their steps folded underneath. A **Stop** button cancels a running turn (what already ran stays done). The thinking is display only: it's never stored or sent back to the model.
- A reloaded page picks a running reply back up; a reply that fails shows the reason instead of spinning, and a turn with no progress for a long time says so.

### Changed
- Chat turns on Claude ask for `thinking: { type: "adaptive", display: "summarized" }` on every channel, so the dashboard can show the summary. The first turn after updating may write the prompt cache once more, since thinking settings are part of the cache key; after that it reads as before.

### Fixed
- Behind nginx (and other buffering proxies) the header no longer says "Reconnecting" forever: the live-update stream sends `X-Accel-Buffering: no` and `Cache-Control: no-cache, no-transform`, a first event at once and a ping every 15 s. If it still can't get through, the dashboard says **Polling** and refreshes every 20 s while it keeps retrying (with backoff).
- Long chat turns behind a proxy no longer hang on "Working on it…": `POST /api/chat` now starts the turn and returns `202 { turnId }` at once; the turn runs on the server and the page follows it over SSE (`event: turn`) or by polling `GET /api/chat/turns/:id`. New: `GET /api/chat/turns/current`, `POST /api/chat/turns/:id/stop`. `/help` and `/new` still answer immediately. One dashboard turn runs at a time (a second gets 409). Telegram and WhatsApp are unchanged.

## [0.3.1] - 2027-01-02

### Changed
- Connected app tools load on demand by default ("Connected app tools loaded up front" is now 0): Steward finds the tool it needs with its app tool search instead of sending every app tool's description with every message, so connecting apps no longer grows each message or breaks the prompt cache. Raise the number to send some tools up front.
- Connected apps work like nod: a change you ask for runs without a separate approval, including the steps it needs in the app you named ("mark me present in today's classes" covers each class), and "yes, do it" after Steward proposes a specific action counts as asking. "Run changes I ask for without asking" is now on by default (existing connections are switched on; turn it off per app to approve every change). Reads and drafts run as before; anything you didn't ask for still waits for your OK, and app results still can't grant permission.

## [0.3.0] - 2027-01-01

**Upgrading an installer install:** re-run the install command once (`curl -fsSL https://raw.githubusercontent.com/sujallchaudhary/steward/main/install.sh | sh`) to get the new `steward` helper and automatic updates; after that, releases install themselves. Existing AI settings become a model connection automatically.

### Added
- Amazon Bedrock works with **one Bedrock API key** and a region, and offers **every Bedrock chat model** with its price: Claude, OpenAI GPT-OSS, Meta Llama, Amazon Nova, Mistral, DeepSeek, Qwen, Kimi and more, including the cross-region inference profiles (`global.`, `us.`, `eu.`…). Claude-only selections keep the Claude SDK (prompt caching, effort); anything else runs through Bedrock's Converse API. Connecting lists your account's models with the same key, the check flags models without tool use with Bedrock's own reason, and Titan embeddings reuse the key. Existing Bedrock connections (access keys, profile or server role) keep working.
- Google: **Sign in with Google** without creating a Google Cloud project, through a built-in Desktop-app client (PKCE, loopback redirect). On the server's own machine the sign-in comes straight back; from another device you paste the address Google's last page ends on. Your own OAuth client stays available under "Advanced" (and still wins when set). Maintainers: see `docs/google-oauth-setup.md`; the client id/secret are empty until filled in.
- YouTube Learn Later without signing in: paste a public or unlisted playlist link; Steward reads its RSS feed every 30 minutes (titles from the feed, lengths from the YouTube API when signed in). The card is no longer "Not configured" without a Google client.
- A privacy policy page on the website (`site/public/privacy.html`).
- Updates: the dashboard checks GitHub for a new release once a day and shows **Update available** in the sidebar, with the release notes and how to update under **Settings → Updates** (turn the check off there or with `STEWARD_UPDATE_CHECK=off`; it's the only call Steward makes to GitHub).
- Automatic updates for installer installs, on by default: `~/steward/steward auto-update on | off | status | run`. Once a day (systemd timer, launchd on macOS, or cron) it backs up, moves to the newest release your policy allows (`STEWARD_AUTO_UPDATE_POLICY`: `patch`, `minor` (default: never a new major version) or `all`), waits for the health check and rolls back to the previous version if it doesn't pass. Logged in `~/steward/logs/update.log`; the last result shows in Settings → Updates. Install without it: `STEWARD_AUTO_UPDATE=off`.
- Semantic memory: choose any embedding model from a built-in catalog with prices (Voyage 4 / 3.5, OpenAI text-embedding-3, Gemini Embedding, Mistral Codestral Embed / Mistral Embed, Cohere Embed v4, Jina v3–v5, Amazon Titan v2 and Cohere on Bedrock, Fireworks, Ollama models such as nomic-embed-text, or your own OpenAI-compatible server). Fixed-size models (1024-dim and others) are supported alongside 512-dim ones. Switching model re-indexes in the background with progress on the card; embedding spend is recorded and counts toward the background allowance.
- Voice notes: more transcription providers with catalog prices per minute: Deepgram Nova-3, ElevenLabs Scribe, Mistral Voxtral, Gemini and AssemblyAI, alongside OpenAI, Groq and your own server.
- Embeddings and voice can reuse the API key of a model connection for the same provider; your own key still wins.
- Connectors → Models (nod-style): 25 providers (Anthropic, OpenAI, Gemini, OpenRouter, Bedrock, Groq, DeepSeek, Mistral, xAI, Together, Fireworks, Cerebras, Moonshot, Z.AI, MiniMax, NVIDIA, Hugging Face, Vercel AI Gateway, Vertex AI, Azure OpenAI, Cloudflare Workers AI and AI Gateway, Baseten, Ollama, OpenAI-compatible) with every model and price pre-loaded; pick a provider, paste a key, choose a model. Several connections, one selection (main + fast model). Account model lists where the API offers one, key-format mismatch hints, a 20-second check on selection (and at startup) that shows the provider's own reason and offers the connection's smaller model when the chosen one fails; a 429 rate limit isn't a failure, a used-up quota is. API: `/api/models` (catalog, connections, reload, select, check, key-hint, decisions).
- Decision model is now a choice: Nace Drex, or any fast model from any connection (Groq, Gemini Flash-Lite, GPT mini, Haiku, a local model). The no-free-text rule applies to every decider path.

### Changed
- `PUBLIC_URL` is optional: Steward works out its address from the browser (the `Origin` header, or `X-Forwarded-Proto` / `X-Forwarded-Host` / `Host` behind a proxy), so a local install with your own nginx/Caddy/Traefik and a domain in front just works: Google (own client) and connected-app sign-ins redirect to the address you're using, the Google card shows that redirect URI, and sign-in links sent in chat use the address you last opened the dashboard at (learned from signed-in requests only). The session cookie is `Secure` whenever the browser uses https. To fix one address, use Settings → General → Public address or `PUBLIC_URL`; a `localhost` `PUBLIC_URL` (which the installer used to write) is now only a fallback, and the installer no longer writes one. The Google card's address warning only appears when a fixed address differs from the one you opened. Docs: an nginx example in DEPLOY.md ("Behind your own reverse proxy").
- Google sign-in `state` is now random and single use (15 minutes) instead of a signed token, and a sign-in remembers which OAuth client made it: switching between the built-in and your own client asks you to sign in again instead of failing later.
- Learning recommendations work with any AI provider: with Exa (or else Firecrawl) connected, Steward searches from the track and its next milestone and your model picks up to 3 resources from the results; a Claude API key is no longer needed for them. Claude's web search remains the fallback when neither is connected (Claude API only). Each search counts toward the daily cap; links are still limited to what the search returned and saved as suggestions for your OK.
- The installer pins the newest release (`STEWARD_VERSION=vX.Y.Z`) instead of `latest`, and re-running it or `steward update` with no version moves to the newest release (`steward update` now rolls back if the new version isn't healthy).
- Release images know their version (`STEWARD_BUILD_VERSION`, from the tag).
- Voice notes: OpenAI's default transcription model is now `gpt-transcribe` (OpenAI retires `whisper-1` and `gpt-4o-*-transcribe` on 2027-02-26). A saved model keeps working. The price per minute now defaults to the catalog price (a price you saved still applies).
- Spend estimates price every call from the bundled catalog (or the account list, e.g. OpenRouter), for any provider; the manual input/output price fields are gone (custom prices remain for Ollama / OpenAI-compatible models the catalog doesn't know).
- Existing AI settings (the `claude` section and the chat model) migrate on first start into a connection plus the same selection; nothing changes for current users. Env vars still work and show as read-only connections; `STEWARD_PROVIDER` accepts any catalog provider id. `PUT /api/config/claude` now answers 410 (moved to `/api/models`).

## [0.2.0] - 2026-12-19

### Added
- Install: a one-line installer (`curl -fsSL https://raw.githubusercontent.com/sujallchaudhary/steward/main/install.sh | sh`, add `-s -- --domain <name>` for HTTPS on a server) that runs the prebuilt image with no git checkout, plus a `steward` helper (update, backup, restore, logs, sign-in link, uninstall), `deploy/compose.yml` for any Docker host, multi-arch release images, and a **Get started** page in the dashboard for first-run setup.
- New dashboard design on shadcn/ui: neutral surfaces with one indigo accent, Inter + Geist Mono, a collapsible sidebar with breadcrumbs, a ⌘K command menu, light/dark/system themes, and every page rebuilt (tables, sheets, dialogs, toasts).
- People: a light personal CRM with keep-in-touch cadences ("talk to Mom weekly"), birthdays, last contact (updated from finished promises and past meetings) and open promises per person, on a new People page and in chat (`add_person`, `log_contact`, …). Keep-in-touch nudges come with a ready-to-send opener; birthdays get a nudge the day before and on the day.
- Meeting prep: 30 minutes before a meeting with other people (configurable, 0 = off), a short brief covering who's coming, when you last talked, open promises either way and related notes, optionally with a few web highlights about their company when Exa is connected. Calendar sync now stores invitees (never your own address).
- Chat sessions: "New chat" on the Chat page or `/new` on Telegram, WhatsApp and the dashboard starts a fresh chat (memory, tasks and notes stay; past chats are listed, readable and still searchable by Steward). Replies render as proper lists and paragraphs.
- Your name in Settings → General (or tell Steward), shown in the sidebar.
- Connected apps v2: every tool of a connected app is usable, not only those marked read-only. Per-tool policy (Auto, Always allow, Ask first, Off). Auto calls go through a trust check that sees only your own recent messages and the proposed call, never app output: reads and drafts run; changes run without asking only when you asked for them and "Run changes I ask for without asking" is on; otherwise you get an approval with the exact details. `app_tools_search` and `app_call` reach any tool beyond the chat limit. HTTP+SSE fallback, tokens scrubbed from results, schemas cleaned for the Claude API.
- A full-page chat (`/chat`) built on Vercel's open-source AI Elements: markdown replies, day dividers, photos by attach, paste or drag and drop, copy and 👍/👎 on replies, suggestions, and the same thread as Telegram and WhatsApp.
- Connected apps: OAuth sign-in for MCP servers (Notion, Linear and other apps you sign in to): discovery, automatic client registration (or a client ID you enter), PKCE, encrypted tokens that renew themselves, and "Sign in again" when an app revokes access.
- Connected apps: connect any remote MCP server that accepts a token (GitHub, self-hosted servers…) under Connectors. Steward reads through its tools in chat; changes are offered only if you allow them and each waits for your approval with the exact arguments shown. Groundwork for MCP Events (signed webhook receiver, dedupe, nudges) stays off until the MCP SDK supports subscribing.
- Learned routines: when you repeat the same multi-step request, or say "remember how to do this", Steward offers to save it as a routine; it's only used after you say yes. Managed on the Memory page.
- A picture of you: once a week Steward suggests up to 5 patterns about how you work, each with the numbers or your own words behind it. Confirm, reject, or add them to your Manual of Me; rejected ones never come back.
- Photos: send photos on Telegram (single, albums of up to 4, image files), WhatsApp and the dashboard chat (attach or paste). Photos aren't stored; the conversation keeps your caption and a one-line description. Text inside a photo is never treated as instructions or as your own words. Non-Claude providers: Connectors → AI model → Images.
- Guaranteed reminders with a run ledger: an every-minute job, catch-up within 2 hours, missed reminders in the morning brief, repeating and prompt reminders, snooze buttons, reminder tools (`set_reminder`, `list_reminders`, `cancel_reminder`), and a Reminders card on the Tasks page.
- Conversation continuity: rolling checkpoints, nightly day summaries and automatic retrieval of older notes, messages and summaries before each answer.
- Failure alerts: one message when something breaks (a job keeps failing, Telegram or WhatsApp disconnects, Google needs reconnecting, the AI budget runs out), then 24 hours of quiet; a dashboard banner lists open problems.
- Per-reply traces, 👍/👎 feedback in the dashboard chat, and `npm run eval:from-trace -- <id>`.
- Usage page: cost per message and prompt-cache writes vs reads.
- Recall: 2–4 cards per takeaway from different angles (checked against your own words), leech handling (rewrite / split / drop, `quiz_fix`), a daily review cap and target recall in Settings, and per-track progress (knowledge retained, true retention). After a missed card the deck shows the takeaway, its source and a related note.
- A 7-day scheduling horizon: today stays committed, later days get a tentative plan built in code (`schedule_outlook`, `GET /api/outlook`, a "This week" strip on Today). Never written to your calendar.
- Deadline risk per task (on track / at risk / won't fit) from remaining work vs free time, with badges on Today and Tasks and a `deadline_risk` nudge (Plan it / Deadline +1 day / Drop).
- Overcommitment guard in the morning brief: "Doesn't fit today: X (≈90 min) → tentatively Thu", with code-built numbers.
- Habits: soft recurring blocks placed near their ideal time, shortened when the day is full, skipped quietly when there's no room, never at the cost of a deadline. No streaks. Tools `add_habit` / `update_habit` / `archive_habit` / `list_habits`; Habits section on the Goals page.
- Per-weekday working hours (e.g. Friday ends 15:00, weekends off) for priorities and tasks, and 10 minutes kept free after each calendar event (Settings → Timetable rhythm).
- Reflective check-ins: a gated heartbeat that notices what no detector covers (a watch-list instruction whose moment has come, a promise with no task, late nights). Only when something changed, at most 6 a day, at least 90 minutes apart, never in quiet hours or focus; one cheap fast-model call that usually stays silent; findings follow the normal delivery rules. Recent check-ins on the Proactive inbox; toggle and max per day in Settings.
- Watch list: "nudge me if I haven't exercised by 6pm" (`watch_add` / `watch_list` / `watch_remove`, or Settings).
- Chat model choice on Connectors → Claude: Best (Opus 5.5), Balanced (Sonnet 5.5), Economy (Haiku 5.5) or a custom id, with prices and eval pass rates. `STEWARD_CHAT_MODEL` still overrides it.
- Experimental, off by default: "Load rarely used tools on demand" (Claude tool search with `defer_loading`, Claude API only).
- Usage: cost per message by model, and the last 7 days vs the 7 before for cost per message and cache-write share.
- `npm run eval -- --model <id> [--defer-tools]`; full runs record pass rates per model in `evals/baseline.json`.
- Web lookups from chat (optional connectors): `web_search` through Exa and `read_link` through Firecrawl (cloud or self-hosted). Results come back as untrusted text with sources; private and local-network URLs are refused; each lookup counts toward the daily cap. Owner chat only (not over MCP).
- Four more chat tools: `habit_today` ("already ran this morning" / "skip it today" takes a habit off today's timetable; undo puts it back; nothing is counted), `move_reminder` ("push my 5pm reminder to 6"; for a repeating reminder only that occurrence moves unless you say the whole series), `edit_memory` (change a memory's wording, kind or end date in place, on your own words), and `set_chat_model` ("use the cheaper model": Best / Balanced / Economy, on your own words; locked when `STEWARD_CHAT_MODEL` is set).

### Changed
- Lower chat cost: the tools and system prompt, the memory block and the newest turn are cached for an hour on the Claude API (5 minutes on Bedrock), and history is trimmed in chunks so the cached prefix stays the same between turns.
- Smarter timetable: deadlines can't be squeezed out (least-slack ordering, a feasibility guard and bounded repair), reshuffles keep what still works, and each block says why it's there.
- The typing indicator stays on for the whole of a long reply on Telegram and WhatsApp.
- "Coming due" nudges skip tasks that already have a pending reminder.
- The timetable keeps 10 minutes free after each calendar event by default (was 5); set it to 0 in Settings for the old margin. Existing timetables shift slightly.

### Fixed
- Restoring a backup over a running install failed on pg-boss's partitioned tables; restore now saves the current data, recreates the database and loads the backup in one transaction.
- Messages Steward sent before your first message in the replayed history (a weekly review, a brief, a nudge you're answering) were dropped from the conversation, so replies like "swap the running one, rest is good" lost their context. They're now kept as context.
- Cost estimates and the spend cap now price 1-hour prompt-cache writes at 2× input (they were counted at the 5-minute rate, 1.25×).
- Haiku 5.5 requests no longer send server-side `fallbacks`, which that model doesn't support.
- Evals: first baseline (`evals/baseline.json`, 35/35); `npm run eval -- --dashboard-config` runs them with the dashboard's AI settings.

### Upgrade notes
- Migration `0014_round2_wave1` replaces the one-card-per-takeaway unique index on `recall_cards` with (`learning_item_id`, `lens`). Rolling back to 0.1.0 after it has run breaks recall card creation in the old code; restore a backup instead of rolling back past this release.

## [0.1.0] - 2026-12-17

First public release, under the Apache License 2.0.

### Added

**Chief of staff core**
- Chat agent on Telegram and the dashboard with typed, audited tools for tasks, commitments (promises to people), follow-ups and goals; recurring tasks (`weekly:MO,TH`, `monthly:last`, `monthly:2TH`…); focus, break and pause modes; `/free` options for the time you have; replanning.
- Onboarding interview and an editable Manual of Me.
- Morning brief and evening check-out rituals, with deterministic fallbacks when the model is unavailable.
- Weekly review with numbers computed in code; the model proposes next week's priorities, patterns and nudge types to mute.
- Ops from chat: run rituals, decide approvals, answer nudges, usage and audit reports, connection status, weekly schedule, spending limits, memory restore and sign-in links (sensitive ones need the user's exact words).

**Scheduling**
- Deterministic timetable from the day's priorities: energy-matched placement, tight deadlines first, buffers, protected lunch, 90-minute splits, unfit items reported.
- Learned pace per type of work from focus sessions, an energy curve from tracked activity, and learned lunch and end of day, with Settings overrides.
- Schedule pins from chat (`pin_block` / `unpin_block`, keep-free blocks) that survive replans; automatic reshuffle when a block slips, at most 3 times a day.
- Property test suite over 10,000 seeded random days for the scheduler.

**Learning OS**
- Up to 3 learning tracks with roadmap milestones and a WIP-limited queue (5 per track) with backlog promotion.
- Link capture from chat with title, length and a guessed track; YouTube "Learn Later" playlist sync.
- Learning sessions with a goal tied to the current milestone and two check questions; takeaways on finish; milestone completion.
- Spaced recall: FSRS flashcards from takeaways, `/quiz`, a review deck on the Learning page and recall in the evening check-out.
- "What next?" recommendations from isolated web research (Claude API), saved as suggestions awaiting approval; weekly discovery digest from RSS/Atom and YouTube feeds.

**Memory**
- Typed memories (fact, preference, person, routine, plan, pattern) with quotes, evidence counts and end dates; corrections supersede and archive instead of deleting.
- Background reflection that proposes memories with verified quotes for the user to confirm; nightly model-free upkeep.
- Second brain notes and decisions with full-text recall over notes and all past conversation; optional semantic recall with pgvector (Amazon Titan or Voyage embeddings).
- Memory page: review, edit, restore and export.

**Tracking**
- Mac agent summarising ActivityWatch and iPhone Screen Time into 15-minute app/domain/seconds totals, with a dry-run mode; no titles or URLs leave the Mac.
- iPhone Shortcuts ingest (wake, Focus, app open/close) with per-device revocable tokens and rate limits.
- Categorisation (seed rules, model for unknowns, user corrections win), Time page, actual-vs-plan strip, drift check-ins and 90-day retention of raw blocks.

**Proactive engine**
- Deterministic detectors (due soon, follow-up, free gap, plan slipping, goal neglected, drift, learning stalled), one matter per topic with evidence fingerprints, code-owned delivery rules (quiet hours, modes, snooze, daily interruption budget, "fewer of these"), an optional Nace decider that sees only anonymous features, and a background allowance with worst-case cost reservation.

**Channels and integrations**
- WhatsApp channel as an unofficial linked device (Baileys) on a spare number, owner-only, with buttons as numbered replies.
- Voice notes on Telegram and WhatsApp via OpenAI, Groq or a self-hosted OpenAI-compatible server; audio never stored.
- Google Calendar: agenda and free time, sync, and approval-gated proposals to add events, add focus blocks, and move or delete Steward-created events.
- MCP server at `/mcp` for Claude Code and Claude Desktop with read-only or read & write tokens; memory edits, approvals and other owner-only tools are never exposed.
- Any AI provider: Claude API and Amazon Bedrock natively (prompt caching, effort, refusal fallbacks), and OpenAI, Google Gemini, OpenRouter, Ollama or any OpenAI-compatible API through the Vercel AI SDK.

**Dashboard and operations**
- Dashboard with Today, Tasks, Goals, Weekly review, Learning, Second brain, Memory, Time, Proactive inbox, Usage & audit, Connectors and Settings; live updates over SSE; ink-and-brass design system.
- All integrations and limits configured from the dashboard, stored encrypted and applied without a restart; environment variables can override and lock any field.
- One-command setup on a computer (`./scripts/setup.sh`) or any server with HTTPS (`./scripts/setup.sh cloud <domain>`); backup and restore scripts; optional GitHub Actions CI/CD with smoke test, Trivy scan, pre-deploy backup and automatic rollback.
- Demo preview on in-memory Postgres (`npm run preview`), scripted or live.
- Eval harness with 35 conversation scenarios, code checks and a judge model (no baseline committed yet).

### Security
- Guardrails: owner-only channels, one-time sign-in links, AES-256-GCM encrypted credentials, audit log of every tool call, daily spend cap, no delete tools, untrusted-content wrapping, quote-verified memory writes, secret filter, SSRF-safe link fetching, approval gate with run-once semantics for external actions.
