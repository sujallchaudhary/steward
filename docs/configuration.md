# Configuration

Steward has three layers of configuration:

1. **Bootstrap variables** in `.env`: what the server needs before the dashboard exists (database, secret, public URL, port).
2. **Dashboard settings** under Connectors and Settings → AI spending limits: credentials and integrations. They're stored encrypted with `APP_SECRET` in the `integrations` table and apply without a restart.
3. **Your profile** under Settings: rhythm, interruptions and timetable overrides, stored in the `profile` row.

**Precedence for dashboard settings:** an environment variable with the field's name wins. The dashboard then shows that field as "set by `<VAR>`" and read-only. This is useful for infrastructure-as-code; otherwise leave the variables unset and use the dashboard.

Secret fields are write-only: the dashboard can set or clear them but never reads them back, and changes are logged by field name only.

The source of truth is `SECTIONS` in [`apps/server/src/config.ts`](../apps/server/src/config.ts) and [`.env.example`](../.env.example).

## Bootstrap variables (`.env`)

The installer (`~/steward/.env`, see [install.md](install.md#environment)) and `./scripts/setup.sh` write these for you. Only `APP_SECRET` and `DATABASE_URL` are strictly required when running without Docker.

| Variable | Default | Notes |
|---|---|---|
| `APP_SECRET` | (none, required) | At least 32 characters (`openssl rand -base64 32`). Encrypts dashboard credentials and signs sessions. **Never change it** on an existing install: saved credentials can't be decrypted without it. |
| `DATABASE_URL` | (required) | Postgres 16 with pgvector. Docker Compose sets it for the server container from `POSTGRES_PASSWORD`. |
| `POSTGRES_PASSWORD` | `steward` in compose | Used by Docker Compose for both Postgres and the server. `setup.sh` generates a random one. |
| `PUBLIC_URL` | unset (detected) | Optional. Steward uses the address you open the dashboard at (from the browser's `Origin`, or `X-Forwarded-Proto`/`X-Forwarded-Host`/`Host` behind a proxy) for OAuth redirects, and the address you last used for sign-in links sent in chat. Set it only to fix one address; it then locks Settings → General → Public address. A `localhost` value (older installs wrote one) is only a fallback and doesn't lock anything. |
| `PORT` | `8080` | Port the server listens on inside its container or process. |
| `LOG_LEVEL` | `info` | `trace`, `debug`, `info`, `warn`, `error`. |
| `STEWARD_MODE` | `local` | Written by `setup.sh`: `local` or `cloud`. |
| `DOMAIN` | | Cloud mode: the domain Caddy gets a certificate for. |
| `STEWARD_BIND` | `127.0.0.1` | Local mode: `0.0.0.0` makes the dashboard reachable from other devices on your network. |
| `STEWARD_PORT` | `8080` | Local mode: host port for the dashboard. |
| `STEWARD_IMAGE` | `steward:local` | Prebuilt image to run instead of building (used by the optional CI/CD deploy). |
| `POSTGRES_PORT` | `5432` | Source checkout: host port for Postgres (on this machine only). The installer doesn't publish Postgres. |
| `STEWARD_VERSION` | `latest` | Installer: the image tag to run (`v0.2.0`, `0.2`, `latest`). |
| `BACKUP_AGE_RECIPIENT` | | An [age](https://github.com/FiloSottile/age) public key; `scripts/backup.sh` encrypts backups with it. |
| `BACKUP_RCLONE_REMOTE` | | An [rclone](https://rclone.org) remote to copy backups to. |
| `BACKUP_KEEP_DAYS` | `14` | How long `scripts/backup.sh` keeps local backups. |

## Dashboard settings and their environment overrides

### Public address (Settings → General → Public address)

| Field | Env override | Notes |
|---|---|---|
| Public address (optional) | `PUBLIC_URL` | Leave empty. Steward detects its address from the browser, including a domain behind your own reverse proxy, and remembers the one you last used (from signed-in requests only) for links sent in chat. Set it (`https://steward.example.com`, no path) to use one address everywhere. The card shows what's detected now and what was used last. A `localhost` `PUBLIC_URL` doesn't lock it. |

### Telegram (Connectors → Telegram)

| Field | Env override | Notes |
|---|---|---|
| Bot token | `TELEGRAM_BOT_TOKEN` | From @BotFather. Secret. |
| Linked chat | `TELEGRAM_ALLOWED_CHAT_ID` | Not a form field: set by the **Link Telegram** flow (single-use code). Setting the variable locks the chat and hides "Unlink chat". |

### AI models (Connectors → Models)

Models are set up as **connections**, not a form: pick a provider, paste its key (or a server address), and choose a model. Every provider's models and prices are bundled (`packages/brain/src/catalog/models.json`, generated from pi-ai's data by `node scripts/update-model-catalog.mjs`), so there are no price fields to fill in. Several connections can exist; one **selection** is active: a main model (chat, plans, reviews) and a fast model (classification, heartbeat, trust checks, decisions), both from the same connection.

- **Providers**: Anthropic (Claude), OpenAI, ChatGPT (your Plus/Pro plan; sign-in, no key), Google Gemini, OpenRouter, Amazon Bedrock, Groq, DeepSeek, Mistral, xAI, Together AI, Fireworks AI, Cerebras, Moonshot AI, Z.AI, MiniMax, NVIDIA, Hugging Face, Vercel AI Gateway, Google Vertex AI, Azure OpenAI, Cloudflare Workers AI, Cloudflare AI Gateway, Baseten, Ollama and any OpenAI-compatible server. The Claude API runs through the Claude SDK with prompt caching; the rest run through the Vercel AI SDK.
- **Amazon Bedrock**: a region and one long-term **Bedrock API key** (Bedrock console → API keys; short-term keys expire within hours). Every Bedrock chat model is offered with its price: Claude, OpenAI GPT-OSS, Meta Llama, Amazon Nova, Mistral, DeepSeek, Qwen, Kimi, MiniMax, NVIDIA Nemotron and more, including the cross-region inference profiles (`global.`, `us.`, `eu.`, `apac.`, `jp.`…, priced separately; profiles can route requests to other regions). When the main and fast models are both Claude, Steward calls them through the Claude SDK (prompt caching, effort); any other choice runs both through Bedrock's Converse API (Vercel AI SDK). Photos go to models that take images. The check includes a tool, so a model without tool use is flagged right away with Bedrock's reason. Connecting lists your account's models from Bedrock's control plane with the same key (`ListFoundationModels`, `ListInferenceProfiles`); a key allowed to call models but not to list them gets the bundled list. Connections migrated from the old settings keep working with their access keys, profile or the server's AWS role.
- **Model lists**: when the provider's API lists models (Anthropic, OpenAI, Gemini, OpenRouter with its prices, Amazon Bedrock, Groq, DeepSeek, Mistral, xAI, Together, Fireworks, Cerebras, Moonshot, NVIDIA, Ollama, OpenAI-compatible), connecting loads your account's list and merges it with the bundled prices; **Reload models** refreshes it (a failed reload keeps the saved list). Other providers use the bundled catalog.
- **Key hints**: a key that clearly belongs to another provider (`sk-ant-`, `sk-or-`, `gsk_`, `AIza`, `xai-`, `hf_`…) is refused with a hint before anything is sent.
- **The check**: selecting a model sends it one tiny request (up to 20 s). The provider's own reason is shown on failure (secrets removed). If it fails, Steward tries the connection's smaller model and offers to switch to it. A 429 for a rate limit or capacity isn't a failure; a 429 for a used-up quota or billing limit is. A rejected key (401) shows "Reconnect". The selection is checked again at every start, without blocking it.
- **Prices**: every call is priced from the account list or the catalog. Only Ollama and OpenAI-compatible connections take a custom price (for models no list knows); hosted models nobody prices are counted at Opus rates so the spending cap never under-counts.
- **Decisions**: the yes/no checks before background work use Nace Drex when a Nace key is set (`auto`), or any model you choose from any connection (Groq, Gemini Flash-Lite, GPT mini, Haiku, a local model…). Only anonymous features are sent, whichever model decides.

Environment variables still work and appear as connections marked "server settings" (read-only):

| Variable | Notes |
|---|---|
| `STEWARD_PROVIDER` | Any provider id above (`anthropic`, `bedrock`, `openai`, `google`, `groq`, `ollama`, `openai-compatible`…). Defines the server-managed connection and fixes the selection to it. |
| `STEWARD_PROVIDER_API_KEY` / `STEWARD_PROVIDER_BASE_URL` | Its key / server address (non-Claude providers). |
| `STEWARD_MODEL` / `STEWARD_FAST_MODEL` | Main / fast model of that connection (non-Claude providers, and any Bedrock model, e.g. `openai.gpt-oss-120b-1:0`). |
| `STEWARD_CHAT_MODEL` | Locks the chat (main) model on Claude connections. |
| `STEWARD_INPUT_PRICE_PER_M` / `STEWARD_OUTPUT_PRICE_PER_M` | Custom price for an unknown model on an env-defined Ollama / OpenAI-compatible connection. |
| `ANTHROPIC_API_KEY` (or `ANTHROPIC_AUTH_TOKEN`), `OPENAI_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY`, `OPENROUTER_API_KEY`, `GROQ_API_KEY`, `DEEPSEEK_API_KEY`, `MISTRAL_API_KEY`, `XAI_API_KEY`, `TOGETHER_API_KEY`, `FIREWORKS_API_KEY`, `CEREBRAS_API_KEY`, `MOONSHOT_API_KEY`, `ZAI_API_KEY`, `MINIMAX_API_KEY`, `NVIDIA_API_KEY`, `HF_TOKEN`, `AI_GATEWAY_API_KEY`, `GOOGLE_CLOUD_API_KEY`, `BASETEN_API_KEY` | Each adds a connection for that provider. |
| `AWS_REGION` + `AWS_BEARER_TOKEN_BEDROCK` | Amazon Bedrock with a long-term Bedrock API key. (Older setups with `STEWARD_PROVIDER=bedrock` and AWS access keys or a profile keep working.) |

#### ChatGPT plan (Connectors → Models → ChatGPT)

Uses your ChatGPT Plus or Pro plan instead of an API key ([OpenAI's docs](https://developers.openai.com/siwc/token-sharing-open-source)). There is nothing to put in `.env` and no environment variable for it: the connection is created by signing in.

1. Connectors → Models → **Add connection** → **ChatGPT (your plan)** → **Continue with ChatGPT**. A tab opens at `auth.openai.com`.
2. Sign in with the ChatGPT account whose plan you want to use and approve **Steward**, including plan usage. (First time only: ChatGPT registers this Steward install as its own app; you may rename it.)
3. Your browser ends on `http://127.0.0.1:1455/auth/callback?code=…&state=…&client_id=…`, which doesn't load. Copy the **whole address** and paste it into Steward, then **Finish sign-in** (within 15 minutes; each address works once).
4. Steward lists your account's models and selects the first one as main and a small one as quick work; choose others if you like.

- **Same computer**: when the dashboard address is `localhost` / `127.0.0.1`, Steward also listens on `127.0.0.1:1455` (only while a sign-in is pending, at most 15 minutes, only if the port is free), so step 3 happens by itself. In Docker the port isn't published, so paste as usual.
- **Alternative (OpenAI's self-hosted VM guide)**: sign in with a desktop tool that supports Sign in with ChatGPT on your own computer and copy its credential file to the server over SSH ([self-hosted VMs](https://developers.openai.com/siwc/token-sharing-open-source/self-hosted-vms)). Steward doesn't import such files today; the paste flow above does the same without copying secrets around.
- **What's stored**: a random host id for this install (`urn:uuid:…`) and the client id ChatGPT issued to it (in the `chatgpt` integration row), plus the access, refresh and ID tokens, granted scopes and expiry, encrypted with `APP_SECRET` in the connection. Tokens are never returned by the API or written to logs. Signing out or removing the connection revokes the refresh token at OpenAI and keeps the host and client id for the next sign-in. If OpenAI doesn't confirm the revocation, Steward says so; you can disconnect Steward in ChatGPT Settings.
- **Requests**: `POST https://api.openai.com/v1/responses` with your access token, always `store: false` and streamed, the full history each time (no server-side state), and without fields the plan route doesn't accept (temperature, max output tokens…). Models come from `GET /v1/models` (those marked for listing). Only `auth.openai.com` and `api.openai.com` are contacted.
- **Cost and limits**: recorded at $0 with their tokens (Usage shows a **Manage usage** link), so the daily spending cap doesn't limit plan usage; your plan's limits and any limit you set for Steward in [ChatGPT Settings → Usage](https://chatgpt.com/settings/usage) do. At a usage limit, chat shows **Usage limit reached · Manage usage**, a dashboard alert appears, and background work and task runs on the plan pause until a request succeeds again (your next message, or **Check again** on Models). No automatic fallback to another provider.
- **Errors**: not eligible (account, workspace or region) → explained, no retries; temporarily unavailable → sign-in kept, try again later; ChatGPT no longer accepts the sign-in → **Sign in again**; a request part the plan route doesn't support → Steward drops that part and retries once.
- **Who may use it**: run it for yourself. Offering Steward with ChatGPT plan usage as a hosted service for other people needs OpenAI's approval ([interest form](https://openai.com/form/sign-in-with-chatgpt-interest/)).

Upgrading: on first start the old **AI model** settings (provider, keys, model ids, images) and the chat model become one connection plus the same selection, so nothing changes for you. A Claude API key saved next to another provider becomes its own connection (used for web research when Exa and Firecrawl aren't connected). Manual prices are kept only for models the catalog doesn't know.

### Semantic memory (Connectors → Semantic memory)

The **Embedding model** card lists every provider and model Steward knows (catalog: `packages/brain/src/catalog/embeddings.ts`, prices checked 2026-12-20) with its price per million tokens, vector size and notes. Pick one and Save; keys go in **Configuration** below it. A key field left empty uses the key of your model connection for that provider (for example your OpenAI connection), when there is one.

| Field | Env override | Notes |
|---|---|---|
| Embeddings | `EMBEDDINGS_PROVIDER` | `auto` (default: Titan when the chat runs on Bedrock, Voyage if a Voyage key is set, else off), `voyage`, `openai`, `google` (Gemini), `mistral`, `cohere`, `jina`, `bedrock` (Titan v2 or Cohere on Bedrock), `fireworks`, `ollama`, `openai-compatible` (your own server: LM Studio, vLLM, LocalAI, TEI…), `off` (keyword search only). |
| Embedding model | `EMBEDDINGS_MODEL` | A catalog model id; empty = the provider's default (`voyage-3.5-lite`, `text-embedding-3-small`, `gemini-embedding-001`, `codestral-embed`, `embed-v4.0`, `jina-embeddings-v5-text-nano`, `amazon.titan-embed-text-v2:0`, `nomic-ai/nomic-embed-text-v1.5`, `nomic-embed-text`). Any id for Ollama / your own server. |
| Voyage API key | `VOYAGE_API_KEY` | Secret. |
| OpenAI / Gemini / Mistral / Cohere / Jina / Fireworks API key | `EMBEDDINGS_OPENAI_API_KEY`, `EMBEDDINGS_GOOGLE_API_KEY`, `EMBEDDINGS_MISTRAL_API_KEY`, `EMBEDDINGS_COHERE_API_KEY`, `EMBEDDINGS_JINA_API_KEY`, `EMBEDDINGS_FIREWORKS_API_KEY` | Secrets. Empty = the matching model connection's key. |
| API key (your own server) | `EMBEDDINGS_API_KEY` | Optional. |
| Server URL | `EMBEDDINGS_BASE_URL` | Ollama / your own server; must serve `/embeddings`. Ollama: `http://localhost:11434/v1` (from Docker `http://host.docker.internal:11434/v1`). |
| AWS region | `EMBEDDINGS_AWS_REGION` | Bedrock; defaults to the AI model's region. Credentials come from Connectors → AI model, or the server's AWS profile / instance role. |
| Price override (USD / million tokens) | `EMBEDDINGS_PRICE_PER_M` | Empty = catalog price. Set it for a model outside the catalog. |

Vectors: models that can output 512 dimensions (a size parameter, or Matryoshka truncation for Ollama models such as `nomic-embed-text`) store 512; fixed-size models (`mistral-embed`, `bge-m3`, Cohere v3…) keep their own size in a separate column. Each vector records its model, so switching never mixes them: the new model re-indexes in the background (progress on the card) and search uses keywords plus whatever is indexed until it's done. Indexing counts against the background allowance (usage route `embeddings`); searches count toward the daily cap (`embeddings_query`), and past it recall uses keywords only.

### Google Calendar (Connectors → Google Calendar)

Releases with the built-in Google client need nothing here: press **Sign in with Google**. If the dashboard is open on the same machine as Steward (`http://localhost:…`), Google sends you straight back. From another device or a domain, Google's last page (`http://127.0.0.1:…/connectors/google/callback?…`) won't load: that's expected. Copy its whole address into the **Paste the address from your browser** box on the card. The sign-in uses PKCE and a single-use state that expires after 15 minutes.

Optional, under **Advanced: use your own Google Cloud client** (required when the build has no built-in client):

| Field | Env override | Notes |
|---|---|---|
| OAuth client ID | `GOOGLE_CLIENT_ID` | Google Cloud console → Credentials → OAuth client (Web application). Ends in `.apps.googleusercontent.com`. |
| OAuth client secret | `GOOGLE_CLIENT_SECRET` | Secret. |

With your own client, register the redirect URI shown on the card (`<the address you open Steward at>/connectors/google/callback`, or `<PUBLIC_URL>/…` when an address is fixed) and publish the OAuth consent screen ("In production"), or Google expires refresh tokens after 7 days. Your own client wins over the built-in one; a sign-in is tied to the client that made it, so switching between them asks you to sign in again. Sign-in requests read-only access to Calendar and YouTube; **Enable time-blocking** asks separately for permission to write events. After connecting, **Choose calendars** picks which calendars count.

`STEWARD_GOOGLE_SHARED_CLIENT_ID` / `STEWARD_GOOGLE_SHARED_CLIENT_SECRET` override the built-in client (for maintainers testing a build; see [google-oauth-setup.md](google-oauth-setup.md)).

### YouTube Learn Later (Connectors → YouTube Learn Later)

| Field | Env override | Notes |
|---|---|---|
| Playlist link | `STEWARD_YOUTUBE_PLAYLIST` | Optional. A public or unlisted playlist link (or id). Read from YouTube's RSS feed every 30 minutes with no sign-in; the feed lists the newest 15 videos. Watch Later and Liked videos are private and can't be used. |

Without a link, Steward uses the playlist named "Learn Later" in the signed-in Google account (it can be private). Up to 20 new videos are added per check. Lengths come from the YouTube API when you're signed in with Google; otherwise they're unknown until estimated.

### WhatsApp (Connectors → WhatsApp)

| Field | Env override | Notes |
|---|---|---|
| WhatsApp | `WHATSAPP_ENABLED` | `off` (default) or `on`. |
| Your number | `WHATSAPP_OWNER_NUMBER` | Your primary number with country code; the only number Steward answers. Required when on. |
| Send briefs, nudges and reviews to | `STEWARD_PROACTIVE_CHANNEL` | `auto` (default: WhatsApp when connected, else Telegram), `whatsapp` (falls back to Telegram if WhatsApp is down), `telegram`, `both`. |

The linked spare number itself is set by the **Link spare number** flow, not a field.

### Voice notes (Connectors → Voice notes)

The **Transcription model** card lists every provider and model (catalog: `packages/brain/src/catalog/transcription.ts`, prices per audio minute checked 2026-12-20). Pick one and Save; keys go in **Configuration**. A key left empty uses the matching model connection's key.

| Field | Env override | Notes |
|---|---|---|
| Voice notes | `STEWARD_VOICE_PROVIDER` | `off` (default), `openai`, `groq`, `deepgram`, `elevenlabs`, `mistral` (Voxtral), `google` (Gemini), `assemblyai`, `openai-compatible` (your own server, e.g. Speaches or LocalAI). |
| API key | `STEWARD_VOICE_API_KEY` | Secret, for OpenAI, Groq or your own server. OpenAI also falls back to `OPENAI_API_KEY`; local servers usually need none. |
| Deepgram / ElevenLabs / Mistral / Gemini / AssemblyAI API key | `STEWARD_VOICE_DEEPGRAM_API_KEY`, `STEWARD_VOICE_ELEVENLABS_API_KEY`, `STEWARD_VOICE_MISTRAL_API_KEY`, `STEWARD_VOICE_GOOGLE_API_KEY`, `STEWARD_VOICE_ASSEMBLYAI_API_KEY` | Secrets. |
| Server URL | `STEWARD_VOICE_BASE_URL` | Your own server only; must serve `/audio/transcriptions`. From Docker, e.g. `http://host.docker.internal:8000/v1`. |
| Transcription model | `STEWARD_VOICE_MODEL` | Defaults: `gpt-transcribe` (OpenAI; `whisper-1` and `gpt-4o-*-transcribe` shut down 2027-02-26), `whisper-large-v3-turbo` (Groq), `nova-3`, `scribe_v3`, `voxtral-mini-transcribe-3`, `gemini-3.5-flash-lite`, `universal-2`. |
| Language | `STEWARD_VOICE_LANGUAGE` | Optional 2–3 letter code (`en`, `hi`); auto-detect if empty. |
| Price override (USD per audio minute) | `STEWARD_VOICE_PRICE_PER_MIN` | Empty = catalog price (Groq bills at least 10 s). 0 for your own server. |

### Nace (Connectors → Nace)

| Field | Env override | Notes |
|---|---|---|
| Nace API key | `NACE_API_KEY` | Secret, `nace_sk_…`. Optional fast decider for "is this nudge worth sending now?"; without it Steward uses the fast Claude model. Only anonymous features are sent. |

### Exa and Firecrawl (Connectors → Exa / Firecrawl)

Optional web data for chat: `web_search` (Exa) and `read_link` (Firecrawl). Learning recommendations search with Exa, or with Firecrawl's search when Exa isn't connected, on any AI provider.

| Field | Env override | Notes |
|---|---|---|
| Exa API key | `EXA_API_KEY` | Secret. From dashboard.exa.ai/api-keys. Each search is about $0.008 (Exa's reported cost is recorded). |
| Firecrawl API key | `FIRECRAWL_API_KEY` | Secret, `fc-…` for Firecrawl's cloud (firecrawl.dev/app/api-keys). A self-hosted Firecrawl may not need one. |
| Firecrawl server | `FIRECRAWL_API_URL` | Default `https://api.firecrawl.dev`; point it at your self-hosted Firecrawl to keep page reads on your own infrastructure. |
| Estimated cost per page (USD) | `FIRECRAWL_PRICE_PER_PAGE_USD` | Default 0.002 (one page = one credit; a search is billed at Firecrawl's reported credits, else 2 per 10 results). Set 0 for a self-hosted server. |

Both count toward the daily AI spend cap (usage route `web`), and both stop for the day once it's reached.

### Connected apps (Connectors → Connected apps)

Connections are managed in the dashboard (table `mcp_connections`); secrets are encrypted and never returned.

| Field | Env override | Notes |
|---|---|---|
| App tools sent up front | `STEWARD_MCP_MAX_TOOLS` | Default 0 (0–100): app tools sent with every chat message when deferred tools are off. At 0 every app tool loads on demand through `app_tools_search` / `app_call`, keeping the tool list fixed for prompt caching. |
| App events (experimental) | `STEWARD_MCP_EVENTS` | `off`/`on`: enables the signed webhook receiver at `/mcp-events/<connection id>`. Subscribing waits on MCP SDK support. |

"Local network allowed" on a connection skips the public-address check (for MCP servers on your own network).

### Images (Connectors → AI model)

`STEWARD_MODEL_IMAGES` (`on`/`off`, shown for non-Claude providers): set `off` for a text-only model so Steward explains instead of failing on photos.

### AI spending limits (Settings → AI spending limits)

| Field | Env override | Default | Notes |
|---|---|---|---|
| Daily AI spend cap (USD) | `DAILY_LLM_BUDGET_USD` | 2 | 0.1–100. Model replies pause for the rest of the day once estimated spend reaches it; shortcuts keep working. |
| Background work allowance (USD) | `PROACTIVE_DAILY_BUDGET_USD` | 0.5 | Part of the daily cap that briefs, nudges and other background work may use. Can't exceed the daily cap. |

You can also change these from chat ("raise my daily cap to $3"); Steward requires your exact words for that.

### Update checks (Settings → Updates)

| Field | Env override | Default | Notes |
|---|---|---|---|
| Check for new versions | `STEWARD_UPDATE_CHECK` | on | Once a day, asks `api.github.com/repos/<repo>/releases/latest` for the newest release (no account, nothing about you sent). `off` = no calls to GitHub at all. `STEWARD_UPDATE_REPO` (env only) points forks at their own releases. Automatic updates themselves run on the host: see [install.md → Updates](install.md#updates). |

### Devices and MCP clients (Connectors → Mac, iPhone, MCP)

These aren't settings but tokens: **Add Mac**, **Add iPhone** and **Add client** create a revocable token (shown once, stored hashed). MCP tokens are read-only or read & write. See [TRACKING.md](TRACKING.md) and [features.md](features.md#mcp-server).

## Your profile (Settings)

| Setting | Default | What it does |
|---|---|---|
| Timezone | `UTC` | IANA name, e.g. `Europe/Berlin`. Rituals, the timetable and dates use it. The Today page offers your browser's zone if they differ. |
| Week starts on | Monday | Weekly review and metrics. |
| Usually wake up / sleep | 07:30 / 23:30 | Waking hours for the timetable and free-time search; the default energy curve before Steward has tracking data. |
| Morning brief | 08:00 | Scheduled brief time (an iPhone wake signal between 04:30 and 12:00 can trigger it earlier). |
| Evening check-out | 21:30 | |
| Weekly review day / time | Sunday 18:00 | |
| Discovery digest day / time | Saturday 10:00 | |
| Quiet hours | 22:30–08:00 | Nothing routine is sent in between; only urgent, high-impact items can get through. |
| Unprompted messages per day | 3 | The daily interruption budget. Urgent, high-impact items can exceed it. |
| Lunch starts / lunch length / work ends | learned | Timetable overrides. Empty means "learn it" (from calendar lunches, tracked activity and focus sessions); the page shows what was learned. |
| Reviews per day (Spaced recall) | 10 | At most this many recall reviews a day, weakest cards first. |
| Target recall (Spaced recall) | 90% | What FSRS aims for, 80–97%. Higher means more reviews. |
| Working hours (per weekday) | learned | Hours per weekday for priorities, due items and the queue (`workHours`, keyed `MO`..`SU`, e.g. `{"FR": {"start": "09:00", "end": "15:00"}, "SA": null}`). Off (`null`) = no work that day; Learned = wake time to the learned end of day. Learning and habits ignore it. |
| Free after meetings | 10 min | Minutes kept clear after each calendar event (`postMeetingBufferMin`, 0–60; the margin is never under 5). |
| Reflective check-ins | on | Gated heartbeat (`reflectiveCheckins`) and its max per day (`maxBeatsPerDay`, 1–6, default 6). The watch list is managed in the same card; both can also be changed in chat. |
| Meeting prep | 30 min | Minutes before a meeting with other people that the brief is sent (`meetingPrepMinutes`, 0 = off), and whether to add web highlights about their company when Exa is connected (`meetingPrepWeb`, default on; usage route `web_background`). |
| Manual of Me | empty | Longer prose about how you work, mostly written during onboarding. In every conversation. |

Ritual time changes take effect within 15 minutes. Muted nudge types are managed from chat ("stop sending these") and on the Weekly review page.

## Advanced and developer variables

These aren't dashboard fields.

| Variable | Used by | Notes |
|---|---|---|
| `STEWARD_CHAT_MODEL` | Connectors → Claude → Chat model | Claude model for chat (default `claude-opus-5-5`; `claude-sonnet-5-5` and `claude-haiku-5-5` are the Balanced and Economy tiers). Editable in the dashboard; the env var locks it. Ignored on non-Claude providers. Switching starts a fresh prompt cache. |
| `STEWARD_DEFER_TOOLS` | Connectors → Claude → Chat model | `off` (default) / `on`: load ~46 rarely used tools on demand through Claude's tool search, keeping 26 everyday tools loaded. Claude API only. Keep it only if `npm run eval -- --defer-tools` holds the pass rate and cost per message drops. |
| `STEWARD_HEARTBEAT_MODEL` | `models.ts` | Model for reflective check-ins (default `claude-haiku-5-5`, fast tier; non-Claude providers use their fast model). Counts against the background allowance. |
| `STEWARD_PLAN_MODEL`, `STEWARD_REVIEW_MODEL`, `STEWARD_OBSERVE_MODEL`, `STEWARD_CLASSIFY_MODEL` | `packages/brain/src/models.ts` | Override the Claude model per route (defaults: `claude-opus-5-5` for chat, plans, reviews and the observer; `claude-haiku-5-5` for classification). Read at startup. Unknown models are priced as Opus for the spend estimate. |
| `ANTHROPIC_AUTH_TOKEN` | Claude client | Alternative to an API key, read by the Anthropic SDK. Locally, `ant auth login` also works without any variable. |
| `OPENAI_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY` | AI SDK providers | Fallbacks when no key is entered in the dashboard. |
| `PREVIEW_LIVE`, `PREVIEW_BUDGET_USD`, `PREVIEW_TZ` | `npm run preview` | Force live mode, set the demo's daily budget (default 1), set the demo time zone. |
| `EVAL_JUDGE_MODEL` | `npm run eval` | Judge model (default `claude-haiku-5-5`). |
| `RESTORE_YES` | `scripts/restore.sh` | `1` skips the confirmation prompt. |
