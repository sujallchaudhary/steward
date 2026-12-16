# Changelog

All notable changes to Steward are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html). While the version is 0.x, minor releases may contain breaking changes; they're called out here.

## [Unreleased]

### Added
- Guaranteed reminders with a run ledger: an every-minute job, catch-up within 2 hours, missed reminders in the morning brief, repeating and prompt reminders, snooze buttons, reminder tools (`set_reminder`, `list_reminders`, `cancel_reminder`), and a Reminders card on the Tasks page.
- Conversation continuity: rolling checkpoints, nightly day summaries and automatic retrieval of older notes, messages and summaries before each answer.
- Failure alerts: one message when something breaks (a job keeps failing, Telegram or WhatsApp disconnects, Google needs reconnecting, the AI budget runs out), then 24 hours of quiet; a dashboard banner lists open problems.
- Per-reply traces, 👍/👎 feedback in the dashboard chat, and `npm run eval:from-trace -- <id>`.
- Usage page: cost per message and prompt-cache writes vs reads.
- Recall: 2–4 cards per takeaway from different angles (checked against your own words), leech handling (rewrite / split / drop, `quiz_fix`), a daily review cap and target recall in Settings, and per-track progress (knowledge retained, true retention). After a missed card the deck shows the takeaway, its source and a related note.

### Changed
- Lower chat cost: the tools and system prompt, the memory block and the newest turn are cached for an hour on the Claude API (5 minutes on Bedrock), and history is trimmed in chunks so the cached prefix stays the same between turns.
- Smarter timetable: deadlines can't be squeezed out (least-slack ordering, a feasibility guard and bounded repair), reshuffles keep what still works, and each block says why it's there.
- The typing indicator stays on for the whole of a long reply on Telegram and WhatsApp.

### Fixed
- Messages Steward sent before your first message in the replayed history (a weekly review, a brief, a nudge you're answering) were dropped from the conversation, so replies like "swap the running one, rest is good" lost their context. They're now kept as context.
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
