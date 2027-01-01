# Getting started

This guide takes you from nothing to a Steward you can talk to from your phone. For running on a server, phone access to the dashboard, updates and backups, see [DEPLOY.md](DEPLOY.md).

## 1. Try the demo first (optional)

Needs Node 24 (`node --version`).

```bash
git clone <this repo> steward && cd steward
npm install && npm run web:build && npm run preview
```

The preview prints several one-time sign-in links (one per page; default port 8787, change it with `PORT=…`). It uses an in-memory Postgres (PGlite) and fictional demo data, so nothing is installed or saved. Without credentials it runs in **scripted mode**: activity and nudges play out on their own, but the chat can't think. With `ANTHROPIC_API_KEY=sk-ant-… npm run preview` (or `STEWARD_PROVIDER=bedrock AWS_REGION=…`) the real agent, rituals and proactive observer run on the demo data with a $1/day budget (`PREVIEW_BUDGET_USD`). Proactive messages that would go to Telegram appear in the dashboard conversation instead.

## 2. Install on your computer

Requirements: [Docker](https://docs.docker.com/get-docker/) (Docker Desktop on macOS and Windows; on Windows run the command in WSL).

```sh
curl -fsSL https://raw.githubusercontent.com/sujallchaudhary/steward/main/install.sh | sh
```

The installer:
1. checks Docker and creates `~/steward` with a `.env` holding a fresh `APP_SECRET` and database password,
2. pulls the image and starts Postgres and the server (`http://localhost:8080`, reachable only from this computer by default),
3. waits until it's healthy and prints a **one-time sign-in link** (valid for 1 hour).

Re-running it is safe: it updates Steward and keeps your `.env` and data. Save `APP_SECRET` somewhere safe (a password manager): every credential you enter in the dashboard is encrypted with it. Options (another port or folder, a pinned version, HTTPS on a server): [install.md](install.md). Building from source instead: `git clone https://github.com/sujallchaudhary/steward.git && cd steward && ./scripts/setup.sh`.

## 3. Sign in and follow Get started

Open the link the installer printed. Your browser gets an HttpOnly session cookie. To get a new link later:

- in Telegram or WhatsApp, send `/login` (link valid for 10 minutes), or
- on the machine running Steward: `~/steward/steward login-link` (installer) or `npm run login-link` (source checkout).

A fresh install opens **Get started** (also under ⌘K): your name and time zone (taken from your browser), an AI model with *Test connection*, Telegram or WhatsApp, and optional extras. Each step uses the same forms as Connectors, so you can skip one and finish it there later. The sections below explain each step in detail.

## 4. Connect an AI provider

**Connectors → AI model → Settings.**

- **Claude API** (recommended): paste a key from the Claude Console (`sk-ant-…`).
- **Amazon Bedrock**: choose it, pick your region and paste a long-term Bedrock API key (Bedrock console → API keys). Then choose any Bedrock model: Claude, GPT-OSS, Llama, Nova, Mistral, DeepSeek and more.
- **OpenAI, Google Gemini, OpenRouter, Ollama or another OpenAI-compatible API**: enter the main model id, an optional fast model, the API key (not needed for Ollama), the base URL where needed, and the price per million tokens so the spending cap works (0 for local models). From Docker, Ollama on the host is `http://host.docker.internal:11434/v1`.

Press **Test connection**: it sends one tiny request. Every field is described in [configuration.md](configuration.md#ai-model-connectors--ai-model).

## 5. Connect a chat app

You can use Telegram, WhatsApp, both, or only the dashboard.

### Telegram (recommended)
1. In Telegram, talk to **@BotFather**, send `/newbot`, and copy the token.
2. **Connectors → Telegram → Settings:** paste the token and save. The bot starts without a restart.
3. Press **Link Telegram**, then **Open Telegram and press Start**. Or send `/link <code>` to your bot; the code works once, for 15 minutes.

From then on the bot answers only that chat (messages and button presses). Steward polls Telegram for messages, so no ports need opening.

### WhatsApp (unofficial, spare number only)
Steward can run as a **linked device** (like WhatsApp Web) on a **second number** that you message from your own number. This uses the unofficial [Baileys](https://github.com/WhiskeySockets/Baileys) client; WhatsApp's terms don't allow unofficial clients and numbers that run bots can be banned, so **never link your main number**. See [privacy-and-security.md](privacy-and-security.md#whatsapp-is-unofficial).

1. **Connectors → WhatsApp → Settings:** turn it on, enter *your* primary number with country code (the only number Steward will answer), and choose where briefs and nudges go.
2. Press **Link spare number** and scan the QR code with the spare phone (WhatsApp → Settings → Linked devices → Link a device), or tick "use a pairing code" and enter the code on that phone.
3. Message the spare number from your phone. Buttons arrive as numbered options: reply `1`, `2` or `3`.

"Unlink number" logs Steward out. The session is stored encrypted in Postgres.

## 6. Optional connections

| Connector | What it adds | Where |
|---|---|---|
| Voice notes | Send voice notes on Telegram or WhatsApp | Connectors → Voice notes: OpenAI, Groq, or your own OpenAI-compatible transcription server |
| Google Calendar | Agenda, free time, approval-gated event changes | Connectors → Google Calendar → **Sign in with Google**. From another device, paste the address Google's last (unloading) page ends on into the card. Builds without the built-in client, or if you prefer: your own OAuth client (Web application) under Advanced. **Enable time-blocking** grants write access separately |
| YouTube Learn Later | New videos in your playlist land in your learning backlog | A playlist named "Learn Later" in the signed-in Google account, or paste a public/unlisted playlist link on the card (no sign-in) |
| Semantic memory | Recall by meaning, not just keywords | Connectors → Semantic memory: Amazon Titan (Bedrock) or Voyage AI |
| Nace | Cheap yes/no screening before background work | Connectors → Nace (only anonymous features are sent) |
| MCP | Query Steward from Claude Code or Claude Desktop | Connectors → Claude Code & Claude Desktop: create a read-only or read & write token |
| Mac and iPhone | Passive time tracking | Connectors → Mac / iPhone, then follow [TRACKING.md](TRACKING.md) |

Under **Settings** you can also set your daily rhythm, quiet hours, the number of unprompted messages per day, timetable overrides, and the AI spending limits.

## 7. Say hi

Send any message. On a fresh install Steward runs a short onboarding over a few messages: your goals, routines, wake and sleep times, and when not to bother you. Answers become goals, settings and the **Manual of Me** (Settings → Manual of Me, editable any time).

Then just talk to it:
- "Remind me to send the invoice Thursday"
- "I told Priya I'd review her deck by Friday"
- "Lost the morning, replan"
- "Pin gym at 6pm"
- Share any link to save it for learning.

Telegram shortcuts: `/today` · `/free 45 low` · `/plan` (morning brief now) · `/checkout` · `/review` · `/focus 90m` · `/break 2h` · `/back` · `/pause` · `/tasks` · `/learn` · `/digest` · `/quiz` · `/login` · `/help`. WhatsApp supports `/plan`, `/checkout`, `/review`, `/digest`, `/quiz`, `/login` and `/help`; everything else is plain conversation on both.

Not sure what to say? Send `/help` (in Telegram, WhatsApp or the dashboard chat) for an overview, or `/help plan`, `/help learn`, `/help memory`, `/help calendar`, `/help track`, `/help voice` or `/help system` for examples in one area. Help is answered instantly and costs nothing.

## Next steps
- [Features](features.md): what Steward does on its own and why.
- [TRACKING.md](TRACKING.md): set up the Mac agent and iPhone Shortcuts.
- [DEPLOY.md](DEPLOY.md): reach the dashboard from your phone, move to a server, back up.
