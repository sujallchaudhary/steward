# Deploying Steward (CI/CD)

```
push / PR ──> checks: typecheck · tests · dashboard build · migration drift · npm audit
                │
                └─> image: Docker build (pushed to ghcr.io only from main)
                       ├─> smoke: boots the real image against Postgres; /health, dashboard, API locked
                       └─> scan:  Trivy (fails on fixable HIGH/CRITICAL)
                                   │
main only ─────────────────────────┴─> deploy: ship compose files → backup DB → swap → health check → auto-rollback
```

The workflow lives in `.github/workflows/ci-cd.yml`, and the server side in `infra/deploy.sh`. Dependabot (`.github/dependabot.yml`) opens weekly update PRs for npm, Actions and Docker, and each one has to pass CI.

## One-time setup

### 1. The server (any small VPS: Hetzner CX22, DigitalOcean, …)
```bash
# as root
curl -fsSL https://get.docker.com | sh
adduser --disabled-password deploy && usermod -aG docker deploy
mkdir -p /opt/steward && chown deploy: /opt/steward
apt-get install -y age            # optional: encrypted backups
```
As `deploy`, create `/opt/steward/.env` from `.env.example` with production values:
- `PUBLIC_URL=https://your-domain`
- a strong `POSTGRES_PASSWORD`
- `APP_SECRET` (generate with `openssl rand -base64 32`; back it up, since saved credentials can't be decrypted without it)
- optionally `BACKUP_AGE_RECIPIENT`

Everything else (Claude, Telegram, WhatsApp, Google, spending caps) is set up in the dashboard after the first deploy. Sign in with the link the server prints on first start (`docker compose logs server | grep "Set up Steward"`), or run:
```bash
docker compose -f /opt/steward/infra/docker-compose.yml exec server node --import tsx apps/server/src/cli/login-link.ts
```
Variables you'd rather keep in `.env` still work and lock the matching dashboard field.

Point your domain's DNS at the server. The first deploy brings up Caddy, which gets the HTTPS certificate automatically.

Set your domain in `infra/Caddyfile` **in the repo**, since CI ships that file to the server.

### 2. A deploy SSH key
```bash
ssh-keygen -t ed25519 -f steward_deploy -N ""                 # on your Mac
ssh-copy-id -i steward_deploy.pub deploy@your-server
ssh-keyscan -t ed25519 your-server                          # → VPS_KNOWN_HOSTS (pins the host key)
```

### 3. GitHub: secrets and variables
Repository → Settings → Secrets and variables → Actions:

| Kind | Name | Value |
|---|---|---|
| Secret | `VPS_HOST` | server IP or hostname |
| Secret | `VPS_USER` | `deploy` |
| Secret | `VPS_SSH_KEY` | contents of `steward_deploy` (private key) |
| Secret | `VPS_KNOWN_HOSTS` | output of `ssh-keyscan` above |
| Secret | `VPS_PORT` | optional, default 22 |
| Variable | `PUBLIC_URL` | `https://your-domain` (post-deploy check) |
| Variable | `IMAGE_PLATFORMS` | optional: `linux/arm64` for ARM servers (e.g. Hetzner CAX) |

Settings → Environments → create **production**. Optionally add yourself as a required reviewer, so every deploy waits for one click.

No registry credentials are needed. CI uses its short-lived `GITHUB_TOKEN` to push, and to pull on the server: the token is sent over stdin and the server logs out right after pulling.

## Everyday use
- **Deploy:** merge or push to `main`. That's it.
- **Watch:** the Actions tab. The deploy job prints the server logs if the new version is unhealthy.
- **Roll back:** Actions → CI/CD → *Run workflow* → `image_tag` = the git SHA of a good commit. The server also rolls back on its own when a new image fails its health check.
- **Backups:**
  - Every deploy takes one first: encrypted if `BACKUP_AGE_RECIPIENT` is set, otherwise a private local dump; the last 5 are kept.
  - For nightly backups, add `scripts/backup.sh` to cron (instructions inside it).

## Rules that keep deploys safe
- **Migrations are forward-only and must be backward compatible.** Add tables and columns; drop or rename only in a later release, once nothing reads them. Then an automatic rollback of the app still works against the migrated database. CI fails if the schema changed without a committed migration.
- **Never commit `.env`.** `.dockerignore` keeps it out of images too.
- **Telegram outages** don't take the server down: the dashboard, API and background jobs keep running, and `/health` stays green.

## Running without CI
On the server, from a checkout:
```bash
docker compose -f infra/docker-compose.yml --profile app up -d --build
```
