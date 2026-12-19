# Privacy and security

Steward holds a lot about one person: tasks, promises, goals, how they spend their time, what they're learning, and memories about their life. This page describes what leaves your machine, the guardrails, and the threats Steward is and isn't designed against. To report a vulnerability, see [SECURITY.md](../SECURITY.md).

## What leaves your machine

Steward has no telemetry and no "phone home". Your data lives in your own Postgres. Data leaves only to services you configure:

| Destination | What is sent | When |
|---|---|---|
| Your AI provider (Anthropic, Amazon Bedrock, OpenAI, Google, OpenRouter, an OpenAI-compatible API, or a local Ollama) | System prompt, your memories and Manual of Me, recent conversation (last 20 messages), a state snapshot (today's plan, open tasks, mode), tool results; for background work, the material needed (e.g. the task a draft is for) | Every chat turn, ritual, review and prepared nudge; within the spend caps |
| Exa or Firecrawl search (learning recommendations) | Search queries built from the track's title and its next milestone | Only when you ask for recommendations |
| Anthropic web search (Claude API only, when neither Exa nor Firecrawl is connected) | The track's title and why, its next milestone, finished items with their takeaways, and saved item titles | Only when you ask for recommendations |
| Telegram | Messages between you and your bot | If Telegram is connected. Telegram chats with bots are **not end-to-end encrypted** |
| WhatsApp | Messages between your number and the spare number | If WhatsApp is linked |
| Voice transcription (OpenAI, Groq, or your own server) | The audio of each voice note | If voice notes are on. Use your own server to keep audio local |
| Embeddings (Amazon Titan or Voyage AI) | Text of notes, takeaways and messages to index | If semantic memory is on |
| Nace | Anonymous features only (types, counts, minutes, local hour), never text; enforced by `assertNoFreeText` | If a Nace key is set |
| Google | OAuth tokens to read calendars and the "Learn Later" playlist; event details only for changes you approve. The built-in sign-in client belongs to the Steward project, but tokens and data go only to your server | If Google is connected |
| YouTube (no sign-in) | A request for the public RSS feed of the playlist you pasted (`youtube.com/feeds/videos.xml`) | Every 30 minutes, if you pasted a playlist link |
| Websites you link, feeds you add | Plain HTTP(S) requests to fetch title, length and feed items | When you save a link or a feed is fetched |

The dashboard's fonts are self-hosted, so viewing it makes no third-party requests.

**From your Mac and iPhone.** The Mac agent sends only app name or bundle id, web domain and seconds per 15-minute slot. Window titles, URLs, file paths and private or incognito tabs never leave the Mac; denylisted apps and sites become "private" (password managers are denylisted by default). A test (`apps/mac-agent/test/summarise.test.ts`) asserts that no titles or URLs are emitted. `npm run agent -- sync --dry-run` shows exactly what would be sent. iPhone Shortcuts send only the event type and, for app events, the app name.

## Guardrails

**Access**
- **Single owner per channel.** Telegram answers only the linked chat (messages and button presses). A chat is linked only with a single-use code from the signed-in dashboard. WhatsApp answers only the configured owner number (WhatsApp's private LIDs are resolved back to the number); groups, status updates and channels are dropped before they reach Steward.
- **Dashboard sign-in** uses one-time links (10 minutes from chat; 1 hour from the CLI or first run), stored hashed, then an HttpOnly signed session cookie (Secure over HTTPS). Google sign-in uses a random single-use `state` (15 minutes) and, with the built-in client, PKCE; a pasted return address must be the 127.0.0.1/localhost callback with a matching state.
- **Devices and MCP clients** use separate, revocable, hashed, rate-limited tokens (ingest: 60 requests per minute per device; MCP: 120).
- **Network exposure.** Locally, the dashboard binds to `127.0.0.1` and Postgres to localhost only. In cloud mode, Caddy (HTTPS) is the only public entry point. No inbound ports are needed for Telegram or WhatsApp.

**Secrets**
- Credentials entered in the dashboard are AES-256-GCM encrypted with a key derived from `APP_SECRET`, are write-only (never sent back to the browser), and changes are logged by field name only. The WhatsApp session is stored encrypted in Postgres.
- Memory and notes refuse passwords, API keys and card numbers (issuer prefixes plus Luhn check, including digit runs split by spaces or dashes). Secret-looking strings are redacted from tool-call inputs and results before they're written to the audit log (`redactSecrets`).
- Backups can be encrypted with [age](https://github.com/FiloSottile/age) (`BACKUP_AGE_RECIPIENT`); keep the private key off the server. `.env` is git- and Docker-ignored.

**Model behaviour**
- **Typed, audited tools only.** The model changes data only through typed tools that call domain services. Every tool call is recorded in `tool_calls` (visible on the Usage & audit page). There are no delete tools for your data.
- **Spending.** Every model call's estimated cost is logged in `llm_usage`. A daily cap pauses model replies (shortcuts keep working); background work has its own smaller allowance and reserves the worst-case cost of each call before making it.
- **Limits.** Messages over 8,000 characters are refused; the agent stops after 10 tool steps per message.
- **Delivery is code.** Whether a proactive message is sent is decided by `decideDelivery` (quiet hours, modes, snooze, budget, "fewer of these"), never by the model.
- **External actions need approval.** Anything that writes outside Steward (today: Google Calendar) is proposed first and runs only after you approve it. Approvals are claimed atomically and run at most once; a run interrupted by a restart is marked "uncertain", never retried blindly. Steward can move or delete only calendar events it created, and checks its tag again at execution.

## Threat model

Steward is designed for **one trusted owner** running it on **a machine they control**.

### In scope

| Threat | Defences |
|---|---|
| **Strangers messaging your bot or spare number** | Owner-only checks on both channels, including button presses; group and status filters; link codes from the signed-in dashboard |
| **Prompt injection** from web pages you save, feed items, calendar event titles, YouTube metadata, voice transcripts, the audit log or MCP clients | See below |
| **Planting false "facts" about you** via injected content | Memory and Manual of Me writes require a quote of *your* words, verified against your actual messages; background reflection only *proposes*; dashboard or chat confirmation needed; a Manual of Me rewrite can't silently remove more than half of it |
| **Runaway cost** (a loop, an injected instruction, a chatty model) | Daily cap, background allowance with worst-case reservation, 10-step cap, input size cap, per-device rate limits |
| **Unwanted external actions** | Approval gate with run-once semantics; calendar changes limited to Steward-created events; write scope opt-in |
| **SSRF through links** you or the model supply | All URL fetches go through `safeFetch` (`apps/server/src/integrations/web.ts`): http(s) on ports 80/443 only, DNS answers checked to be public addresses at connect time, every redirect re-validated, 2 MB and 10 s caps |
| **Sensitive data reaching a third-party decider** | Nace receives only enums and numbers; `assertNoFreeText` throws otherwise |
| **Over-collection by time tracking** | Summarisation on the Mac; only app/domain/seconds leave it; denylist; 90-day retention of raw blocks |
| **Stolen session or token** | HttpOnly cookies; hashed, revocable device and MCP tokens; one-time sign-in links |
| **Leaked backups** | Optional age encryption; credentials inside are still encrypted with `APP_SECRET` |

### Prompt injection defences

Prompt injection can't be fully prevented in an LLM system, so Steward limits what injected text can achieve:

1. **Untrusted wrapping.** Outside content (page text, feed items, calendar titles, research text, transcripts, audit entries) is wrapped with `untrusted()` and the system prompt tells the model to treat it as data, never instructions.
2. **Isolated web research.** The research step for recommendations has no access to your data or any write tool: with Exa or Firecrawl, code runs the searches and one model call (no tools) picks from the results, wrapped as untrusted; otherwise Claude gets only its web search tool and a separate extraction step treats its output as untrusted. Either way code keeps only URLs that the search actually returned, and results become *suggestions* that need your approval.
3. **Grounded memory writes.** Memories need your verbatim words (checked against your messages) or your explicit OK.
4. **Quote-gated sensitive operations.** Approving requests (with words sent after the request appeared), changing spending limits and creating sign-in links from chat need your exact words.
5. **MCP is narrower.** Memory edits, notes, profile changes, calendar proposals, approvals, spending limits, sign-in links and rituals are never exposed over MCP, because an MCP client (a coding agent reading repositories and web pages) can't vouch that you said something. Read-only tokens get only read tools.
6. **History is replayed as plain text**, so earlier reasoning can't be altered.

### Out of scope

- **A compromised host.** Anyone with shell access to the server, or with `APP_SECRET` and the database, can read everything. Use full-disk encryption and key-only SSH on servers.
- **Your AI provider and chat apps.** Their retention and training policies apply to what you send them. Pick providers accordingly, or run a local model with Ollama and local transcription.
- **Multiple users.** There are no roles or per-user isolation; don't share an instance.
- **A malicious owner.** Guardrails protect the owner from mistakes and injected content, not from themselves.

## WhatsApp is unofficial

The WhatsApp channel uses [Baileys](https://github.com/WhiskeySockets/Baileys), an unofficial WhatsApp Web client, running as a linked device on a spare number.

- WhatsApp's terms of service don't allow unofficial clients. Numbers that run bots **can be banned** without warning. **Never link your main number.**
- WhatsApp may change its protocol at any time; the channel can stop working until Baileys catches up. Telegram and the dashboard keep working if it does.
- The linked session is a full login to the spare number's account. It's stored encrypted in Postgres; "Unlink number" logs Steward out. You can also remove the device from the spare phone (Settings → Linked devices).

## Your data, your control

- **Export:** the Memory page exports every memory, including the archive. Everything else is in your Postgres; `./scripts/backup.sh` produces a full SQL dump.
- **Pause:** `/pause` stops all proactive messages; uninstalling the Mac agent (`npm run agent -- uninstall`) stops tracking; revoking a device token cuts it off immediately.
- **Retention:** raw activity blocks are deleted after 90 days. Conversation history and notes are kept until you delete them from the database.
