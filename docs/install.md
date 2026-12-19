# Install

Steward runs in Docker: Postgres and the server, plus Caddy for HTTPS when you give it a domain.
Everything else (AI model, Telegram, WhatsApp, calendar…) is set up in the dashboard under **Get started**.

## One line

```sh
# This computer: http://localhost:8080
curl -fsSL https://raw.githubusercontent.com/sujallchaudhary/steward/main/install.sh | sh

# A server with a domain: https://steward.example.com, certificate included
curl -fsSL https://raw.githubusercontent.com/sujallchaudhary/steward/main/install.sh | sh -s -- --domain steward.example.com

# A specific release (pinned; recommended for servers)
curl -fsSL https://github.com/sujallchaudhary/steward/releases/latest/download/install.sh | sh
```

Requirements: Docker with Compose v2 (Docker Desktop on macOS and Windows/WSL, Docker Engine on Linux),
about 1 GB of disk and 1 GB of RAM (2 GB on a server). macOS, Linux and WSL; x86-64 and ARM.

The installer checks Docker, creates `~/steward`, writes `compose.yml`, `.env` (fresh `APP_SECRET` and
database password) and a `steward` helper, pulls the image, starts it, waits until it's healthy and
prints a **one-time sign-in link**. Open it and follow **Get started**.

Re-running the same command updates Steward. It never changes your secrets or data, and backs up the database first.

### Options

Pass them after `sh -s --`.

| Option | What it does |
|---|---|
| `--domain <name>` | HTTPS at `https://<name>` with Caddy (ports 80 and 443). The DNS A record must point at the server. |
| `--url <url>` | You run your own reverse proxy: the address the dashboard is reached at (sets `PUBLIC_URL`, no Caddy). |
| `--port <n>` | The dashboard's local port (default 8080). |
| `--dir <path>` | Where to install (default `~/steward`). |
| `--version <tag>` | The image to run, e.g. `v0.2.0` (default `latest`, which follows `main`; release copies of the installer default to their own tag). |
| `--no-start` | Write the files without starting anything. |

### Google sign-in

Connectors → Google Calendar → **Sign in with Google**; no Google Cloud project needed. On this
computer (`http://localhost:8080`) Google sends you straight back. On a server, Google's last page
(`http://127.0.0.1:8080/connectors/google/callback?…`) won't load on your device: copy its address into
the **Paste the address from your browser** box on the card. You can use your own Google OAuth client
instead (Advanced on the card, or `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET` in `.env`); then register
`<PUBLIC_URL>/connectors/google/callback` as its redirect URI. YouTube Learn Later also works without
signing in: paste a public or unlisted playlist link on its card.

## The `steward` helper

```sh
cd ~/steward
./steward status              # what's running, health, URL and version
./steward login-link          # a new one-time sign-in link (valid 1 hour)
./steward logs                # follow the server log (./steward logs postgres for the database)
./steward update              # back up, pull the image for STEWARD_VERSION, restart
./steward update v0.3.0       # switch to another release (or: latest)
./steward backup              # → backups/steward-<time>.sql.gz (14 days kept)
./steward restore <file>      # replace the data with a backup (saves the current data first)
./steward stop | start | restart
./steward uninstall           # remove the containers; data and settings are kept
./steward uninstall --purge   # delete everything: database, backups, .env
```

Tip: `ln -s ~/steward/steward /usr/local/bin/steward` (or any folder on your `PATH`) to run it from anywhere.

## Any Docker host or PaaS

[`deploy/compose.yml`](../deploy/compose.yml) is a self-contained Compose file for Portainer, Coolify,
Dokploy, CapRover, Unraid or plain `docker compose`. Set the three required variables, `docker compose up -d`,
then get a sign-in link with:

```sh
docker compose exec server node --import tsx apps/server/src/cli/login-link.ts
```

Put your platform's proxy (or Caddy, Traefik, nginx) in front of port 8080 for HTTPS, and set `PUBLIC_URL` to that address.

## Environment

These are the only settings that live outside the dashboard. Every dashboard setting can also be
locked by an environment variable of the same name; see [configuration.md](configuration.md).

| Variable | Default | Meaning |
|---|---|---|
| `APP_SECRET` | generated | Encrypts saved credentials and signs sessions. **Required. Back it up; never change it** on an existing install. |
| `POSTGRES_PASSWORD` | generated | Database password (letters and digits; it's used in a URL). **Required.** |
| `PUBLIC_URL` | `http://localhost:8080` | Where you open the dashboard: sign-in links and OAuth redirects use it. |
| `STEWARD_VERSION` | `latest` | Image tag: a release such as `v0.2.0`, `0.2` (newest 0.2.x), or `latest` (follows `main`). |
| `STEWARD_PORT` | `8080` | Port on the host for the dashboard. |
| `STEWARD_BIND` | `127.0.0.1` | Who can reach that port: `127.0.0.1` this machine only, `0.0.0.0` your network. |
| `DOMAIN` | empty | With `COMPOSE_PROFILES=https`: Caddy serves `https://$DOMAIN`. |
| `COMPOSE_PROFILES` | empty | `https` turns on Caddy. |
| `COMPOSE_PROJECT_NAME` | `steward` | Docker Compose project name (containers, volumes). |
| `LOG_LEVEL` | `info` | `debug` for more detail. |
| `BACKUP_AGE_RECIPIENT` | empty | An [age](https://github.com/FiloSottile/age) public key: `./steward backup` then encrypts backups. |
| `BACKUP_KEEP_DAYS` | `14` | How long `./steward backup` keeps old backups. |

The installer keeps them in `~/steward/.env`. Edit it, then `./steward start` to apply.
Images: `ghcr.io/sujallchaudhary/steward:<tag>` for linux/amd64 and linux/arm64.

More: running on a server, HTTPS, behind your own proxy, moving data and upgrading from a source
install are in [DEPLOY.md](DEPLOY.md).
