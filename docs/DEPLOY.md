# Running Steward

Steward runs the same way everywhere: Docker starts Postgres and the server, and you set up
everything else (AI model, Telegram, WhatsApp, Google…) in the dashboard under **Get started**.
Start on your own computer; move to a server later if you want it always on. Your data moves with one backup file.

| | Your computer | Any server |
|---|---|---|
| Command | `curl -fsSL https://raw.githubusercontent.com/sujallchaudhary/steward/main/install.sh \| sh` | the same, plus `\| sh -s -- --domain your-domain.com` |
| Dashboard | http://localhost:8080 | https://your-domain.com (automatic certificate) |
| Needs | Docker | a Linux VM (2 GB RAM or more), Docker, a domain pointing at it |
| Always on | only while the computer is awake | yes |

Both need internet for your AI provider, Telegram and WhatsApp (unless you run a local model). Neither
needs a git checkout, GitHub, CI or a cloud account. Prefer to build from source? See [From source](#from-source).
Running your own Compose stack or a PaaS? See [Any Docker host](#any-docker-host-or-paas). Every
installer option and setting: [install.md](install.md).

## 1. On your computer

Requirements: [Docker](https://docs.docker.com/get-docker/) (Docker Desktop on macOS and Windows; on Windows run the command in WSL).

```sh
curl -fsSL https://raw.githubusercontent.com/sujallchaudhary/steward/main/install.sh | sh
```

It creates `~/steward` with `compose.yml`, `.env` (fresh secrets) and a `steward` helper, pulls the
image, starts it, waits until it's healthy and prints a one-time sign-in link. Then, in the dashboard,
**Get started** walks you through:

1. your name and time zone,
2. an AI model (a Claude API key, Amazon Bedrock, or another provider) with *Test connection*,
3. Telegram and/or WhatsApp,
4. optional extras: Google Calendar, voice notes, web search.

Step-by-step instructions for each: [getting-started.md](getting-started.md). Every setting: [configuration.md](configuration.md).

**Everyday commands** (in `~/steward`)
```sh
./steward status        # health, URL, version
./steward logs          # what it's doing
./steward stop          # stop (data is kept); ./steward start to bring it back
./steward update        # back up, pull the new image, restart
./steward login-link    # a new sign-in link (or send /login to your bot)
./steward backup        # back up the database to backups/
```

**Reaching it from your phone.** Telegram and WhatsApp work from anywhere: Steward fetches its own
messages, so no ports need opening. For the *dashboard* (and the Mac agent or iPhone Shortcuts from other devices):
- same Wi-Fi: in `~/steward/.env` set `STEWARD_BIND=0.0.0.0`, then `./steward start` and open `http://<your-computer's-LAN-IP>:8080`;
- anywhere, privately: a private network such as Tailscale, and open the address it gives your computer.

Steward uses whatever address you open it at for sign-ins and links, so there's nothing else to set.

**Things to know when running on a laptop.** Rituals and nudges only happen while it's awake and
Docker is running (Docker Desktop can start at login). **Sign in with Google** comes straight back to
the dashboard on `http://localhost`. (Using your own Google client? Register the URI shown on the card.)

## 2. On a server (any provider)

Any Linux machine you can SSH into works: AWS, Google Cloud, Azure, DigitalOcean, Hetzner, a
home server. Size: 2 GB RAM or more. ARM or x86.

1. Point a domain (or subdomain) at the server's public IP with a DNS **A record**.
2. Open ports **80** and **443** (and 22 for SSH); nothing else.
3. Install Docker (`curl -fsSL https://get.docker.com | sh` on most distributions), then:
   ```sh
   curl -fsSL https://raw.githubusercontent.com/sujallchaudhary/steward/main/install.sh | sh -s -- --domain steward.your-domain.com
   ```
   Caddy gets and renews the HTTPS certificate. The server and Postgres are only reachable through it.
   For a server, pin a release: add `--version v0.2.0`, or use the installer attached to a release
   (`https://github.com/sujallchaudhary/steward/releases/latest/download/install.sh`), which pins its own version.
4. Open the sign-in link it prints and follow Get started, as above. For Google, **Sign in with Google**
   ends on a `127.0.0.1` page that doesn't load: paste its address into the Google card. With your own
   Google client instead, set its redirect URI to `https://steward.your-domain.com/connectors/google/callback`.

On AWS with Amazon Bedrock, you can attach an IAM role to the instance (Bedrock invoke permissions)
and leave the AWS keys empty in the AI model settings.

### Ports

| Port | Who listens | Reachable from |
|---|---|---|
| 8080 (`STEWARD_PORT`) | the server (dashboard, API, MCP, ingest) | this machine only (`STEWARD_BIND=127.0.0.1`), unless you change it |
| 80, 443 | Caddy, only with `--domain` | the internet (certificates and HTTPS) |
| 5432 | Postgres | the Docker network only, never published by the installer |

Outbound: your AI provider, Telegram, WhatsApp, Google and any other service you connect, over HTTPS.

### Behind your own reverse proxy (nginx, Caddy, Traefik…)

Already run Caddy, Traefik, nginx or a platform router? Install normally (the plain local install
is fine, or skip `--domain` on a server) and point the proxy at Steward. **Nothing to set:** Steward
works out its address from the browser, so sign-in links, Google and connected-app sign-ins use the
domain you open it at. This also works if you added the proxy after installing.

Point the proxy at `http://127.0.0.1:8080` (if the proxy runs in Docker or on another machine, set
`STEWARD_BIND=0.0.0.0` in `.env` and firewall the port). Forward the host and scheme, and keep
streaming responses unbuffered: the dashboard's live updates use server-sent events on `/api/events`
(no WebSockets). Steward sends `X-Accel-Buffering: no` and `Cache-Control: no-cache, no-transform` on
that stream itself, so a default nginx already passes it through; the two lines below make it explicit.
If the stream still can't get through, the header shows **Polling** and the dashboard refreshes every
20 seconds instead of showing "Reconnecting" forever.

Chat doesn't depend on a long request either: sending a message starts the turn on the server and
returns at once, and the page follows the turn's progress (steps, the thinking summary, the reply as
it's written) over the same stream, or by polling. A long turn is no longer cut off by the proxy's
read timeout (nginx's default 60 s, Cloudflare's 100 s).

```nginx
server {
    listen 443 ssl;
    server_name steward.example.com;
    # ssl_certificate / ssl_certificate_key as usual

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $host;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_buffering off;          # live updates (server-sent events)
        proxy_read_timeout 1h;
        client_max_body_size 30m;     # photos in chat (up to 4 × 5 MB)
    }
}
```

```caddy
steward.example.com {
	reverse_proxy 127.0.0.1:8080
}
```

Caddy and Traefik forward the host and scheme by default.

**Cloudflare (orange cloud):** works as is. Server-sent events pass through Cloudflare's proxy, and
Steward pings the stream every 15 seconds so Cloudflare's 100-second idle timeout never closes it.
Just don't add a Cache Rule that caches `/api/*`.

- **Your own Google client:** register `https://steward.example.com/connectors/google/callback` (your
  address + `/connectors/google/callback`) as its redirect URI. The Google card shows the exact URI
  for the address you have open. The built-in **Sign in with Google** needs nothing: through a domain
  it ends on a `127.0.0.1` page whose address you paste into the card.
- **Sign-in links in Telegram/WhatsApp** use the address you last opened the dashboard at. The very
  first link (printed at install) points at `http://localhost:8080`; on another machine, replace that
  part with your address.
- **Fixing one address** (optional): Settings → General → Public address, or `PUBLIC_URL=https://steward.example.com`
  in `.env` (`--url` with the installer). Then every link and sign-in uses it, wherever you open Steward.

## Updating

```sh
~/steward/steward update            # back up, move to the newest release, restart (rolls back if unhealthy)
~/steward/steward update v0.3.0     # move to another release (or back to an earlier one)
~/steward/steward auto-update status
```

Installer installs update themselves once a day by default (backup, newest release within the
policy, rollback if unhealthy): see [install.md → Updates](install.md#updates). Re-running the
install command also updates, and refreshes `compose.yml` and the helper; your `.env` and data are
kept. With `STEWARD_VERSION=latest` you follow `main`; a release tag stays put until you (or
automatic updates) change it. Migrations run when the server starts. They're backward compatible, so going
back one release works too; if anything looks wrong, `./steward restore` the backup taken before the update.

## Backups and restore

```sh
./steward backup                     # → ~/steward/backups/steward-<time>.sql.gz (kept 14 days)
./steward restore backups/steward-<time>.sql.gz
```

- Restore replaces all data, after saving the current data as `…-before-restore.sql.gz`. The server
  then migrates an older backup forward.
- **Nightly:** `15 3 * * * $HOME/steward/steward backup >> $HOME/steward/backups/backup.log 2>&1` in `crontab -e`.
- **Encrypt** on servers: install [age](https://github.com/FiloSottile/age), run `age-keygen -o steward-backup.key`
  on a machine you trust, and set `BACKUP_AGE_RECIPIENT=age1…` in `.env`. Keep the key off the server;
  restore with `./steward restore <file>.age steward-backup.key`.
- **Off-site:** copy `~/steward/backups` anywhere, e.g. with [rclone](https://rclone.org) after the cron line.
- Back up `.env` too (at least `APP_SECRET`), somewhere safe like a password manager: saved
  credentials can't be decrypted without it.

## Uninstall

```sh
~/steward/steward uninstall          # remove the containers; the database and ~/steward are kept
~/steward/steward uninstall --purge  # delete everything: containers, database, backups, .env
```

## Moving from your computer to a server

```sh
# on your computer
~/steward/steward backup
scp ~/steward/backups/steward-<time>.sql.gz you@server:
grep APP_SECRET ~/steward/.env                     # copy this value
```
```sh
# on the server, after installing with --domain
nano ~/steward/.env                                 # replace APP_SECRET with the one from your computer
~/steward/steward start                             # apply it
~/steward/steward restore ~/steward-<time>.sql.gz
```
Keeping the same `APP_SECRET` matters: saved credentials (Claude key, Telegram token, WhatsApp
session) are encrypted with it. Then stop the copy on your computer (`~/steward/steward stop`)
so two Stewards don't answer the same Telegram bot or WhatsApp number.

## Upgrading from a source install

Installed earlier with `git clone` and `./scripts/setup.sh`? You can keep doing that (see [From source](#from-source)),
or switch to the installer and prebuilt images:

```sh
# in your checkout
./scripts/backup.sh                                 # → backups/steward-<time>.sql.gz
grep APP_SECRET .env                                # copy this value
./scripts/compose.sh down                           # stop it (its data stays in its own volume)
```
```sh
curl -fsSL https://raw.githubusercontent.com/sujallchaudhary/steward/main/install.sh | sh    # add --domain … on a server
nano ~/steward/.env                                 # replace APP_SECRET with the one from your checkout
~/steward/steward start
~/steward/steward restore /path/to/checkout/backups/steward-<time>.sql.gz
```

The installer refuses to start while the source stack is still running under the same name, and
uses its own database volume, so the two never mix. Once you're happy, the old data can go with
`docker volume rm steward_pgdata`. Encrypted backups (`.age`) restore with the key as a second argument.

## Any Docker host or PaaS

[`deploy/compose.yml`](../deploy/compose.yml) is a self-contained Compose file (no build, no
checkout) for Portainer, Coolify, Dokploy, CapRover, Unraid or plain `docker compose`. Set
`APP_SECRET` and `POSTGRES_PASSWORD` (`PUBLIC_URL` is optional; reference: [install.md](install.md#environment)),
start it, and get a sign-in link with
`docker compose exec server node --import tsx apps/server/src/cli/login-link.ts`. Put your proxy in
front of port 8080 for HTTPS. Images are `ghcr.io/sujallchaudhary/steward:<tag>` for linux/amd64 and linux/arm64.

## From source

For contributors, or to run your own changes. Requirements: Docker and git.

```sh
git clone https://github.com/sujallchaudhary/steward.git && cd steward
./scripts/setup.sh                                  # this computer
./scripts/setup.sh cloud steward.your-domain.com    # a server, HTTPS via Caddy
```

`setup.sh` builds the image from your checkout, creates `.env` on the first run and prints a sign-in
link. Always run compose through `./scripts/compose.sh` (it loads the repo's `.env`):

```sh
./scripts/compose.sh logs -f server   # what it's doing
./scripts/compose.sh down             # stop (data is kept)
git pull && ./scripts/setup.sh        # update (remembers cloud mode and your domain)
npm run login-link                    # a new sign-in link
./scripts/backup.sh                   # → backups/steward-<time>.sql.gz (14 days kept; age and rclone supported)
./scripts/restore.sh <file> [age-key] # replace the data with a backup (saves the current data first)
```

Moving a source install to a server works like the installer version above with `./scripts/backup.sh`
and `./scripts/restore.sh`. Running a second stack on one machine: set `COMPOSE_PROJECT_NAME`,
`STEWARD_PORT` and `POSTGRES_PORT` in its `.env`.

**Without Docker (development).** Node 24 and Postgres 16 with the pgvector extension:
```bash
cp .env.example .env    # set APP_SECRET and DATABASE_URL
npm install && npm run web:build && npm run dev
```
`npm run db:up` starts just the Docker Postgres if you have Docker but want to run the server with Node.

## Optional: automatic deploys from GitHub (source installs)

If you keep your copy on GitHub, `.github/workflows/ci-cd.yml` can test every push, build an image,
smoke-test and scan it, and deploy `main` to your server with a backup first and an automatic rollback.

```
push / PR ──> checks: typecheck · tests · dashboard build · migration drift · npm audit
                └─> image (pushed to ghcr.io only from main) ─┬─> smoke: boots the real image
                                                              └─> scan: Trivy
main + DEPLOY_ENABLED ────────────────────────────────────────> deploy: backup → swap → health check → rollback
```

Without the setup below, CI still runs checks, builds and scans; it just doesn't deploy.

1. Set up the server once from source with `./scripts/setup.sh cloud <domain>` (see [From source](#from-source)), as a user in the `docker` group.
2. Create a deploy key and pin the host key:
   ```bash
   ssh-keygen -t ed25519 -f steward_deploy -N ""
   ssh-copy-id -i steward_deploy.pub <user>@<server>
   ssh-keyscan -t ed25519 <server>          # → VPS_KNOWN_HOSTS
   ```
3. In the repository, Settings → Secrets and variables → Actions:

   | Kind | Name | Value |
   |---|---|---|
   | Variable | `DEPLOY_ENABLED` | `true` |
   | Secret | `VPS_HOST` | server IP or hostname |
   | Secret | `VPS_USER` | the SSH user |
   | Secret | `VPS_SSH_KEY` | contents of `steward_deploy` (private key) |
   | Secret | `VPS_KNOWN_HOSTS` | output of `ssh-keyscan` |
   | Secret | `VPS_PORT` | optional, default 22 |
   | Variable | `DEPLOY_PATH` | optional: where the repo lives on the server (default `/opt/steward`) |
   | Variable | `PUBLIC_URL` | optional: `https://your-domain` for a post-deploy check |
   | Variable | `IMAGE_PLATFORMS` | optional: `linux/arm64` for ARM servers |

4. Settings → Environments → create **production** (optionally require your approval for each deploy).

No registry credentials are stored: CI pushes and the server pulls with the short-lived `GITHUB_TOKEN`
(sent over stdin; the server logs out right after pulling). **Roll back:** Actions → CI/CD → *Run
workflow* → `image_tag` = a good commit's SHA. The server also rolls back by itself when a new image
fails its health check.

## Rules that keep updates safe

- **Migrations are forward-only and backward compatible.** Add tables and columns; drop or rename
  only in a later release. A rollback of the app then still works against the migrated database. CI
  fails if the schema changed without a committed migration.
- **Never commit `.env`.** `.dockerignore` keeps it out of images too.
- Telegram or WhatsApp outages don't take the server down: the dashboard, API and jobs keep running.
