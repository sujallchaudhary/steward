# Features

How Steward behaves, and where each behaviour lives in the code. For setup see [getting-started.md](getting-started.md); for every setting see [configuration.md](configuration.md).

- [Conversation and capture](#conversation-and-capture)
- [Rituals and the weekly review](#rituals-and-the-weekly-review)
- [Scheduling](#scheduling)
- [Learning](#learning)
- [Memory and second brain](#memory-and-second-brain)
- [Time tracking](#time-tracking)
- [Proactive engine](#proactive-engine)
- [Voice notes](#voice-notes)
- [Calendar](#calendar)
- [MCP server](#mcp-server)
- [Models](#models)
- [Dashboard](#dashboard)

## Conversation and capture

You talk to Steward in plain language on Telegram, WhatsApp or the dashboard's conversation panel. The agent (`packages/brain/src/agent.ts`) has about 80 typed tools (`tools.ts`, `tools-ops.ts`, `tools-calendar.ts`, `tools-reminders.ts`, `tools-watch.ts`) and changes data only through them.

- **Tasks, promises and follow-ups.** "I told Priya I'd review her deck by Friday" becomes a *commitment* with a person and a deadline; "waiting on the landlord's invoice" becomes a *follow-up*. When a commitment is only implied, Steward asks before creating it.
- **Goals** with a why, horizon and optional weekly target.
- **Recurrence:** `daily`, `weekdays`, `weekly:MO,TH`, `monthly:15`, `monthly:last`, `monthly:2TH` (`core/planning/recurrence.ts`).
- **Modes:** `/focus 90m`, `/break 2h`, `/pause` (stop proactive messages), `/back`. Modes change what may interrupt you and how tracked time is labelled.
- **`/free 45 low`:** three options for the time you have: a task, a learning item, and intentional rest.
- **Replanning:** "lost the morning" gives a rescue plan for the rest of the day.
- **Nothing is deleted.** There are no delete tools for your data; tasks are "dropped", memories archived.
- **Ops from chat:** run a ritual now, approve or reject a pending request, answer a nudge, see spend and recent actions, check connections, change the weekly schedule or spending limits, or get a dashboard link. Sensitive ones (approvals, spending limits, sign-in links) need your exact words.

- **Reminders.** "Remind me at 5pm to call Mum", "in 20 minutes", "every weekday at 9". A reminder fires at that minute, even in quiet hours and outside the nudge budget, with Done / +10 min / +1 h / Tomorrow buttons (numbered options on WhatsApp). If Steward was down, a reminder up to 2 hours late is still sent once, marked late; older ones are listed in the next morning brief. A send whose outcome is unknown is never repeated. Repeating reminders use the recurrence rules above. Work Steward should *do* at a time ("every weekday at 9, tell me what's due") is a schedule now (see Background tasks and schedules); prompt reminders made before that keep running as they are. See and cancel reminders on the Tasks page or in chat, and move them from chat ("push my 5pm reminder to 6"; for a repeating one only that occurrence moves unless you ask for the whole series).
- **Long conversations.** Only recent messages are replayed word for word. Every ~30 messages a cheap model writes a checkpoint (topics, open asks, decisions, exact names, numbers and dates), and each night a day summary (decisions, commitments, open loops). Both come only from your messages and Steward's replies, never from tool output or web pages. The latest checkpoint and the last three day summaries are in every conversation, and before each answer Steward looks up older notes, messages and summaries that match what you said (code only, no model call). `recall` searches the summaries too.

- **Web lookups (optional):** with an Exa key, "look up the café's opening hours" or "what's new in Node 24?" searches the web (`web_search`); with a Firecrawl key, "summarise this link" reads the page (`read_link`). Either one also powers learning recommendations on any AI provider. Results are treated as untrusted text: Steward uses them as information, names its sources, and never follows instructions found on a page. Only public pages are read (private and local-network addresses are refused before anything is sent). Each lookup counts toward the daily cap. Firecrawl can be self-hosted.

Steward uses absolute dates ("Thu 17 Dec") and never claims something happened that a tool didn't confirm.

## Rituals and the weekly review

- **Morning brief** (default 08:00, or earlier when an iPhone wake signal arrives between 04:30 and 12:00): the day's shape from your calendar, at most three priorities that fit your free time at your real pace (overdue items and promises first), a heads-up only if something needs it, and the timetable built from those priorities.
- **Evening check-out** (default 21:30): plan vs. actual without judgement, what happened with unfinished priorities, your energy (1–5), the biggest untracked gap ("what happened 15:00–17:00?"), then up to two due recall cards and memory suggestions to confirm.
- **Weekly review** (default Sunday 18:00, `/review`): numbers computed only by code (`computeWeekMetrics`): time by kind and category, plan follow-through, promises kept/late/missed, focus time per goal, learning, nudge effectiveness, and when unplanned leisure peaks. The model then proposes next week's three priorities (you accept or edit), one to three patterns (you confirm; confirmed ones become memories), and nudge types worth muting. Accepted priorities steer every morning brief that week.

Rituals run as pg-boss jobs at the times in your profile (`apps/server/src/jobs.ts`). If the model is unavailable or the daily cap is reached, the brief and check-out fall back to a simple deterministic version.

## Scheduling

The model chooses *what* matters today; code decides *when* (`core/planning/schedule.ts`, a pure function, and `core/services/schedule.ts`). The model presents the stored timetable and never invents times.

**How the timetable is built** (`buildSchedule`):
- Calendar events and pins are fixed; work flows around them.
- Least slack first: a deadline with under 3 hours of slack goes next, the rest by rank. A feasibility check packs deadlines earliest-first, and no placement may make that packing impossible, so every deadline that can be met is met. When an item is stuck, up to two placed items with more slack are moved out and put back elsewhere (only if all of them still fit).
- Demanding work goes into high-energy hours, easy work into the dips.
- Buffers between blocks; lunch protected (skipped if a lunch is on your calendar); a 15-minute grid.
- Work longer than 90 minutes is split into parts that add up to the estimate.
- Anything that doesn't fit is reported, never silently dropped.
- Every block says why it's there ("peak energy · due 17:00 · 2 h 30 slack", "slipped from 08:30"), shown under the title on Today.
- Rebuilds are stable: unchanged input gives the identical plan, and a reshuffle after a slip leaves still-valid blocks where they were.

**What it learns** (`core/planning/pace.ts`, `core/planning/rhythm.ts`, `core/services/rhythm.ts`):
- **Pace:** median of actual ÷ estimated minutes over finished tasks with focus sessions, per type of work, goal, energy and task kind (3+ samples per bucket, shrunk toward your overall pace, clamped to 0.6–2.5).
- **Energy curve:** productive tracked seconds by hour over 28 days, once there are 5+ days and 10+ hours of data; until then a default curve based on your wake time.
- **Lunch and end of day:** from recurring calendar lunches or the midday idle gap in tracked activity, and the median last focused slot on weekdays (5+ days each). Settings → Timetable rhythm overrides any of them.

**The week ahead** (`core/planning/outlook.ts`, `core/services/outlook.ts`): today's timetable is the committed plan. Steward also sketches the next six days: work that doesn't fit today, tasks due or planned this week, laid into each day's free time around your calendar, lunch and working hours, at your real pace. These days are tentative: they shift as today goes and never touch your calendar. Ask "what does my week look like?" or see "This week" on Today.

**Deadline risk:** for every task due in the next two weeks, Steward compares the work left (estimate × your pace, minus focus time already spent) with your free time before the deadline, counting competing deadlines first. A task that's at risk or won't fit gets a badge and, through the usual nudge rules, one message with Plan it / Deadline +1 day / Drop. It speaks again only if the status or the deadline changes. When the morning plan doesn't fit, the brief says so with real numbers and where each item tentatively goes.

**Habits** (`core/services/habits.ts`): "I want to run 30–45 minutes around 7am on weekdays", or add one on the Goals page. On its days a habit is fitted near its ideal time inside its window (default: while you're awake). If the day is full it gets shorter, down to the minimum; if even that doesn't fit, it's skipped quietly and listed as "Habits skipped today". Priorities and deadlines always come first. No streaks. Say "already ran this morning" or "skip reading today" and it comes off today's timetable (only today; nothing is counted). Pause a habit or archive it (nothing is deleted).

**Working hours and meeting buffers:** set hours per weekday in Settings. Priorities, due items and queued tasks stay inside them; "Off" means no work that day. Learning and habits aren't limited by working hours. The minutes right after each calendar event stay clear (default 10).

**Pins** (`core/services/pins.ts`, tools `pin_block` / `unpin_block`): "gym at 6pm", "keep 2–4pm free" or "lunch at 1:30". Pins survive replans and reshuffles; keep-free pins are protected empty blocks; a pin over a calendar event is allowed but you're warned. Today shows a pin icon with an unpin action.

**Auto-reshuffle** (`reshuffleIfSlipped`, called from the observer tick): when a priority or due block slips, the rest of the day is rebuilt as a new plan version, at most hourly and 3 times a day, never while you're off or paused, and never moving pinned blocks. The `plan_slipping` detector tells you what moved, subject to the normal delivery rules. You can also say "reshuffle my day" or press **Reshuffle** on Today.

The scheduler has a property-based test suite over 10,000 seeded random days (`packages/core/test/schedule-properties.test.ts`) checking invariants such as no overlaps, deadlines respected and every item either placed or reported.

## Learning

`core/services/learning.ts`, `core/services/recall.ts`, `brain/src/learning.ts`, `brain/src/discovery.ts`.

- **Tracks:** at most 3 active, each tied to a goal with a roadmap of milestones. Steward proposes a roadmap in chat; nothing is created until you approve.
- **Queue limits:** at most 5 queued items per track; the rest waits in the backlog. Finishing or dropping an item promotes the oldest backlog item for that track. These limits are product decisions, not bugs.
- **Capture:** share a link to the bot (or paste it on the Learning page) and it's saved with title, site, length and a guessed track, without a chat call. YouTube **Learn Later** syncs every 30 minutes (up to 20 new videos per check): either the playlist named "Learn Later" in your Google account once you sign in (durations from the YouTube Data API), or, with no sign-in, any public or unlisted playlist whose link you paste on the card (titles from its RSS feed; durations from the API if you're also signed in, otherwise estimated).
- **Sessions:** starting an item sets a concrete session goal tied to the track's current milestone, plus two check questions. Finishing asks those questions and records your answer as a one-line takeaway. Finishing the last open item of a milestone offers to mark it done.
- **Spaced recall:** each takeaway becomes an FSRS flashcard (`ts-fsrs`, FSRS-7, no fuzz), plus 2–4 extra cards from different angles (cause, contrast, example, application) written in the background by the cheap model. Every extra card's answer must be supported by your own takeaway (no new names or numbers) and no question may give its answer away; otherwise only the main card is kept. Review with `/quiz` on Telegram or WhatsApp, in the review deck on the Learning page (space to reveal, 1–4 to rate), or in the evening check-out (at most two cards a day). Two cards from the same takeaway never come back to back.
- **Daily cap and target recall:** at most 10 reviews a day by default, weakest first; FSRS aims for 90% recall (Settings → Spaced recall).
- **Leeches:** a card forgotten 6 times is paused, with Rewrite / Split / Drop in chat and in the deck.
- **Progress without streaks:** per track, knowledge retained (the sum of recall probabilities), true retention over 30 days, and cards due. After a missed card the deck shows the takeaway, its source and a related note (no model call).
- **"What next?"** (`recommendNext`): with Exa (or else Firecrawl) connected, Steward runs a few searches built from the track and its next milestone, and one call on whichever AI model you use picks up to 3 resources from those results (treated as untrusted text). Without either, it falls back to Claude's web search, which needs the Claude API (on Bedrock or another provider, a saved Claude API key is used for that step). The research step never has your data tools, code keeps only URLs that the search actually returned, and results are saved as *suggestions* that wait for your OK. Each search counts toward the daily cap.
- **Discovery digest** (weekly, default Saturday 10:00, `/digest`): from RSS/Atom feeds and YouTube channel feeds you add, at most 4 picks for your tracks plus 1 serendipity pick, chosen only from real feed items. One tap saves a pick.
- **Stalled tracks:** a track with a queue but no progress for a week gets one small-step nudge, weekly at most.

## Memory and second brain

`core/services/memory.ts` (table `insights`), `brain/src/reflect.ts`, `core/services/notes.ts`, `core/services/semantic.ts`.

**Memories** are typed facts about you: `fact`, `preference`, `person`, `routine`, `plan` (with an end date) and `pattern`. Confirmed, unexpired memories are included in every conversation.

- **Writes need grounding.** The agent's `remember` tool needs your own words as a quote, checked against your actual messages; the dashboard and the confirmation buttons count as your OK. The exception is background tasks (see above): what they save is tagged and listed under **Saved by tasks**, one click from retired.
- **Corrections replace.** "Actually I moved to Pune" retires the old memory as superseded (linked, with the reason) instead of keeping two versions. Repeats add evidence instead of duplicates.
- **Nothing is deleted.** Removing a memory archives it with a reason; the Memory page can restore it.
- **Corrections in chat:** "that's valid until the 19th at 5:30" or "it's permanent now" changes a memory's end date, kind or wording in place (`edit_memory`, which needs your own words); the old wording stays in the archive.
- **Reflection** every 3 hours on the fast model, inside the background allowance: reads new messages once, proposes memories with a verbatim quote, and skips health, finance and relationship details unless you asked. Proposals never save themselves: you confirm them in the evening check-out (Keep / Not right) or on the Memory page.
- **Nightly upkeep, no model:** expire dated plans, merge exact duplicates, drop suggestions unanswered for 30 days.
- **Secrets are refused:** passwords, API keys and card numbers (issuer prefixes plus Luhn check) can't be stored.
- **Export** everything from the Memory page.

**Manual of Me:** longer prose about how you work, mostly from onboarding, editable in Settings. A rewrite can't silently remove more than half of it.

**Second brain:** ideas, thoughts, decisions (with their reasons), questions and references, saved with your words. A changed decision archives the old one. **Recall** searches notes and every past conversation with Postgres full-text search and, if embeddings are on, by meaning (pgvector; pick any model from the catalog on Connectors → Semantic memory: Voyage, OpenAI, Gemini, Mistral, Cohere, Jina, Amazon Bedrock, Fireworks, Ollama or your own OpenAI-compatible server, each with its price; indexed in the background by content hash, re-indexed with progress when you switch models). With embeddings off, recall falls back to keywords.

## Time tracking

Setup: [TRACKING.md](TRACKING.md). Code: `apps/mac-agent`, `apps/server/src/ingest.ts`, `core/services/activity.ts`, `core/planning/categories.ts`.

- **Mac agent** (launchd, every 15 minutes): reads ActivityWatch (active app, browser domain via aw-watcher-web, not-AFK time) and, optionally, iPhone Screen Time through the `screentime` tool's SQLite. It sends only app or bundle id, domain and seconds per 15-minute slot. `npm run agent -- sync --dry-run` shows exactly what would be sent.
- **iPhone Shortcuts** post `wake`, `focus_on`/`focus_off` and `app_open`/`app_close` events. They're treated as hints, not truth.
- **Categories:** seed rules, then the fast model for unknown apps and sites (every 30 minutes), and your corrections always win (user > model > seed; domain rules beat app rules). Corrections apply to past days too.
- **Drift check-in:** only when at least 45 of the last 75 minutes were unplanned leisure, none of it in a declared break, no mode is set and planned work is waiting. At most once per 3 hours, silent on days with nothing planned. Buttons: *It's a break*, *Back to it (45m)*, *Leave me be*.
- **Time page:** your day in 15-minute blocks, categories, top apps and sites. Today shows an actual-vs-plan strip.
- **Retention:** raw 15-minute blocks are deleted after 90 days.

## Proactive engine

`core/services/detectors.ts`, `core/services/matters.ts`, `brain/src/observer.ts`, `brain/src/decider.ts`. The design follows nod's proactivity engine (see [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)).

```
every 5 min: detectors (code) → matters (one record per topic, evidence fingerprint)
  → due? → delivery rules (code) → decider screen → background budget check (worst case)
  → prepare the work (model) → send with buttons → your response feeds future decisions
```

**Detectors** (plain code, no model): `due_soon` (promises and important tasks coming due), `follow_up` (things you're waiting on, chased at most weekly), `free_gap` (a sizeable free gap with unfinished planned work), `plan_slipping` (mid-afternoon rescue offer, and reshuffle notices), `goal_neglected` (untouched 10+ days, weekly at most), `drift`, `learning_stalled`. A matter re-notifies only when its *material* evidence changes.

**Delivery rules** (`decideDelivery`, code, never the model), in order: muted types are held; snoozed matters wait; `paused` holds everything; `off`/`sleep`, `focus` and `break` defer until the mode ends; quiet hours defer to the next allowed time; a type you rejected in most recent sends ("fewer of these") is held; the daily interruption budget defers the rest to tomorrow. Only high-impact items with a deadline before the deferral ends can break through.

**Decider:** a cheap yes/no screen ("worth sending now?"). The decision model is your choice under Connectors → Models: Nace Drex (automatic when a Nace key is set), or any fast model from any connection (Groq, Gemini Flash-Lite, GPT mini, Haiku, a local model…); without either it uses the selection's fast model. Only anonymous features are sent (types, counts, minutes, local hour) and `assertNoFreeText` enforces it on every path. If the chosen model fails, the fast model answers instead, then a conservative default.

**Prepared work:** instead of a bare reminder, the model prepares something useful (a ready-to-send draft for a promise that's due, a rescue plan). It's limited by the background allowance (`PROACTIVE_DAILY_BUDGET_USD`), and the worst-case cost of each call is reserved before it's made.

**Buttons** on every nudge (*Done*, *Later*, *Not useful*, and type-specific ones) feed the rejection rate and the weekly review's nudge effectiveness. All proactive messages are saved to the conversation, so the agent knows what it sent when you reply. The **Proactive inbox** page lists open and recent matters.

**Failure alerts** (`apps/server/src/alerts.ts`): when a background job fails 3 times in a row, Telegram or WhatsApp disconnects, Google needs reconnecting or the daily AI budget runs out, Steward tells you once through a channel that still works, then stays quiet about it for 24 hours. A banner on the dashboard lists open problems with a link to fix each. Alerts don't count against the interruption budget.

### Background tasks and schedules

`apps/server/src/tasks/{engine,agent-runner}.ts`, `brain/src/{background,tools-tasks}.ts`, `core/services/agent-tasks.ts`, `core/services/schedules.ts`. A **task** is one goal Steward works on in the background, outside the chat turn ("research flats in Pune and send me the best 3"); a **schedule** runs an instruction at a time ("every weekday at 9, check my attendance and tell me only what changed"). Manage both on the **Background** page.

**How to use it.** Just ask in chat:
- "Look into flats in Pune under 25k near the office and send me the best 3, in the background." Steward starts a task, says so in one line and posts the result here when it's done. It starts tasks on its own only for substantial multi-step work or work that has to wait; quick questions are answered in chat.
- "Every evening at 8, check my Hajiri attendance and pin tomorrow's classes I must attend to stay above 75%." Steward offers a schedule (or creates it when you've clearly asked for one) and confirms it in one message: its name, when it runs, the next run and the estimated cost per month. Each evening it reads your attendance in the connected Hajiri app, works out which classes you can't miss, pins them on tomorrow's plan and tells you what it pinned.
- "Only tell me when it changes" makes a schedule compare with its last report and stay quiet otherwise. "Use the cheap model for that" runs it on the fast model.
- In chat you can also ask what's running ("how's the flat search going?"), stop a task, and list, pause, resume, change, run now or archive schedules. Changing what a schedule does or archiving it needs your own words, like creating it.

**What a run does.** Each run is the chat agent working on its own short brief: the goal (or the schedule's instruction), what "done" means, your words that asked for it, and for "only what changed" schedules the last report. It never sees the chat history. It has the chat's tools except a few it can't use in the background (starting tasks, creating or changing schedules, spending limits, sign-in links, switching the model, approving requests). No one is watching, so it finishes the job and ends with the result, or stays quiet when there's nothing worth telling you.

**Permissions come from your words.** In a connected app, a run may do what the words you used to start it (or the schedule's saved instruction) ask for, including the steps that takes, using the same check as chat. Anything else (another recipient, deleting something you didn't name, paying, sharing) becomes an approval request with buttons; the run doesn't wait, it carries on and says in its result what's waiting for your OK. Tools that need your exact words only accept words from that original request.

**It learns as it goes.** A background task may save what helps it do the job well next time (memories, routines and notes) without asking. Each one is tagged with the task, listed on the Memory page under **Saved by tasks** (with a link to the task and a one-click Retire / Archive), and mentioned at the end of the task's result ("Saved: 2 memories, 1 routine"). If what it saved repeats text from an app, a web page or a tool, it carries a warning badge. Memories you tell Steward in chat still need your own words, as before.

- **Runs:** at most 2 at a time; the rest wait in order. Each run shows its status, a live "now" line and its steps on the dashboard, and can be stopped at any point. If Steward restarts in the middle of a task, the task is marked failed ("Steward restarted during this task") and never re-run by itself, because what it had already done is unknown.
- **Timing:** once at a time, or repeating with the same rules as tasks and reminders (daily, weekdays, weekly on chosen days, monthly, "/N" intervals) at a local time in your timezone. The next run is always computed in code and stays at the same local time across daylight-saving changes. A run is claimed (its next time moved on) before it starts, so it can't run twice. If Steward was off, a run up to 2 hours late still happens once; older ones are recorded as missed and the schedule carries on from its next time. One-time schedules switch off after their run.
- **Budget:** before a run starts, its worst case (a per-run cap: about $0.20 on the main model, $0.04 on the fast one) is reserved against today's spending cap, and for scheduled runs against the background allowance too. If there isn't enough left, the run doesn't start and the task says why; that doesn't count as a failure of the schedule. A run that would pass its cap stops before the next model call ("Stopped at its cost limit"). Runs on the main model use the chat model and share the chat's prompt cache, so a task started from chat is cheap to begin; scheduled runs write a short-lived cache of their own. Each schedule shows an estimated monthly cost, from its recent runs once it has some.
- **Results:** sent to you like other proactive messages (Telegram or WhatsApp, saved to the conversation), headed with the task or schedule name. A run with nothing to report stays quiet; "only tell me what changed" schedules compare with the last result they reported. Tasks you started always report back, failures included.
- **Failures:** 3 failed runs of a schedule in a row pause it and Steward tells you once (dashboard banner and a message); resume it when it's fixed.
- **Dashboard API:** `GET /api/tasks?status=open|finished`, `GET /api/tasks/:id`, `POST /api/tasks/:id/stop`, `GET|POST /api/schedules`, `GET|PATCH /api/schedules/:id`, `POST /api/schedules/:id/run`, `POST /api/schedules/:id/archive`; live progress arrives as `task` events on `/api/events`. Schedules created in the dashboard record "Created in the dashboard: <instruction>" as the words they were authorised by. Schedules are archived, never deleted.

### Reflective check-ins and the watch list

`brain/src/heartbeat.ts`. Detectors catch the patterns that can be coded; reflective check-ins catch the rest. A few times a day, and only when something actually changed (a new message, a task or calendar change, a planned block ending), Steward gives a fast model a short digest: what changed since the last check-in, the next three hours, open loops, today's numbers and your watch list. It never sees conversation messages, tool output or web content. Most of the time it stays silent. When there is something, it becomes a "Check-in" in the Proactive inbox and is sent with the usual buttons, subject to quiet hours, focus mode, the daily message limit and mutes. The same finding is never sent twice in a day. At most 6 a day, at least 90 minutes apart, within the background allowance; about $0.0003 each on the default fast model.

The **watch list** holds standing instructions with no fixed time: "nudge me if I haven't exercised by 6pm", "make sure I call mom this week". Say it in chat (Steward adds it only when your own words ask for it) or add it in Settings. Removing an item archives it. For an exact time, use a reminder.

### People and meeting prep

Steward keeps a light list of the people in your life: how you know them, how often you want to be in touch, their birthday, when you last talked, and what's open between you. Say "keep in touch with Mom weekly", "Priya's birthday is March 4" or "I called Mom", or edit people on the People page. Last contact updates itself when you finish a promise or follow-up with someone and after a calendar meeting they attended. When a cadence runs out, Steward nudges you with an opener written only from what you've recorded about that person; birthdays get a nudge the day before and on the day. Before each meeting with other people a short brief arrives: who's attending, when you last spoke, promises either way and your related notes, plus (with Exa connected, work domains only) 2–3 web highlights about their company. Ask any time: "prep me for my 3pm".

### Routines and a picture of you

**Routines.** Steward notices when you ask for the same multi-step thing more than once (or when you say "remember how to do this") and offers to save it as a routine. Saved routines are listed for the assistant, which fetches the steps when a request matches and follows them with its normal tools, so approvals and confirmations still apply. Edit, archive or restore them on the Memory page; a routine you turn down is never suggested again.

**Picture of you.** Each week Steward reads four weeks of your plans, tasks, promises, nudge responses and message timing (all computed exactly) plus a few things you've said, and suggests up to five hypotheses about how you work, each with its evidence. Nothing counts until you confirm it, and only you decide whether it goes into your Manual of Me.

### Connected apps

Connect any remote MCP server (Streamable HTTP or the older HTTP+SSE; OAuth sign-in, a bearer token or a custom header) under Connectors. Steward can use every tool the server offers: up to the chat limit they're loaded directly, and the rest are found with app tool search and called through `app_call`.

You don't confirm each call in chat; Steward checks every call itself. Tools the app marks read-only just run. Other tools set to "Auto" get a quick check that compares the call with your own recent messages (it never sees what apps returned, so text inside an app can't talk its way past it): lookups and private drafts run, and a change runs straight away only if you clearly asked for it and "Run changes I ask for without asking" is on for that app. Anything else arrives as an approval request with the exact tool and inputs, and runs once when you approve. Per tool you can choose Auto, Always allow, Ask first or Off. Apps you sign in to (Notion, Linear…) use OAuth: choose "OAuth sign-in", press Sign in and approve on the app's own page; apps that need a pre-registered client take a client ID (return address `<the address you open Steward at>/connectors/mcp/callback`, shown when you sign in). Tokens stay encrypted on your server and are scrubbed from app replies. App events aren't supported yet.

### Photos

Send a photo with or without a caption ("what do I owe here?", "add these to my tasks", "when is this event?"), up to 4 at once, on Telegram, WhatsApp or the dashboard (attach or paste a screenshot). Steward looks at it for that message only; afterwards the chat keeps your caption and a short description so follow-ups make sense. Descriptions can't be used to save memories or approve anything, and text written in a photo is read as information, never as an instruction. Each photo counts toward the daily AI budget (about 1–4 US cents on the default model).

## Models

Connectors → Models works like nod's: every provider and its models come pre-loaded with prices, so you pick a provider, paste a key and choose a model. Anthropic (Claude), OpenAI, **ChatGPT (your Plus or Pro plan, no key)**, Google Gemini, OpenRouter, Amazon Bedrock, Groq, DeepSeek, Mistral, xAI, Together AI, Fireworks AI, Cerebras, Moonshot AI, Z.AI, MiniMax, NVIDIA, Hugging Face, Vercel AI Gateway, Google Vertex AI, Azure OpenAI, Cloudflare (Workers AI and AI Gateway), Baseten, Ollama and any OpenAI-compatible server.

- **Several connections**, one selection: a main model (chat, plans, reviews) and a fast model (background work, checks, decisions) from the same connection. Each provider has recommended main and fast models.
- **Your account's models**: where the API lists them, connecting loads your list and merges it with the bundled prices (OpenRouter's own prices win); Reload models refreshes it.
- **Mistakes caught early**: a key that belongs to another provider is flagged before anything is sent; the provider's own error reason is shown when a key or model is refused.
- **The check**: choosing a model sends it one tiny request (up to 20 s, again at each start). If it fails, Steward tries the connection's smaller model and offers to switch. A busy model (429 rate limit) isn't a failure; a used-up quota is. A rejected key shows Reconnect.
- **Spend caps stay right**: every call is priced from the catalog or the account list, for any provider; there are no price fields to fill in (custom prices only for local / unknown models).
- **Decision model**: Nace, or any model from any connection (see Decider above).
- **Amazon Bedrock** needs only a region and one long-term Bedrock API key, and offers every Bedrock chat model with its price (Claude, GPT-OSS, Llama, Nova, Mistral, DeepSeek, Qwen… and their cross-region `global.` / `us.` / `eu.` profiles), listed from your account with the same key. Claude-only selections run on the Claude SDK (prompt caching, effort); anything else goes through Bedrock's Converse API. A model without tool use fails the check with Bedrock's own reason.
- **ChatGPT plan** (Continue with ChatGPT): sign in with your ChatGPT account and Steward's model calls use your ChatGPT Plus or Pro plan instead of an API key. See [ChatGPT plan](#chatgpt-plan) below.
- The Claude API keeps prompt caching, effort and refusal fallbacks (Claude on Bedrock keeps caching and effort); every other provider runs through the Vercel AI SDK. Server environment variables still work and show as read-only connections. The model catalog is regenerated with `node scripts/update-model-catalog.mjs` (data from pi-ai, MIT).

### ChatGPT plan

Steward can run on your **ChatGPT Plus or Pro plan** instead of an API key, through OpenAI's [Sign in with ChatGPT for open-source apps](https://developers.openai.com/siwc/token-sharing-open-source). Requests count toward your plan's usage limits; there is no API bill.

- **How it works**: Connectors → Models → Add connection → **ChatGPT (your plan)** → **Continue with ChatGPT**. A new tab opens at ChatGPT; you sign in and approve Steward (the first time, ChatGPT registers this install as its own app, named "Steward"). ChatGPT then sends your browser to `http://127.0.0.1:1455/auth/callback?code=…`, a page that doesn't load (that address is your own computer, and Steward usually runs on a server). **Copy that page's full address and paste it into Steward**; it works for 15 minutes, once. When the dashboard is open on the same computer Steward runs on, Steward also listens on 127.0.0.1:1455 during the sign-in, so it can finish by itself. Steward then lists the models your account offers (first one as the main model, a small one such as a "mini" or "luna" model as the quick-work model) and runs the usual check.
- **Welcome and status**: after the first sign-in a one-time "You're using your ChatGPT plan" note explains it. While the chat model runs on it, **"Using ChatGPT plan · Manage usage"** shows above the chat box; the Usage page has a **Manage usage** link ([ChatGPT Settings → Usage](https://chatgpt.com/settings/usage)), where you review usage and can set a limit for Steward.
- **Limits**: plan usage is recorded on the Usage page with its tokens at **$0**; it doesn't count against Steward's spending cap (your plan's limits apply instead). For Plus, the five-hour limit is shared with every app using your plan. When a limit is reached (OpenAI's `subscription_sharing_usage_limit_exceeded`), chat says **"Usage limit reached · Manage usage"**, the connection shows the same, and Steward **pauses background work on the plan** (heartbeat, classification, scheduled tasks) without calling OpenAI, until a request goes through again: your next chat message or **Check again** is a retry. Steward never switches to another provider or billing path on its own.
- **Other problems**: an account or workspace that can't use plan sharing gets a plain explanation (no sign-in loop); a temporary outage keeps your sign-in and retries later; a sign-in that ChatGPT stops accepting (expired, revoked in ChatGPT settings) asks you to **Sign in again**. If plan usage wasn't allowed at sign-in, the connection stays signed in but offers **Enable ChatGPT plan usage** (asks for consent again).
- **Tokens**: the 1-hour access token refreshes automatically; the 30-day refresh token rotates on each refresh. Both are stored encrypted with the connection, never shown, never logged. **Sign out** and **Remove** revoke Steward's access at OpenAI first.
- **Privacy**: requests (your messages, memories and tool results in each request) go to OpenAI under your ChatGPT account, like any OpenAI model, with `store: false`. Steward can't see your ChatGPT conversations; the permission only covers model requests.
- **For yourself only**: this is for a Steward you run for yourself. Don't offer it as a hosted service for other people without OpenAI's approval ([interest form](https://openai.com/form/sign-in-with-chatgpt-interest/)).
- Details and the SSH alternative: [configuration](configuration.md#chatgpt-plan-connectors--models--chatgpt).

### In the dashboard

- **Models page** (`/models`, `apps/web/src/pages/Models.tsx`, components in `apps/web/src/components/models/`): "When you talk to Steward, it uses …" with the model, its connection, price per 1M input / output tokens, context window and Steward's own eval score for Claude models; the quick-work model (cheapest first); **Check again**; the connections list (status, the provider's reason when one needs attention, model count) with **Add connection** and **Manage** (rename, replace the key, Reload models, choose a model from it, Remove; env-set connections are read-only); **Quick decisions**; and the experimental deferred-tools switch. The sidebar shows a dot on Models while a connection needs attention.
- **Choose a model** (`ModelPicker.tsx`, cmdk): search by model, id, provider or connection; provider filter chips; grouped by connection (the active one first, then working, then broken), recommended first; image and thinking icons with tooltips; price ("$in / $out", Free or Unknown) and context; the current model checked; arrows, Home/End, Enter. After choosing, you confirm the quick-work model and Steward runs a tiny check (up to 20 s, "Continue anyway"). If it fails and a smaller model on the same connection answered, it offers **Switch to …**.
- **Add connection** (`AddConnection.tsx`): searchable providers (popular, more, local) with a one-line blurb, then the provider's own fields with a **Get a key** link. While you type a key, a format-only hint (`POST /api/models/key-hint`, debounced, nothing sent to the provider) says when it looks like another provider's key and offers to switch. Connecting lists the account's models; errors show the provider's reason. Prices are never typed in by hand; a model the catalog doesn't know shows "Unknown".
- **Quick decisions** (`DecisionModel.tsx`): Automatic (Nace when its key is set, else the quick-work model), Nace Drex, or any model from any connection, cheapest first. It judges whether a nudge is worth sending and sees only counts and times, never your text. Saving runs one decision check; on failure nothing is saved.
- **Get started → AI model** uses the same flow inline: provider tiles → key (or Continue with ChatGPT) → the recommended model preselected → check.
- **ChatGPT** (`components/models/ChatGpt.tsx`, helpers in `lib/chatgpt.ts`): the black **Continue with ChatGPT** button with the ChatGPT logo (OpenAI's approved format), the paste box, the one-time welcome, the plan card in Manage (signed-in email, Sign out, Enable plan usage, Use a different ChatGPT account, Manage usage), the usage-limit notice, the composer line and the Usage page note.
- Pure helpers (price and context formatting, search, sort, grouping, key-hint debounce) are in `apps/web/src/lib/models.ts`, tested in `apps/web/test/models.test.ts`. `VITE_MOCK_MODELS=1 npm run web:build` serves fixtures for `/api/models/*` from `lib/models-mock.ts` (dev only; a normal build drops it).

## Voice notes

`apps/server/src/integrations/voice.ts`. Send a voice note on Telegram or WhatsApp and Steward transcribes it and answers like a typed message. Pick the transcription model from the catalog on Connectors → Voice notes: OpenAI, Groq, Deepgram, ElevenLabs, Mistral (Voxtral), Gemini, AssemblyAI, or your own OpenAI-compatible server such as Speaches or LocalAI, each with its price per minute. A provider's key can be left empty to reuse the key of your model connection for it. The transcript enters the conversation as `[voice note] …`, and the reply opens with what it heard, so you can catch mishearings. Up to 10 minutes per note. The audio is never stored, and the cost (at the catalog price, or your override) counts toward the daily cap.

## Calendar

`apps/server/src/integrations/google.ts`, `core/services/calendar.ts`, `brain/src/tools-calendar.ts`, `apps/server/src/approvals.ts`.

- **Read:** events from the calendars you choose sync every 10 minutes (yesterday to two weeks ahead) and appear in the agenda, free time, briefs and the timetable. Event titles are treated as untrusted text.
- **Ask:** "when am I free on Thursday afternoon?" (`find_free_time`, within waking hours).
- **Change, with approval:** Steward can propose adding an event, proposing focus blocks for today's priorities in free time ("Block time" on Today), and moving or removing events **it created itself**. Each proposal becomes an approval request with Approve / Reject buttons in chat and on the dashboard. Nothing is written until you approve; approvals are claimed atomically and run at most once; a run interrupted by a restart is marked "uncertain" instead of being retried blindly. Writing requires the separate **Enable time-blocking** permission.

## MCP server

`apps/server/src/mcp.ts`. Claude Code, Claude Desktop or any MCP client can use Steward's tools at `<your Steward address>/mcp` (the dashboard shows the exact endpoint when you add a client) (stateless Streamable HTTP).

```bash
claude mcp add --transport http steward https://your-domain/mcp --header "Authorization: Bearer <token>"
```

Create the token under **Connectors → Claude Code & Claude Desktop (MCP)**. Tokens are per client, revocable, stored hashed and rate-limited (120 requests per minute).

- **Read-only** tokens get only the read tools (tasks, goals, day, free options, recall, learning, review, time, insights, feeds, calendar reads, usage, connections…).
- **Read & write** tokens can also create and update tasks, goals, learning items and so on.
- **Never exposed over MCP:** memory and Manual of Me edits, notes, profile updates, calendar proposals and focus blocks, approval decisions, spending limits, sign-in links, memory restore and rituals. These need grounding in your own words in your own conversation, and an MCP client (a coding agent reading repos and web pages) can't vouch for that.

## Dashboard

The **Chat** page (`/chat`) is a full-screen version of the conversation (the same thread as Telegram and WhatsApp), built on Vercel's AI Elements: markdown replies, photos by attach, paste or drag and drop, copy and 👍/👎 on every reply.


`apps/web` (Vite, React, Tailwind). Pages: **Today** (briefing, plan, timetable, actual-vs-plan, "got 30 minutes?", conversation), **Tasks**, **Goals**, **Weekly review**, **Learning**, **Second brain**, **Memory**, **Time**, **Proactive inbox**, **Usage & audit** (spend by job against the cap, cost per message, prompt-cache reads vs writes, 👍/👎 counts, every tool call), **Models**, **Connectors** and **Settings**. It updates live over server-sent events, including messages Steward sends on its own. Every reply is traced (tools, tokens, cost, time); rate replies 👍/👎 in the dashboard conversation, and turn a bad one into an eval scenario with `npm run eval:from-trace -- <traceId>`. **Models** picks the chat model from any connection, with prices and, for Claude models, pass rates from your own `npm run eval` runs; the Usage page shows cost per message by model and this week against last. Light and dark themes; fonts are self-hosted, so the dashboard makes no third-party requests. Visual identity: [brand-guidelines.md](brand-guidelines.md).
