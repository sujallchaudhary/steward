# Personal Life & Learning OS — Product & Technical Plan

Working name: **Steward**. It's a personal chief of staff that tracks, plans, recommends and follows up. It does not teach.

> **About this document.** This is the original design plan Steward was built from, kept for its product reasoning (why passive tracking, why hard limits, why code decides delivery). It was written before any code, so some details differ from what was built: the repo uses npm workspaces (not pnpm), there is no `packages/shared`, Telegram uses long polling, calendar sync uses windowed polling, and some "later" items were never built (Readwise, Gmail, `/export`, monthly reviews). The notes at the end record the changes made during each phase. For how Steward works today, see the [documentation index](../README.md).

---

## 1. Context

The goal is one system that does three jobs: chief of staff, lifelong-learning manager, and activity/progress tracker. It should be proactive without being annoying and should point you to resources rather than explain things.

**Target setup:** a Telegram bot plus web dashboard, Google Calendar/Gmail, YouTube and reading apps, an iPhone, and an always-on server with a small Mac agent.

**What success looks like:** you are still using it every day in week 6. Most personal-OS projects die in weeks 2–3, for two reasons:
- **Logging friction:** you stop feeding it.
- **Nag fatigue:** you mute it.

Every decision below is aimed at avoiding those two failures.

---

## 2. Challenging the brief

| Original ask | Pushback | What Steward does instead |
|---|---|---|
| "Track how I spend my time" | Complete time tracking is a trap. It needs constant input and you'll quit. | **~80% passive coverage.** The Mac (ActivityWatch), iPhone app opens/closes (Shortcuts), the calendar, and iOS Focus modes are logged automatically. A 60-second evening chat fills the gaps. No timers to start. |
| "Continuously discover things across tech, AI, security, business, science, psychology…" | A firehose of discoveries just becomes another feed to scroll. Your real backlog (saved videos and articles) is probably already huge. | **Learning is driven by goals and has limits.** At most 3 active learning tracks, at most 5 items queued per track, and 1 "serendipity" pick a week from outside your tracks. The first job is triaging what you've already saved, not finding more. |
| "Proactively suggest things when I'm free" | Unprompted suggestions at random times get muted. | **You pull, and it pushes rarely.** Two fixed rituals (morning brief, evening check-out), plus a **`/free` command** that gives a menu of 3 options. Unprompted nudges have a hard daily cap and must pass a gatekeeper. |
| "Adapt the plan when things change" | Detailed timetables break by 11am. | **The plan is a shape, not a schedule:** 3 priorities, fixed calendar commitments, and a flexible queue. Replanning is one message ("lost the morning"), and it gives a "rescue plan" for the rest of the day. |
| "Don't judge breaks" | Correct, but it needs a clear line between breaks and drift. | **Intent vs. actual is the core metric.** A declared break (`/break 2h`, "movie night") goes in the log as intentional, and the system stays quiet. Drift means unplanned leisure during time you planned to work. No productivity score and no streaks. Just trends. |
| "Don't teach me" | Agreed, with one exception. Consuming without reflecting isn't learning. | After you finish something, it asks for a **one-line takeaway** (proof of learning). It also recommends **doing** (build, write, try) alongside watching and reading. |
| "Integrate with everything" | Every integration costs upkeep. YouTube's API no longer exposes Watch Later or watch history, and Pocket shut down in 2025. | **Universal capture first:** the iOS share sheet sends links to the Telegram bot. Then a YouTube **custom playlist** ("Learn Later") sync, and Readwise Reader if you use it. Gmail comes later, for follow-ups only. |
| Habits, streaks, gamification | They create guilt loops, and each is a separate product. | Left out. Recurring tasks cover the basics. |

---

## 3. Product vision and principles

> *"A calm, competent chief of staff who knows your goals, sees how your days actually go, and always has a good next step ready. It never lectures and never nags."*

Principles:
1. **Zero-friction capture.** Talk to it like a person. It extracts tasks, commitments, links and activities from what you say.
2. **Passive over manual.** Use signals you're already producing.
3. **Menus, not commands.** It offers 2–3 options, and you choose.
4. **Earn every interruption.** Every nudge is actionable, has a budget, and learns from 👍/⏰/🙅 feedback.
5. **Intent vs. actual, without judgment.** Reflect what happened; don't grade it.
6. **Rules are code; the LLM writes the words.** Triggers, budgets and detection are deterministic, so they're cheap, predictable and debuggable. The LLM handles language, planning judgment and synthesis.
7. **Your data, your server.** Raw activity data stays on the Mac, the database is self-hosted, the LLM gets only minimal context, and everything is exportable.

---

## 4. Core features (what you'll actually experience)

### A. Chief of staff
- **Onboarding interview** (Telegram, about 15 minutes). It covers goals, areas of life, routines, wake/sleep times, what "drift" looks like for you, and when not to bother you. The result is a **"Manual of Me"** profile that you can read and edit.
- **Conversational capture.** "Remind me to send the invoice Thursday", "I told Rahul I'd review his deck" (stored as a commitment), "finished the auth bug" (marks the task done).
- **Morning brief.** It's triggered when iOS **Sleep Focus turns off**, with a time-based fallback. It includes today's calendar, 3 suggested priorities, open commitments that are due, and one learning slot. You reply 👍 or adjust.
- **`/free [time] [energy]`**, e.g. "I'm free 45 min, low energy". You get 3 options: one task, one learning item, and one *intentional rest* option.
- **Replanning.** "Lost the morning" or "plans changed" produces a realistic rescue plan for the rest of the day.
- **Modes:** `/focus 90m`, `/break 2h`, `/off` (rest of day), `/pause` (tracking off). Each mode affects nudges and how time is labelled.
- **Open-loops ledger.** Commitments and follow-ups ("waiting on X") resurface at the right time, not daily.

### B. Activity & progress tracker
- A **Mac agent** reads ActivityWatch (apps, browser domains, AFK), redacts private titles on the Mac, and sends 15-minute summaries.
- **iPhone usage, from the Mac.** With Screen Time "Share Across Devices" turned on, iPhone app sessions sync to the Mac's Biome store. The Mac agent parses them, following the approach of `nichtlegacy/screentime` (MIT), to get per-app session durations for the phone. No iOS app is needed. Sync lags by a few hours, so this feeds the evening and next-morning reconciliation, not real-time nudges.
- **iPhone real-time signals:** Shortcuts automations for Sleep/Waking Up, Focus on/off, and open/close of 3–5 distracting apps, each sent to a webhook. These are *hints* only (Shortcuts is unreliable on iOS 26), deduplicated on the server.
- **Google Calendar** events count as time blocks.
- **Evening check-out** (2 minutes). "Here's what I saw; what happened between 3 and 6pm?" It fills gaps, asks for takeaways, and gives a gentle preview of tomorrow.
- **Classification.** User rules come first, then Haiku for anything unknown. Your corrections become new rules.
- **Drift detector.** Unplanned leisure over a threshold during planned work time triggers **one** kind check-in, never repeated.

### C. Learning OS
- **Learning tracks** (max 3 active), each tied to a goal, with a roadmap of milestones. Claude drafts the roadmap and you approve it.
- **Learning queue** fed by share-sheet links, the YouTube "Learn Later" playlist, Readwise, and recommendations. It has WIP limits, plus a triage of what's already there ("12 saved items, 4 match your tracks").
- **"What next?"** Recommendations are grounded in what you've finished and your takeaways. They use Claude's web search to find current resources and prefer *project/do* items.
- **Weekly discovery digest.** At most 5 items: 4 matching your tracks and 1 serendipity pick from your interest areas.
- A **learning log** with takeaways, which turns into a monthly "what I learned" summary.

### D. Reviews
- **Daily:** generated automatically from the evening check-out (intent vs. actual, wins, carry-overs).
- **Weekly (Sunday):** a conversational "board meeting" covering:
  - time by category and by goal
  - neglected goals
  - learning progress
  - which nudges worked
  - a proposal for next week's 3 priorities, which you approve, and that feeds next week's plans
- **Dashboard:** Today timeline (plan vs. actual), Week view, Goals (last touched / neglect), Learning (tracks, queue, log), Reviews archive.

---

## 5. The proactivity engine (the part that makes or breaks it)

```
Signals (calendar, activity, modes, check-ins, time)
   → Detectors (deterministic): ritual_due, drift, free_gap_upcoming,
       commitment_due, goal_neglected(7d), learning_stalled, review_due
   → Gatekeeper: quiet hours · in focus/break/off → suppress · calendar busy → suppress
       · daily unsolicited budget (default 3) · per-type cooldown
       · learned suppression (types you keep dismissing get rarer)
   → Composer (LLM): writes the short message plus 2–3 inline-button options
   → Telegram, with buttons [Do it] [Later] [Not useful]
   → nudges table records the response → feeds the gatekeeper and weekly review
```

---

## 6. Architecture

```
iPhone ──Telegram──► ┌──────────────── VPS (Docker Compose, Caddy TLS) ───────────────┐
iPhone Shortcuts ──► │  server (Node/TS, Hono)                                        │
  (app open/close,   │   ├─ Telegram bot (grammY, webhook, locked to your chat ID)    │
   Focus changes)    │   ├─ Ingest API (/ingest/mac, /ingest/ios) — token auth        │
Mac agent ─────────► │   ├─ Dashboard API + static SPA, magic-link login via bot      │
  (ActivityWatch     │   ├─ Jobs/scheduler (pg-boss: rituals, syncs, detectors)       │
   summaries)        │   ├─ Integrations: Google Calendar, YouTube playlist, Readwise │
                     │   └─ Brain: context builder · agent (tools) · pipelines        │
                     │  Postgres 16  ── nightly encrypted pg_dump → off-site bucket   │
                     └────────────────────────────────────────────────────────────────┘
                                        │
                                  Anthropic API
```

**Stack:** TypeScript end to end, a pnpm monorepo, Hono, grammY, Drizzle ORM with Postgres, pg-boss (a job queue that runs on Postgres, so no Redis), and a Vite + React dashboard with Recharts. Hosting is any small VPS (about €4/month) running Docker Compose and Caddy.

**Repo layout**
```
apps/server/        bot, HTTP API, jobs, integrations
apps/web/           dashboard SPA
apps/mac-agent/     launchd daemon: ActivityWatch → redact → summarize → POST
packages/core/      db schema (Drizzle), domain services, detectors, gatekeeper
packages/brain/     Anthropic client, context builder, tools, prompts, pipelines
packages/shared/    types, zod schemas
infra/              docker-compose, Caddyfile, backup script, iOS Shortcut recipes
evals/              fixture conversations + expected tool calls, classification set
```

### LLM layer (`packages/brain`)
- **Conversation agent:** the Anthropic TS SDK Tool Runner (`client.beta.messages.toolRunner` + `betaZodTool`) over domain tools:
  - `create_task`, `update_task`, `log_activity`, `set_mode`
  - `get_today`, `plan_day`, `replan`, `suggest_next`
  - `add_learning_item`, `update_track`, `record_takeaway`
  - `update_goal`, `search_history`, `propose_profile_update`
- **Pipelines** are single structured-output calls, not agent loops: activity classification (batched), morning brief, evening summary, weekly review, roadmap draft, discovery digest (uses the `web_search` server tool).
- **Models** (set per route, easy to change):
  - `claude-opus-5-5` for chat (effort `low`), planning and briefs (`medium`), and the weekly review (`high`)
  - `claude-haiku-5-5` for bulk activity classification
  - Server-side refusal fallbacks enabled
- **Context builder:** a stable prefix (system prompt, tool definitions, Manual of Me) marked for **prompt caching**. Volatile state goes after the cache breakpoint: current time and mode, today's plan, a compact 24-hour activity summary, and open loops. The chat history keeps the last N turns plus a rolling daily summary.
- **Memory** (tiered, adapted from OpenClaw's design):
  - Domain data (goals, tasks, activity, learning) changes **only through typed tools**, never through freeform memory writes.
  - Always loaded: Manual of Me plus a short durable-facts list.
  - Searched when needed: daily notes and conversation summaries, using Postgres full-text search, with pgvector added later.
  - Before old messages are summarized and trimmed, a silent turn saves important context.
  - A nightly job proposes consolidated facts. Insights ("you drift after lunch") are stored only once you confirm them in a review.
  - Facts record **when they became true and when they stopped** (Graphiti's idea), so changing commitments aren't silently overwritten.
- **Proactive jobs (NanoClaw/OpenClaw pattern):** each job runs cheap deterministic checks first and calls the model only when there is something to say. Silence is the default.
- **Estimated running cost:** about $10–25/month on Opus 5.5 with caching. Switching chat to Sonnet 5.5 roughly halves it. API usage is billed separately from Claude Code.
- *Considered and rejected:* Anthropic Managed Agents. They would host the agent loop for us, but they keep session history on Anthropic's side and add runtime billing. A self-hosted loop keeps personal data on your server and keeps chat latency low.

### Data model (Postgres; key tables)
- `profile`: the Manual of Me (markdown) plus settings (wake/sleep, quiet hours, nudge budget, timezone).
- `goals`: title, why, area, horizon, status, weekly_target_min, last_touched_at.
- `tasks`: title, goal_id, kind (task | commitment | follow_up), status (inbox | next | scheduled | waiting | done | dropped), due_at, est_min, energy, context (mac/phone/offline), person, recurrence, snoozed_until.
- `learning_tracks`: goal_id, why, status, roadmap (jsonb milestones), current_milestone.
- `learning_items`: track_id?, url, title, type (video | article | course | book | paper | project | podcast), est_min, status (suggested | queued | in_progress | done | dropped | rejected), source, takeaway, rating.
- `activity_blocks`: start, end, source (mac | ios | calendar | manual | inferred), app, domain, title_redacted, category, intent (planned | unplanned | intentional_break), goal_id?, task_id?, learning_item_id?, confidence.
- `category_rules`: pattern → category, plus the origin (seed | user_correction).
- `modes`: focus | break | off | paused | sleep, with start and until.
- `day_plans`: date, priorities, flexible_queue, version history (each replan is a new version).
- `check_ins`, `reviews` (day/week; metrics jsonb, content_md, proposals, accepted).
- `nudges`: type, trigger, message, sent_at, response, responded_at.
- `messages` (conversation log, with retention), `insights` (proposed/confirmed), `integrations` (encrypted OAuth tokens, sync cursors).

### Open-source leverage (research, 2026-12-16)

**Decision: build fresh in TypeScript, assembling proven libraries. Don't fork an assistant.**
- **NanoClaw** (MIT, TypeScript, Claude, Telegram, scheduler) is the only credible fork. It has no model for goals, tasks, time or learning, no Postgres, no dashboard, and runs a container per session. We'll use it as an *architecture reference* instead.
- **OpenClaw** is too large and has too much security exposure for something holding your Gmail. Hermes and nanobot are Python. Leon has no 2.0 release. Khoj is AGPL and winding down.
- Complete task and read-later apps (Vikunja, Karakeep, Linkwarden, Plane) are AGPL, and none can store goals, commitments or learning state. **We keep our own ~15 Postgres tables.**

| Component | Reuse |
|---|---|
| Telegram | **grammY** with the conversations and menu plugins |
| Agent loop | **@anthropic-ai/sdk** `beta.messages.toolRunner` + `betaZodTool` |
| Jobs and scheduler | **pg-boss** (cron, retries, singleton and throttle keys) |
| Database | **Postgres 16**, **Drizzle ORM**, pgvector (later) |
| Mac activity | **ActivityWatch** v0.14 + **aw-watcher-web**, via the `/api/0/query/` endpoint (`categorize`, `split_url_events`, intersecting with not-AFK time). Use the `jxa` window-capture mode so private titles can be redacted |
| iPhone usage | Biome Screen Time parsing (port of **nichtlegacy/screentime**, MIT) plus Shortcuts webhooks; **Health Auto Export** (paid) later for sleep |
| Coding time (optional) | **Wakapi** (MIT), a self-hosted server compatible with WakaTime editor plugins |
| Google Calendar | **@googleapis/calendar** + google-auth-library, polling every 10 minutes with `syncToken` (on HTTP 410, resync from scratch). The OAuth app must be published as "In production", or refresh tokens expire after 7 days |
| Gmail (Phase 5) | Google's official Workspace MCP servers, reportedly GA in November 2026. Google is said to require "AI agents" to use MCP or its Workspace CLI from 2027-02-01. **Verify this before building**; Calendar access goes behind an adapter so it can switch to MCP |
| Link capture | **@mozilla/readability** + **metascraper** |
| YouTube | Data API for playlist and metadata; transcripts best-effort via **youtubei.js** (YouTube blocks datacenter IPs) |
| Discovery feeds | **RSSHub**, run as an unmodified container: YouTube channels, arXiv and HN as RSS |
| Spaced review (later) | **ts-fsrs** to resurface your takeaways |
| Dashboard | Vite + React + **shadcn/ui** + **Recharts** |

**Ideas to borrow, no code:**
- Tududi (MIT): task schema and Telegram flows.
- Taskwarrior: urgency-scoring formula.
- LangChain agents-from-scratch: sort into ignore / notify / respond, and Approve / Edit / Reject before risky actions (Telegram buttons).
- Dex and LifeOS: chief-of-staff prompts and the goal/intent model.
- Inno Agent: proactive review scheduling for learning.
- Dayflow: the AI timeline experience.
- aw-llm-worker: writing LLM-made time blocks back into the data.

**Avoid:**
- Screenpipe: now under a source-available commercial license, and captures far more than needed.
- Inngest: SSPL server, GPL SDK.
- Self-hosting Trigger.dev: too heavy for a small VPS.
- n8n (fair-code) and Nango (Elastic License 2.0).
- roadmap.sh content: personal use only. Link to it, don't ingest it.
- Third-party "skills" marketplaces.

**Auto-scheduling:** no mature open-source equivalent of Motion or Reclaim exists. We build it: Claude proposes the plan, and a small deterministic slot-filler checks it against free calendar time, energy and deadlines.

### Privacy and security
- **Permission health check:** macOS permissions (Accessibility, browser Automation, Full Disk Access for Biome) go stale silently after updates. The Mac agent reports each source's health, and the dashboard and bot flag any source that's gone stale.
- Activity from incognito/private browser windows is dropped. Day boundaries use local time (ActivityWatch stores UTC).
- The bot only answers your Telegram chat ID. Ingest endpoints need per-device tokens. The dashboard uses one-time login links sent by the bot.
- Window titles are **redacted on the Mac before upload**, using a denylist of apps and domains (banking, private browsing, password managers) and title stripping. Raw ActivityWatch data never leaves the Mac.
- Google OAuth uses minimal scopes: `calendar.readonly` and YouTube read-only. Gmail is deferred, and later only metadata or one chosen label.
- OAuth tokens are encrypted at rest with an app key. Backups are encrypted with `age`. The VPS disk is encrypted, with SSH key-only access.
- The LLM sees summaries, not raw logs. Note that Telegram chats aren't end-to-end encrypted, so nothing like passwords goes through the bot.
- `/export` produces a full JSON/Markdown export. `/pause` stops all tracking. A retention policy deletes raw activity blocks after 90 days and keeps the aggregates.

---

## 7. Feature prioritization

| Priority | In |
|---|---|
| **MVP (must)** | Telegram chat agent, onboarding and Manual of Me, tasks/commitments/goals, Google Calendar read, morning brief, evening check-out, `/free`, replan, modes, Mac + iOS tracking, classification, drift detection with gatekeeper, basic Today dashboard |
| **Next (should)** | Learning tracks and roadmaps, link capture, YouTube playlist sync, takeaways, "what next", weekly review, Week/Goals/Learning dashboard views, nudge feedback learning |
| **Later (could)** | Discovery digest with web search, Readwise, Gmail follow-up detection, writing focus blocks to the calendar, an MCP server so Claude Code/Desktop can query the OS, monthly reviews, pattern insights, pgvector memory, Apple Health via Shortcuts |
| **Won't (for now)** | Native mobile app, multiple users, gamification, habit streaks, a full time-tracking UI, a "teach me" mode |

---

## 8. Phased execution plan

Use each phase for **at least a week** before building the next one. Real usage should change the plan. Rough share of the build budget is in brackets; keep about 20% in reserve for iteration.

**Phase 0 — Foundations (~10%)**
- Monorepo, Drizzle schema and migrations, Docker Compose (Postgres + server + Caddy), deploy to the VPS.
- Telegram bot locked to your chat ID, the Brain package with the Tool Runner and caching, the magic-link dashboard shell, and nightly backups.
- *Done when:* you can chat with the bot from your phone and it persists a task.

**Phase 1 — Chief of Staff core (~20%) → first daily use**
- Onboarding interview and Manual of Me; task, commitment and goal tools; Google Calendar sync.
- Morning brief and evening check-out jobs, `/free`, replan, modes, and the open-loops ledger.
- *Done when:* you've run 5 real days with morning and evening rituals.

**Phase 2 — Tracker (~20%)**
- Mac agent (launchd plus the ActivityWatch REST API at `localhost:5600`) with redaction.
- Biome Screen Time parser for iPhone sessions, and the permission health check.
- iOS Shortcut recipes (Waking Up, Focus, distracting-app open/close) and ingest endpoints.
- A reconciler that merges Mac, iPhone, calendar and Shortcuts events. Wake time is the earliest of Waking Up, Sleep Focus off, first phone session and first Mac activity. The gaps it finds drive the evening check-out.
- Classification (rules → Haiku → corrections), the drift detector, the gatekeeper and nudge buttons.
- Today timeline (plan vs. actual) on the dashboard.
- *Done when:* the evening check-out shows an accurate day at ~80% coverage and drift nudges feel fair.

**Phase 3 — Learning OS (~15%)**
- Learning tracks, roadmap drafting, and capture via share sheet → bot with URL metadata.
- YouTube "Learn Later" playlist sync, the queue with WIP limits and backlog triage, takeaway prompts, and "what next" recommendations.
- Learning dashboard view.

**Phase 4 — Reviews & insights (~10%)**
- Weekly review conversation, proposals that feed the next week, goal-neglect detection, nudge-effectiveness learning, confirmed insights, and the Week/Goals dashboard.

**Phase 5 — Expansion (reserve, ~25%, driven by usage)**
- Discovery digest, Readwise, Gmail follow-ups, writing to the calendar, an MCP server exposing the OS tools to Claude Code/Desktop (cheap, since the tools already exist), monthly reviews, and semantic memory.

---

## 9. Verification

- **Unit tests (Vitest):** gatekeeper rules (quiet hours, budget, cooldown, mode suppression), detectors, classification rule matching, redaction, and plan versioning.
- **Day simulator:** `pnpm simulate fixtures/day-*.json` replays a recorded day of activity, calendar and mode events against a test database. It checks which nudges fire, the plan-vs-actual metrics, and the review output.
- **LLM evals (`evals/`):** about 40 fixture messages with the expected tool calls (capture, replan, `/free`) and about 100 labelled activity blocks for classification accuracy. Run them before changing prompts or models.
- **Local end-to-end:** Docker Compose plus a separate test Telegram bot in long-polling mode, and a fake ingest script standing in for the Mac and iOS.
- **Dogfooding metrics (on the dashboard):**
  - days with both rituals completed
  - nudge acceptance rate (target over 40%) and dismissal rate
  - unplanned leisure hours trend
  - learning items finished per week
  - weekly review completion
  - week-6 retention: are you still using it?

---

## 10. Setup the user does once

- A Telegram bot via @BotFather, and optionally a server plus a domain.
- A Google Cloud OAuth client (Calendar and YouTube read-only), with the consent screen published as "In production".
- An AI provider key.
- ActivityWatch (v0.14+) plus the aw-watcher-web browser extension, with Accessibility and browser Automation permissions.
- On iPhone, Screen Time → Share Across Devices, and a few Shortcuts automations set to "Run Immediately".

The current, step-by-step versions are [getting-started.md](../getting-started.md) and [TRACKING.md](../TRACKING.md).

---

## Changes since the plan was approved (2026-12-16)

- **Second brain pulled into Phase 1.** Notes, ideas, decisions with their reasons, and full-text recall over notes and all past conversation. Still to come: voice notes (local Whisper) and related-idea linking (pgvector + embeddings), after Phase 2.
- **The proactive engine follows nod's design.** One record per matter, evidence fingerprints, a 5-minute tick with no model call when nothing is due, a cheap decider screen, prepared work (drafts, plans), code-owned delivery rules, and a separate proactive allowance with worst-case reservation. This replaces "detectors → gatekeeper → nudge".
- **Nace Drex as the fast decider**, with Claude Haiku as fallback. It only ever sees anonymous features.
- **Dashboard pulled forward** (requested): every page, plus a Connectors page with Google sign-in through the web OAuth flow; credentials are encrypted in the DB.
- **Calendar sync** uses windowed polling (now-1d to now+14d, every 10 min) instead of syncToken bookkeeping.
- **Still open in Phase 1:** the LLM eval harness (scenario / check / judge, adapted from nod). It needs an API key and budget to run.

### Phase 2 notes (2026-12-16)
- **Mac agent** (`apps/mac-agent`, launchd every 15 min): ActivityWatch window events intersected with not-AFK periods, plus aw-watcher-web domains. Browser time is split by domain per slot; titles, URLs and incognito tabs never leave the Mac. Includes a `--dry-run` transparency mode.
- **iPhone Screen Time** comes from nichtlegacy/screentime, run unmodified (pinned commit) and read through its SQLite.
- **Categories** are coloured by kind (productive / neutral / leisure) in charts, because 11 categories is too many to colour distinctly.
- **Drift** follows the plan, with stricter rules: only while planned work waits; declared breaks never count, even when declared afterwards.
- **Untracked periods** exclude declared breaks, so check-out never asks about lunch.
- **Wake signal** (Sleep focus off, or a "wake" Shortcut) triggers the morning brief between 04:30 and 12:00.

### Phase 3 notes (2026-12-16)
- **Statuses** are suggested → backlog → queued (5 per track) → in_progress → done/dropped. Finishing or dropping an item pulls the oldest backlog item for that track into the queue.
- **Recommendations** come from a two-step pipeline: Opus with web_search only, then Haiku extracting from the research text (wrapped as untrusted). Code keeps only URLs that appeared in the search results, and saves them as "suggested".
- **YouTube** uses the read-only scope added to the Google connection (existing connections must reconnect). Duration comes from the Data API; without it, oEmbed gives title and channel only.
- **Readwise** and the weekly discovery digest are deferred to Phase 5, as planned.

### Phase 4 notes (2026-12-16)
- **Goal time** is measured honestly: focus sessions record their task, goal or learning item, and the review sums them per goal. Activity isn't guessed into goals.
- **Insights** come from the weekly review as proposals with evidence. Only confirmed ones join the always-loaded memory, and they can be retired later.
- **Fix: proactive messages now enter the conversation.** Briefs, nudges and reviews previously went only to Telegram, so the agent lacked context when the user replied.
- **Live updates:** server-sent events from an in-process bus. Every mutation, Telegram update, ingest and job announces changes.
- **Preview** runs in a live mode (real Claude on demo data) or a scripted mode.

### Phase 5 notes (2026-12-16)
- **Picked from the reserve:** eval harness, MCP server, calendar time-blocking, discovery digest and semantic memory. Readwise, Gmail follow-ups and monthly reviews wait for real use.
- **Approval gate** (nod pattern): `core/services/approvals.ts`. External actions are proposed first, claimed atomically (pending → executing) and run at most once. Restarts turn interrupted runs into "uncertain".
- **Time-blocking** writes only Steward-tagged events, and only with the opt-in `calendar.events` scope. Proposals are validated against free slots in code.
- **Discovery digest** uses plain RSS/Atom (YouTube channels included) fetched through `safeFetch`. RSSHub stays optional. Picks may only reference real candidate items.
- **Semantic memory:** pgvector (`vector(512)`) with Bedrock Titan v2 or Voyage embeddings, indexed in the background by content hash. Recall is hybrid (keyword + meaning). A local transformers.js model was rejected: onnxruntime-node is about 300 MB and runs an install script.
- **Providers:** `STEWARD_PROVIDER=bedrock` runs everything on Amazon Bedrock. Web research needs the Claude API (Bedrock has no web search), so it's skipped there unless a key is set.
- **MCP:** a stateless Streamable HTTP endpoint exposing the existing tools, minus memory edits and external writes.
- **Design:** "The quiet hand" identity. Tailwind's neutral and accent ramps are remapped to brand ramps, so every page follows it; chart palette slots are unchanged.

### Memory upgrade (2026-12-16, after reading nod's memory)
- Facts about the user are typed memories (`insights`: fact, preference, person, routine, plan, pattern) with a quote, source messages, an evidence count and an optional end date. A correction retires the old memory as superseded and links it; nothing is deleted.
- **Reflection** every 3 hours on the cheap model, inside the background allowance: it reads new user messages once (cursor), proposes memories with a verbatim quote, drops sensitive ones unless the user asked, and the user confirms (evening check-out buttons or the Memory page). nod saves these silently; for a personal chief of staff we ask first.
- Nightly model-free upkeep: expire dated memories, merge exact duplicates, drop suggestions unanswered for 30 days.
- Recall shows message ids; `read_conversation` opens the surrounding messages. Notes gained `replaces` (a changed decision archives the old one).
- Skipped from nod: the two-call model that picks memories each turn (pgvector covers meaning-based recall), learned skills, and a separate writer model (the quote check already blocks planted facts).

### Smarter scheduling (2026-12-16)
- The morning brief picks priorities with real capacity in its prompt (free time, learned pace, best hours); a deterministic scheduler then builds the timetable and appends it to the message.
- Scheduler rules: tight deadlines (≤3 h) first, then by rank; demanding work matched to high-energy hours and easy work to dips; buffers; lunch protected; work split at 90 minutes; unfit items reported.
- Pace = median of actual ÷ estimated minutes over finished tasks with focus sessions (3+ samples, clamped 0.6–2.5). Energy = productive tracked seconds by hour over 28 days (5+ days, 10+ hours), else a wake-time-based default.
- A slipped priority/due block triggers an automatic reshuffle (≥1 h after the last plan, ≤3 a day, not while off/paused); the user hears about it through the normal proactive rules.
- Next candidates: pinning a block to a time from chat, per-category pace, and learning the user's real lunch and end-of-day times.
