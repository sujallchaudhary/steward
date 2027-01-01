# Steward

A self-hosted personal chief of staff: chat with it on Telegram, WhatsApp or its dashboard, and it plans your day, keeps track of your promises and learning, and remembers what matters, without nagging.
Single-user and open source: your own computer or server, your own data.

**Website:** https://sujallchaudhary.github.io/steward/

![Today page: the daily briefing, today's timetable, actual-vs-plan strip and the conversation](docs/images/today.png)

## Install

You need [Docker](https://docs.docker.com/get-docker/). Pick one:

**On your computer**
```sh
curl -fsSL https://raw.githubusercontent.com/sujallchaudhary/steward/main/install.sh | sh
```

**On a server, with HTTPS** (point the domain at the server, open ports 80 and 443)
```sh
curl -fsSL https://raw.githubusercontent.com/sujallchaudhary/steward/main/install.sh | sh -s -- --domain steward.example.com
```

**From source** (to build it yourself or contribute)
```sh
git clone https://github.com/sujallchaudhary/steward.git && cd steward && ./scripts/setup.sh
```

Already run Docker Compose, Portainer, Coolify or similar? Use [`deploy/compose.yml`](deploy/compose.yml).

**Next:** open the sign-in link the installer prints and follow **Get started** in the dashboard: your name, an AI model, and Telegram or WhatsApp. Afterwards, `~/steward/steward` handles `update`, `backup`, `restore`, `logs`, `login-link` and `uninstall`. New releases install themselves: once a day the server checks, backs up, updates and rolls back if anything looks wrong (`steward auto-update off` to opt out), and the dashboard shows when an update is out. Details: [docs/install.md](docs/install.md) · servers, HTTPS and moving data: [docs/DEPLOY.md](docs/DEPLOY.md).

## Why it exists

Most personal-productivity systems die in week two or three, for two reasons: logging them is a chore, so you stop feeding them, and they nag, so you mute them. Steward is built around avoiding both.

- **You talk, it files.** "I told Priya I'd send the slides by Friday" becomes a commitment with a deadline. Links you share go into your learning queue. Time tracking on a Mac is passive.
- **It earns every interruption.** Code, not the model, decides whether a nudge is sent: quiet hours, focus and break modes, a daily interruption budget, snooze, and "fewer of these" feedback all hold it back. Silence is the default.
- **It reflects; it doesn't grade.** Plan vs. actual, without productivity scores or streaks. A declared break is a break.
- **It points; it doesn't lecture.** Steward recommends what to do and learn next. It is not a tutor.

It is single-user by design: one person, their own server, their own data.

## Features

### Plan your day
- **Morning brief and evening check-out.** Three priorities that fit your calendar; at night, plan vs. actual and the gaps worth filling in.
- **A timetable built in code.** The model picks priorities; a deterministic scheduler places them: demanding work in your best hours, easy work in the dips, deadlines first, buffers, lunch, long work split into stretches of up to 90 minutes. Anything that doesn't fit is listed, not dropped.
- **Learned rhythm.** Your real pace (how long things take vs. your estimates, from focus sessions, per type of work), your energy curve (from tracked activity), and your lunch and end of day. You can override any of these in Settings.
- **Pins and reshuffles.** "Gym at 6pm" or "keep 2-3pm free" pins a block that replans flow around. If a block slips, the rest of the day is reshuffled and you get one line about what moved (at most 3 times a day).
- **Tasks, promises, follow-ups and goals**, with recurrence (`weekly:MO,TH`, `monthly:last`…), `/free 45 low` for a menu of options, and focus/break/pause modes.
- **Weekly review** with numbers computed by code; the model proposes next week's priorities and patterns for you to accept.
- **Google Calendar.** Agenda and free time; adding, moving or removing events always needs your approval first.

### Learn
- **Up to 3 learning tracks**, each with a roadmap of milestones, and a queue of at most 5 items per track (the rest waits in a backlog). These limits are deliberate.
- **Capture anywhere.** Share a link to the bot and it's saved with its title, length and likely track. Videos added to a YouTube playlist named "Learn Later" sync automatically.
- **Purposeful sessions.** Starting an item sets a concrete goal tied to the current milestone, plus two check questions; finishing it asks for a one-line takeaway.
- **Spaced recall.** Takeaways become FSRS flashcards (`/quiz`, a review deck on the Learning page, at most two cards in the evening check-out).
- **Not sure what to ask?** `/help` in any chat lists what Steward can do; `/help learn`, `/help calendar` and friends give examples per area.
- **"What next?"** Recommendations from web research (Exa or Firecrawl with any AI model, or Claude's web search) that wait for your OK, and a weekly discovery digest from RSS/Atom and YouTube feeds you choose.

### Remember
- **Typed memories** about you (facts, preferences, people, routines, plans with end dates) in every conversation. Corrections replace the old version, which is archived with the reason; nothing is deleted.
- **Confirmation queue.** A background pass suggests things worth remembering, each with your exact words; you confirm them in the evening check-out or on the Memory page.
- **Second brain.** Ideas, notes and decisions with their reasons, plus recall over notes and every past conversation: full-text, and by meaning if you turn on embeddings.

### Track
- **Mac agent** summarises ActivityWatch and iPhone Screen Time locally and sends only app, domain and seconds per 15 minutes. No window titles or URLs leave the Mac.
- **iPhone Shortcuts** for wake-up (starts the morning brief), Focus changes and distracting-app opens.
- **Time page and drift check-ins.** Your day in 15-minute blocks; one gentle check-in when unplanned leisure eats planned work time, never during a declared break.

### Talk to it anywhere
- **Telegram** (recommended), **WhatsApp** (unofficial, on a spare number), and the **dashboard** conversation panel.
- **Voice notes** on Telegram and WhatsApp, transcribed by OpenAI, Groq or your own server.
- **MCP server** so Claude Code or Claude Desktop can query your tasks, plan, learning and notes with a scoped token.

### Privacy and guardrails
- Your server, your Postgres. Credentials are encrypted at rest with your `APP_SECRET`.
- Every tool call is audited; a daily spending cap pauses the model (shortcuts keep working).
- Memory writes need your own words or your explicit OK; web pages, calendar titles and transcripts are treated as untrusted data.
- External actions (calendar writes) need your approval and run at most once.

Details: [docs/privacy-and-security.md](docs/privacy-and-security.md).

## Screenshots

| | |
|---|---|
| ![Learning page with tracks, milestones, session goal and review deck](docs/images/learning.png) | ![Memory page with suggestions to confirm, Manual of Me and typed memories](docs/images/memory.png) |
| **Learning**: tracks, milestones, the current session goal and the recall deck | **Memory**: suggestions waiting for your OK, and what Steward knows |
| ![Connectors page with Telegram, AI model, Google Calendar and other cards](docs/images/connectors.png) | ![Usage and audit page with daily AI spend by job and the audit log](docs/images/usage.png) |
| **Connectors**: every integration and credential, set up from the browser | **Usage & audit**: spend per job against the cap, and every action the agent took |

All screenshots are from the built-in demo (`npm run preview`) with fictional data.

## Try the demo (no setup)

Needs Node 24.

```bash
git clone https://github.com/sujallchaudhary/steward.git && cd steward
npm install && npm run web:build && npm run preview
```

Open one of the printed sign-in links (default port 8787). It runs on demo data with an in-memory Postgres; no Docker, Telegram or API key needed, and scripted events play out so the dashboard moves. With `ANTHROPIC_API_KEY=sk-ant-… npm run preview` the real agent runs on the demo data with a $1/day cap.

To install it for real, see [Install](#install) above; step by step: [docs/getting-started.md](docs/getting-started.md). Moving from your computer to a server later is one backup and one restore ([docs/DEPLOY.md](docs/DEPLOY.md)).

## Which AI runs it

Choose under **Models**; changes apply without a restart. Every provider's models and prices are pre-loaded (catalog from [pi-ai](https://github.com/earendil-works/pi), MIT): pick a provider, paste its key, choose a model. You can keep several connections and switch any time.

- **Claude** (recommended), through the Claude API or Amazon Bedrock. Steward is built and tested on Claude, with prompt caching, effort control and refusal fallbacks.
- **Amazon Bedrock** with one Bedrock API key: Claude, GPT-OSS, Llama, Nova, Mistral, DeepSeek, Qwen and more (through the Converse API for non-Claude models).
- **OpenAI, Google Gemini, Vertex AI, Azure OpenAI, OpenRouter, Groq, DeepSeek, Mistral, xAI, Together, Fireworks, Cerebras, Moonshot, Z.AI, MiniMax, NVIDIA, Hugging Face, Vercel AI Gateway, Cloudflare** and local models (Ollama, or any OpenAI-compatible server) through the [Vercel AI SDK](https://github.com/vercel/ai). Prices come from the catalog, so the spending cap keeps working.

Quick decisions (is a nudge worth sending?) can run on Nace or any connected model. Semantic memory and voice notes have their own provider and model choices. Learning recommendations search with Exa or Firecrawl on any provider. On non-Claude models, quality depends on the model's tool calling.

## Architecture at a glance

```mermaid
flowchart LR
  subgraph You
    TG[Telegram]
    WA[WhatsApp]
    WEB[Dashboard]
    MAC[Mac agent]
    IOS[iPhone Shortcuts]
    MCPC["Claude Code / Desktop"]
  end
  subgraph Server["Steward server (Node 24, Hono)"]
    CH[Channels + buttons]
    API[HTTP API + SSE]
    ING[Ingest API]
    MCP[MCP endpoint]
    BRAIN["brain: agent + typed tools,<br/>rituals, observer, reflection"]
    CORE["core: services, scheduler,<br/>detectors, delivery rules"]
    JOBS[pg-boss jobs]
  end
  PG[(Postgres 16 + pgvector)]
  LLM["Claude / other LLM"]
  EXT["Google Calendar, YouTube,<br/>feeds, voice, embeddings"]

  TG & WA --> CH --> BRAIN
  WEB --> API --> BRAIN
  MAC & IOS --> ING --> CORE
  MCPC --> MCP --> BRAIN
  JOBS --> BRAIN
  BRAIN --> CORE --> PG
  BRAIN --> LLM
  CORE -.-> EXT
```

Rules and numbers are code; the model writes language and makes judgment calls on top. The LLM changes data only through typed, audited tools. More: [docs/architecture.md](docs/architecture.md).

## Project status

Early. Steward is a single-user project that works end to end and has a broad automated test suite (including a property suite over 10,000 random days for the scheduler), but be aware:

- It has **not yet been battle-tested in daily use** over weeks; expect rough edges in prompts and proactive timing.
- The **eval harness** (`npm run eval`, 35 conversation scenarios) is baselined against Claude Opus 5.5 in `evals/baseline.json` (35/35; about $0.55–1.50 per full run, depending on how much of the prompt cache is warm). The judged planning scenarios `free-time-menu` and `replan-lost-morning` occasionally fail on borderline grading; rerun a single failure with `--id` before treating it as a regression.
- Non-Claude providers, WhatsApp and the Mac agent have unit tests but little real-world mileage.
- There is no multi-user support, and none is planned.

## Documentation

- [Documentation index](docs/README.md)
- [Install](docs/install.md) · [Getting started](docs/getting-started.md) · [Configuration](docs/configuration.md) · [Features](docs/features.md) · [Time tracking setup](docs/TRACKING.md)
- [Architecture](docs/architecture.md) · [Privacy and security](docs/privacy-and-security.md) · [Deployment](docs/DEPLOY.md)
- [Development](docs/development.md) · [FAQ and troubleshooting](docs/faq.md)

## Development

```bash
npm test            # vitest with in-process Postgres (PGlite); no Docker needed
npm run typecheck   # server packages + web app
npm run web:build   # build the dashboard
npm run preview     # dashboard on demo data (after web:build)
npm run db:generate # after editing packages/core/src/db/schema.ts
npm run eval        # LLM eval scenarios against the real agent (costs ~$0.55–1.50; needs Claude credentials, or add -- --dashboard-config to use the AI settings saved in the dashboard)
```

To work on the UI, set `PUBLIC_URL=http://localhost:5173` and run `npm run web:dev` next to `npm run dev`. See [docs/development.md](docs/development.md).

```
packages/core     schema + migrations, domain services, planning (slots, recurrence, scheduler), detectors
packages/brain    agent + tools, rituals, proactive observer, decider, reflection, prompts, providers
apps/server       Telegram + WhatsApp channels, HTTP API + auth, MCP, ingest, connectors, pg-boss jobs
apps/web          dashboard (Vite + React + Tailwind)
apps/mac-agent    runs on your Mac (launchd): ActivityWatch + Screen Time → 15-minute totals
evals             scenario/check/judge harness for the agent (`npm run eval`)
infra/ scripts/   Docker, Caddy, setup from source, backups, demo preview
install.sh        one-line installer (prebuilt image); deploy/compose.yml for any Docker host
```

## Contributing

Issues and pull requests are welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md) first; it covers setup, the checks that must pass and the architecture rules. Report security problems privately as described in [SECURITY.md](SECURITY.md). This project follows the [Contributor Covenant](CODE_OF_CONDUCT.md).

## License

[Apache License 2.0](LICENSE). See [NOTICE](NOTICE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for code adapted from other projects.
