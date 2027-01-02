# Install

Steward runs in Docker: Postgres and the server, plus Caddy for HTTPS when you give it a domain.
Everything else (AI model, Telegram, WhatsApp, calendar…) is set up in the dashboard under **Get started**.

## One line

```sh
# This computer: http://localhost:8080
curl -fsSL https://raw.githubusercontent.com/sujallchaudhary/steward/main/install.sh | sh

# A server with a domain: https://steward.example.com, certificate included
curl -fsSL https://raw.githubusercontent.com/sujallchaudhary/steward/main/install.sh | sh -s -- --domain steward.example.com

# The installer from the latest release (pins that release)
curl -fsSL https://github.com/sujallchaudhary/steward/releases/latest/download/install.sh | sh
```

Requirements: Docker with Compose v2 (Docker Desktop on macOS and Windows/WSL, Docker Engine on Linux),
about 1 GB of disk and 1 GB of RAM (2 GB on a server). macOS, Linux and WSL; x86-64 and ARM.

The installer checks Docker, creates `~/steward`, writes `compose.yml`, `.env` (fresh `APP_SECRET` and
database password) and a `steward` helper, pins the newest release (`STEWARD_VERSION=vX.Y.Z`), pulls
the image, starts it, waits until it's healthy, turns on [automatic updates](#updates) and prints a
**one-time sign-in link**. Open it and follow **Get started**.

Re-running the same command updates Steward to the newest release. It never changes your secrets or
data (or your automatic-update choice), and backs up the database first.

### Options

Pass them after `sh -s --`.

| Option | What it does |
|---|---|
| `--domain <name>` | HTTPS at `https://<name>` with Caddy (ports 80 and 443). The DNS A record must point at the server. |
| `--url <url>` | Optional with your own reverse proxy: fix the address the dashboard is reached at (sets `PUBLIC_URL`, no Caddy). Not needed: Steward detects the address you open it at. |
| `--port <n>` | The dashboard's local port (default 8080). |
| `--dir <path>` | Where to install (default `~/steward`). |
| `--version <tag>` | The image to run, e.g. `v0.2.0` (default: the newest release; release copies of the installer default to their own tag; `latest` follows `main`). |
| `--no-start` | Write the files without starting anything. |

Set `STEWARD_AUTO_UPDATE=off` before `sh` (`curl … | STEWARD_AUTO_UPDATE=off sh`) to install without automatic updates.

### Google sign-in

Connectors → Google Calendar → **Sign in with Google**; no Google Cloud project needed. On this
computer (`http://localhost:8080`) Google sends you straight back. On a server, Google's last page
(`http://127.0.0.1:8080/connectors/google/callback?…`) won't load on your device: copy its address into
the **Paste the address from your browser** box on the card. You can use your own Google OAuth client
instead (Advanced on the card, or `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET` in `.env`); then register
`<the address you open Steward at>/connectors/google/callback` as its redirect URI (the card shows it). YouTube Learn Later also works without
signing in: paste a public or unlisted playlist link on its card.

## The `steward` helper

```sh
cd ~/steward
./steward status              # what's running, health, URL and version
./steward login-link          # a new one-time sign-in link (valid 1 hour)
./steward logs                # follow the server log (./steward logs postgres for the database)
./steward update              # back up, move to the newest release, restart (rolls back if unhealthy)
./steward update v0.3.0       # switch to a specific release, also an older one (or: latest)
./steward auto-update status  # on/off, policy, last run (on | off | run)
./steward backup              # → backups/steward-<time>.sql.gz (14 days kept)
./steward restore <file>      # replace the data with a backup (saves the current data first)
./steward stop | start | restart
./steward uninstall           # remove the containers; data and settings are kept
./steward uninstall --purge   # delete everything: database, backups, .env
```

Tip: `ln -s ~/steward/steward /usr/local/bin/steward` (or any folder on your `PATH`) to run it from anywhere.

## Updates

**How a release reaches your server.** The maintainer tags `vX.Y.Z`; the release workflow tests it,
publishes the image `ghcr.io/sujallchaudhary/steward:vX.Y.Z` (amd64 and arm64) and then the GitHub
Release. From then on:

- **The dashboard** asks GitHub once a day for the latest release (`api.github.com/repos/…/releases/latest`,
  no account, nothing about you sent) and shows **Update available: vX.Y.Z** in the sidebar, with the
  release notes and the update command under **Settings → Updates**. Turn the check off there (or
  `STEWARD_UPDATE_CHECK=off`); it's the only call Steward makes to GitHub.
- **Automatic updates** (installer installs, on by default) run on the server once a day at a random
  time between 03:00 and 06:00: a systemd timer (as root: system; otherwise a user timer when
  lingering is on), launchd on macOS, or cron. Each run:
  1. asks GitHub for the newest release (pre-releases are ignored) and stops if you're on it;
  2. checks the policy (below) and that Steward is running (a stopped Steward is left alone);
  3. backs up the database (`steward backup`), sets `STEWARD_VERSION` to the new tag, pulls it and restarts;
  4. waits up to 3 minutes for the health check. If the new version doesn't come up, it puts the
     previous tag back and restarts that. Migrations are backward compatible, so the previous version
     runs on the updated database and nothing needs restoring; the backup from step 3 is kept anyway.

  The image is always pinned to a release tag: automatic updates never follow `latest` (an install
  on `latest` is pinned to the release it runs). Every run is logged in `~/steward/logs/update.log`
  (capped at 512 KB, one old copy kept), and the outcome shows under Settings → Updates.

| Command | |
|---|---|
| `./steward auto-update on` | Turn on (or reschedule) the daily run. |
| `./steward auto-update off` | Turn off and remove exactly the timer or cron line it added. |
| `./steward auto-update status` | On/off, time, policy, last result. |
| `./steward auto-update run` | Run the check now. |

**Policy** (`STEWARD_AUTO_UPDATE_POLICY` in `~/steward/.env`):

| Value | Takes automatically |
|---|---|
| `patch` | Only x.y.**Z** releases within your minor version. |
| `minor` (default) | Minor and patch releases within your major version. A new major version waits: `./steward update vX.0.0` when you're ready. |
| `all` | Every release. |

While Steward is 0.x, minor releases can contain breaking changes (they're called out in the
CHANGELOG); pick `patch` if you'd rather take those by hand.

**Roll back by hand:** `./steward update v0.2.0` moves to any earlier release (it backs up first). If
data looks wrong, `./steward restore backups/steward-<time>.sql.gz` with the backup taken before the update
(its path is in the log and in Settings → Updates).

The server can't update itself from inside its container: it has no access to Docker, on purpose
(the Docker socket would give it control of the whole machine). That's why updates run on the host.
With `deploy/compose.yml` or a PaaS, change `STEWARD_VERSION` and redeploy; from a source checkout,
`git pull && ./scripts/setup.sh`.

## Any Docker host or PaaS

[`deploy/compose.yml`](../deploy/compose.yml) is a self-contained Compose file for Portainer, Coolify,
Dokploy, CapRover, Unraid or plain `docker compose`. Set the two required variables, `docker compose up -d`,
then get a sign-in link with:

```sh
docker compose exec server node --import tsx apps/server/src/cli/login-link.ts
```

Put your platform's proxy (or Caddy, Traefik, nginx) in front of port 8080 for HTTPS. There's nothing
to set: Steward uses the address you open it at.

### Behind your own reverse proxy (nginx, Caddy, Traefik…)

Installed on your computer or a server and put your own proxy with a domain in front? Nothing to
change. Steward reads the address from the browser (the `Origin` header, or `X-Forwarded-Proto` /
`X-Forwarded-Host` / `Host` from the proxy), so sign-in links, Google and connected-app sign-ins use
your domain. For nginx:

```nginx
location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-Host $host;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_buffering off;          # live updates (server-sent events on /api/events)
    proxy_read_timeout 1h;
    client_max_body_size 30m;     # photos in chat
}
```

Steward marks its live-update stream unbuffered itself (`X-Accel-Buffering: no`), pings it every 15
seconds (fine behind Cloudflare's orange cloud), and falls back to polling when a proxy still holds it
back (the header shows **Polling**). Chat turns run on the server, so a long reply isn't cut off by
the proxy's read timeout.

With your own Google OAuth client, register `https://<your domain>/connectors/google/callback`. To
fix one address for everything, set Settings → General → Public address (or `PUBLIC_URL`). More in
[DEPLOY.md](DEPLOY.md#behind-your-own-reverse-proxy-nginx-caddy-traefik).

## Environment

These are the only settings that live outside the dashboard. Every dashboard setting can also be
locked by an environment variable of the same name; see [configuration.md](configuration.md).

| Variable | Default | Meaning |
|---|---|---|
| `APP_SECRET` | generated | Encrypts saved credentials and signs sessions. **Required. Back it up; never change it** on an existing install. |
| `POSTGRES_PASSWORD` | generated | Database password (letters and digits; it's used in a URL). **Required.** |
| `PUBLIC_URL` | unset (detected) | Optional. Leave it out: Steward uses the address you open it at (localhost, your network, a domain behind your proxy). Set it to fix one address for sign-in links and OAuth redirects. A `localhost` value only serves as a fallback. |
| `STEWARD_VERSION` | newest release | Image tag: a release such as `v0.2.0` (what the installer and automatic updates write), `0.2` (newest 0.2.x), or `latest` (follows `main`). |
| `STEWARD_AUTO_UPDATE` | `on` | Daily automatic updates (`./steward auto-update on/off` changes it and the timer together). |
| `STEWARD_AUTO_UPDATE_POLICY` | `minor` | `patch`, `minor` or `all`: which releases automatic updates take. |
| `STEWARD_AUTO_UPDATE_AT` | random 03:00–05:59 | Local time of the daily run (applies at the next `./steward auto-update on`). |
| `STEWARD_UPDATE_CHECK` | `on` | `off` stops the dashboard's daily release check (Settings → Updates). |
| `STEWARD_UPDATE_REPO` | `sujallchaudhary/steward` | Where release checks look (forks). |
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
