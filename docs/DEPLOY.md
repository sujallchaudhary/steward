# Running Steward

Steward runs the same way everywhere: Docker starts Postgres and the server, and you set up
everything else (AI provider, Telegram, WhatsApp, Google…) in the dashboard. Start on your own
computer; move to a server later if you want it always on. Your data moves with one backup file.

| | Your computer | Any cloud server |
|---|---|---|
| Command | `./scripts/setup.sh` | `./scripts/setup.sh cloud your-domain.com` |
| Dashboard | http://localhost:8080 | https://your-domain.com (automatic certificate) |
| Needs | Docker | a Linux VM (2 GB RAM or more), Docker, a domain pointing at it |
| Always on | only while the computer is awake | yes |

Both need internet for your AI provider, Telegram and WhatsApp (unless you run a local model). Neither needs GitHub, CI or a cloud account.

## 1. On your computer

Requirements: [Docker](https://docs.docker.com/get-docker/) (Docker Desktop on macOS and Windows; on Windows run the commands in WSL), and git.

```bash
git clone <this repo> steward && cd steward
./scripts/setup.sh
```

The script creates `.env` with fresh secrets (first run only), builds and starts everything, waits until
it's healthy and prints a one-time sign-in link. Then, in the dashboard:

1. **Connectors → AI model:** a Claude API key, Amazon Bedrock, or another provider. Press *Test connection*.
2. **Connectors → Telegram** and/or **WhatsApp:** connect the chat app(s) you want to use.
3. Optional: voice notes, Google Calendar, semantic memory, Nace, and the spending caps under Settings.

Step-by-step instructions for each: [getting-started.md](getting-started.md). Every setting: [configuration.md](configuration.md).

**Everyday commands**
```bash
./scripts/compose.sh logs -f server   # what it's doing
./scripts/compose.sh down             # stop (data is kept)
./scripts/setup.sh                    # start again, or update after `git pull`
npm run login-link                    # a new sign-in link (or: ./scripts/compose.sh exec server node --import tsx apps/server/src/cli/login-link.ts)
./scripts/backup.sh                   # back up the database to backups/
```

**Reaching it from your phone.** Telegram and WhatsApp work from anywhere: Steward fetches its own
messages, so no ports need opening. For the *dashboard* (and the Mac agent or iPhone Shortcuts from other devices):
- same Wi-Fi: add `STEWARD_BIND=0.0.0.0` and `PUBLIC_URL=http://<your-computer's-LAN-IP>:8080` to `.env`, then re-run `./scripts/setup.sh`;
- anywhere, privately: a private network such as Tailscale, with `PUBLIC_URL` set to the address it gives your computer.

**Things to know when running on a laptop.** Rituals and nudges only happen while it's awake and
Docker is running (Docker Desktop can start at login). Google sign-in works with `http://localhost`
redirect URIs. Register the URI shown on the Google Calendar card.

**Without Docker (development).** Node 24 and Postgres 16 with the pgvector extension:
```bash
cp .env.example .env    # set APP_SECRET and DATABASE_URL
npm install && npm run web:build && npm run dev
```
`npm run db:up` starts just the Docker Postgres if you have Docker but want to run the server with Node.

## 2. On a cloud server (any provider)

Any Linux machine you can SSH into works: AWS, Google Cloud, Azure, DigitalOcean, Hetzner, a
home server. Size: 2 GB RAM or more. ARM or x86.

1. Point a domain (or subdomain) at the server's public IP with a DNS **A record**.
2. Open ports **80** and **443** (and 22 for SSH); nothing else.
3. Install Docker and git, then:
   ```bash
   git clone <this repo> steward && cd steward
   ./scripts/setup.sh cloud steward.your-domain.com
   ```
   Caddy gets the HTTPS certificate on its own. The server and Postgres are only reachable through it.
4. Open the sign-in link it prints and set things up in the dashboard, as above. In Google Cloud,
   change the OAuth redirect URI to `https://steward.your-domain.com/connectors/google/callback`.

On AWS with Amazon Bedrock, you can attach an IAM role to the instance (Bedrock invoke permissions)
and leave the AWS keys empty in Connectors → AI model.

**Update:** `git pull && ./scripts/setup.sh` (it remembers cloud mode and your domain).

### Moving from your computer to a server

```bash
# on your computer
./scripts/backup.sh                                  # → backups/steward-<time>.sql.gz
scp backups/steward-<time>.sql.gz you@server:steward/backups/
grep APP_SECRET .env                                 # copy this value
```
```bash
# on the server, after ./scripts/setup.sh cloud <domain>
nano .env                                            # replace APP_SECRET with the one from your computer
RESTORE_YES=1 ./scripts/restore.sh backups/steward-<time>.sql.gz
./scripts/setup.sh                                   # restart with the restored data
```
Keeping the same `APP_SECRET` matters: saved credentials (Claude key, Telegram token, WhatsApp
session) are encrypted with it. Then stop the copy on your computer (`./scripts/compose.sh down`)
so two Stewards don't answer the same Telegram bot or WhatsApp number.

## 3. Optional: automatic deploys from GitHub

If you keep your copy on GitHub, `.github/workflows/ci-cd.yml` can test every push, build an image,
smoke-test and scan it, and deploy `main` to your server with a backup first and an automatic rollback.

```
push / PR ──> checks: typecheck · tests · dashboard build · migration drift · npm audit
                └─> image (pushed to ghcr.io only from main) ─┬─> smoke: boots the real image
                                                              └─> scan: Trivy
main + DEPLOY_ENABLED ────────────────────────────────────────> deploy: backup → swap → health check → rollback
```

Without the setup below, CI still runs checks, builds and scans; it just doesn't deploy.

1. Set up the server once with `./scripts/setup.sh cloud <domain>` (section 2), as a user in the `docker` group.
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

## Backups and restore

- `./scripts/backup.sh` writes `backups/steward-<time>.sql.gz` and keeps 14 days. Nightly via cron:
  `15 3 * * * cd /path/to/steward && ./scripts/backup.sh >> backups/backup.log 2>&1`
- **Encrypt** on servers: install [age](https://github.com/FiloSottile/age), run `age-keygen -o steward-backup.key`
  on a machine you trust, and put its public key in `.env` as `BACKUP_AGE_RECIPIENT=age1…`. Keep the key off the server.
- **Off-site:** set `BACKUP_RCLONE_REMOTE` (any [rclone](https://rclone.org) remote).
- **Restore:** `./scripts/restore.sh <file> [age-key]`. It replaces the current data and restarts the server,
  which migrates an older backup forward.
- Every automatic deploy also takes a backup first (last 5 kept).
- Back up `.env` too (at least `APP_SECRET`), somewhere safe like a password manager.

## Rules that keep updates safe

- **Migrations are forward-only and backward compatible.** Add tables and columns; drop or rename
  only in a later release. A rollback of the app then still works against the migrated database. CI
  fails if the schema changed without a committed migration.
- **Never commit `.env`.** `.dockerignore` keeps it out of images too.
- Telegram or WhatsApp outages don't take the server down: the dashboard, API and jobs keep running.
