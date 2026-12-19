# FAQ and troubleshooting

## Questions

**Is it multi-user? Can my family share one instance?**
No. Steward is single-user by design: one owner per Telegram chat and WhatsApp number, one profile, no roles. Run one instance per person.

**What does it cost to run?**
The server itself is light (a 2 GB VM or your laptop). AI usage depends on how much you talk to it and the model. The daily spend cap defaults to $2 with $0.50 of that for background work, and you can see actual spend per job on the Usage & audit page. Local models through Ollama cost nothing per token.

**Do I need Telegram?**
No. You can use WhatsApp, or only the dashboard's conversation panel. Telegram is recommended because it's an official bot API, supports buttons natively and needs no spare number.

**Can I run it without Docker?**
Yes, with Node 24 and Postgres 16 with the pgvector extension: see [development.md](development.md#setup). Docker is the supported path for everyday use.

**Can I use a local model?**
Yes: choose Ollama (or another OpenAI-compatible server such as LM Studio or vLLM) under Connectors → AI model. Pick a model with reliable tool calling; quality depends heavily on it. Learning recommendations work once you connect Exa or Firecrawl (Connectors → Web research). For voice notes, point Voice notes at a local transcription server so audio stays on your machines.

**Why only 3 learning tracks and 5 queued items?**
On purpose. A bigger queue becomes another feed to scroll. Everything else waits in the backlog and is promoted automatically as you finish things.

**Why didn't Steward message me about X?**
Delivery is decided by code. A nudge is held or deferred if: you muted that type, it's snoozed, you're in focus/break/off/paused mode, it's quiet hours, you've often rejected that kind of nudge, or today's interruption budget (default 3) is used up. Only high-impact items with a deadline can break through. The Proactive inbox page shows pending matters. Background work also stops when its daily allowance is spent.

**Will it write to my calendar without asking?**
No. Every calendar change is an approval request you approve or reject, and runs at most once. Writing also needs the separate "Enable time-blocking" permission, and Steward can only move or delete events it created.

**Can it delete my tasks or memories?**
There are no delete tools for your data. Tasks are marked dropped; memories are archived with a reason and can be restored from the Memory page.

**Is my data used to train models?**
That's up to your AI provider's terms; Steward itself has no telemetry. See [privacy-and-security.md](privacy-and-security.md#what-leaves-your-machine) for exactly what is sent where.

**Does the Mac agent upload my browsing history?**
No. Only app or bundle id, web domain and seconds per 15-minute slot leave the Mac. Run `npm run agent -- sync --dry-run` to see exactly what would be sent.

**Is there an iPhone or Android app?**
No. Use Telegram or WhatsApp on your phone, and the dashboard in a mobile browser. iPhone tracking uses Screen Time (via your Mac) and Shortcuts automations.

**How do I connect Claude Code?**
Create a token under Connectors → Claude Code & Claude Desktop (MCP), then:
`claude mcp add --transport http steward https://your-domain/mcp --header "Authorization: Bearer <token>"`.
For a local install the URL is `http://localhost:8080/mcp`.

## Troubleshooting

| Symptom | Fix |
|---|---|
| The installer or `./scripts/setup.sh` says Docker isn't running | Start Docker Desktop (or the docker service) and re-run. On Linux, your user may need to be in the `docker` group. |
| The installer says the port is in use | Something else listens on 8080. Re-run with `--port 8081` (or any free port). |
| The installer says another Steward is running under the same name | A source checkout's stack uses the project name `steward`. Stop it (`./scripts/compose.sh down` in the checkout) or see [Upgrading from a source install](DEPLOY.md#upgrading-from-a-source-install). |
| Server exits with "Invalid environment" | `.env` is missing `APP_SECRET` (32+ characters) or `DATABASE_URL`, or an override has an invalid value. The message names the variable. |
| The sign-in link says expired or invalid | Links are single-use: 1 hour from setup or the CLI, 10 minutes from `/login`. Get a new one with `/login` in chat, `~/steward/steward login-link` (installer) or `npm run login-link` (source checkout). |
| Sign-in links point to the wrong address | Links sent in chat use the address you last opened the dashboard at; open it once at the right address. To always use one, set Settings → General → Public address (or `PUBLIC_URL` in `.env`, then `~/steward/steward start`). If `PUBLIC_URL` is set to an address you no longer use, remove it. |
| Can't open the dashboard from my phone | Locally it binds to this computer only. Set `STEWARD_BIND=0.0.0.0` and open `http://<LAN-IP>:8080`, or use a private network such as Tailscale. See [DEPLOY.md](DEPLOY.md). |
| Connectors lost their credentials after moving or restoring | `APP_SECRET` changed. Restore the original value in `.env`. |
| The bot doesn't answer in Telegram | Check Connectors → Telegram: the bot must be running and the chat linked. Only the linked chat gets answers. Make sure no second Steward (e.g. your laptop copy) uses the same bot token. |
| Replies say smart replies are paused | Today's AI spend cap is reached. Raise it under Settings → AI spending limits or wait until tomorrow; shortcuts still work. |
| "Test connection" fails | Check the key, region or base URL. For Ollama from Docker, use `http://host.docker.internal:11434/v1`, not `localhost`. |
| Learning recommendations say unavailable | They need web search: connect Exa or Firecrawl under Connectors (works with any AI provider). On the Claude API they also work without either, through Claude's web search. |
| WhatsApp keeps disconnecting or was logged out | WhatsApp may have unlinked the device or banned the number. Re-link from Connectors → WhatsApp; never use your main number. See [privacy-and-security.md](privacy-and-security.md#whatsapp-is-unofficial). |
| Voice notes are ignored | Turn on Connectors → Voice notes and add a key (Groq needs one; OpenAI can use `OPENAI_API_KEY`). Notes longer than 10 minutes are refused. |
| After Google sign-in the page doesn't load (`127.0.0.1 refused to connect`) | Expected when the dashboard isn't on the same machine: copy that page's whole address into **Paste the address from your browser** on the Google card. |
| Google says "This app isn't verified" | The built-in client is waiting for Google's verification: choose Advanced → Go to Steward, or use your own Google Cloud client under Advanced on the card. |
| Google sign-in fails with a redirect error (`redirect_uri_mismatch`, own client) | Register exactly the redirect URI shown on the Google Calendar card while you have the dashboard open at the address you use (it follows that address). Behind nginx, forward `Host` and `X-Forwarded-Proto` ([DEPLOY.md](DEPLOY.md#behind-your-own-reverse-proxy-nginx-caddy-traefik)). If the card warns that the address is fixed to another one, remove or correct `PUBLIC_URL` / Settings → General → Public address. |
| Google disconnects after a week (own client) | Publish the OAuth consent screen ("In production"); test-mode refresh tokens expire after 7 days. |
| Google asks to reconnect after I changed the OAuth client | Sign-ins are tied to the client that made them. Sign in with Google again. |
| YouTube shows "needs reconnect" | Reconnect Google so it can grant the read-only YouTube scope, or paste a public/unlisted playlist link instead. |
| Times or rituals are off by hours | Check Settings → Timezone (IANA name). The Today page offers your browser's time zone when they differ. |
| Mac shows as stale, or Screen Time is missing | See the troubleshooting table in [TRACKING.md](TRACKING.md#troubleshooting). |
| Rituals didn't happen on my laptop | Jobs only run while the computer is awake and Docker is running. Use a server for always-on. |
| `npm test` times out on a slow machine | Each test file starts its own PGlite; run fewer in parallel, e.g. `npx vitest run --maxWorkers=2`. |
