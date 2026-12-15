# Setting up time tracking (Mac + iPhone)

Steward sees about 80% of your day without you logging anything:

| Source | What it gives | When it arrives |
|---|---|---|
| **Mac** via ActivityWatch | Active app per 15 min, browser **domain** (not URL), idle time | Every 15 min |
| **iPhone Screen Time** (synced to your Mac) | Time per iPhone app | A few hours late (Apple's sync) |
| **iPhone Shortcuts** | Wake-up, Focus on/off, distracting apps opened/closed | Instantly |
| **Google Calendar** | Meetings | Every 10 min |
| **Evening check-out** | Fills the gaps ("what happened 15:00–17:00?") | Once a day |

## What leaves your devices

The Mac agent sends only, per 15-minute slot: **app name or iPhone bundle id, web domain, seconds**. It never sends window titles, URLs or paths (`github.com`, never `github.com/you/secret-repo`), and incognito or private tabs show up only as "private".

To check exactly what would be sent, run `npm run agent -- sync --dry-run`. Nothing is sent in dry-run mode.

To hide an app or site completely, add it to `~/.steward/agent.json`:
```json
"redact": { "apps": ["Banking App"], "domains": ["mybank.com", "health-portal.example"] }
```
Its time is still counted, but only as "private". Password managers are redacted by default.

## 1. Mac (≈10 minutes)

1. **Install ActivityWatch.** Run `brew install --cask activitywatch`, open it, and allow it to start at login. The version must be 0.14 or newer.
2. **Grant permissions.** In System Settings → Privacy & Security:
   - **Accessibility:** add ActivityWatch so it can see the active app.
   - **Automation:** allow ActivityWatch to control your browser if asked; this lets it read the site.
3. **Install the browser extension.** Add aw-watcher-web from your browser's extension store (Chrome, Brave, Edge or Firefox). Safari is covered by ActivityWatch itself.
4. **Optional, for iPhone Screen Time:**
   - On the iPhone: Settings → Screen Time → turn on **Share Across Devices**.
   - On the Mac, install the `screentime` tool (MIT; it reads Apple's Screen Time data locally):
     ```bash
     curl -LsSf https://astral.sh/uv/install.sh | sh        # if you don't have uv
     uv tool install git+https://github.com/nichtlegacy/screentime@c25696a3ddac32058ae809f63c04e2bfc0c8dc0f
     screentime setup                                        # skip InfluxDB / Home Assistant
     ```
     Give **Full Disk Access** to your terminal and to the Python interpreter that `screentime setup` prints. Then run `screentime doctor` to check.

     For privacy, set `[lookup] enabled = false` in its config so unknown app ids are never looked up on the App Store.
5. **Install the Steward agent.** In the dashboard, open Connectors → Mac → **Add Mac**, then run the command it shows from this repo:
   ```bash
   npm run agent -- install --server https://your-steward --token stw_mac_… --name "MacBook"
   npm run agent -- status          # ✓ activitywatch, ✓ browser, ✓ screentime, ✓ server
   ```
   The agent runs every 15 minutes through launchd and logs to `~/.steward/agent.log`. To remove it, run `npm run agent -- uninstall`.

## 2. iPhone Shortcuts (≈10 minutes)

Shortcuts give Steward instant signals; Screen Time fills in the full picture later.

First, open Connectors → iPhone → **Add iPhone** and copy the token. Each automation then uses the same action:

> **Get Contents of URL**
> - URL: `https://your-steward/ingest/event`
> - Method: **POST**
> - Headers: `Authorization` = `Bearer stw_ios_…`
> - Request Body: **JSON**, with the fields below

Create these in **Shortcuts → Automation → New Automation**. Choose **Run Immediately** and turn off **Notify When Run**.

| Automation trigger | JSON body | Why |
|---|---|---|
| **Sleep → Waking Up** (or **Focus → Sleep → When Turning Off**) | `{"event": "wake"}` | Starts your morning brief when you actually wake up |
| **Focus → Work → When Turning On** | `{"event": "focus_on", "focus": "Work"}` | Optional: Steward holds back non-urgent nudges |
| **App → Instagram (+ YouTube, X, Reddit…) → Is Opened** | `{"event": "app_open", "app": "Instagram"}` | Real-time drift signal |
| **App → same apps → Is Closed** | `{"event": "app_close", "app": "Instagram"}` | Closes the session |

In the app automations you can pick several apps at once. Use the **Shortcut Input → App Name** variable as `app`.

Keep it to 3–5 apps you actually get lost in. Shortcuts can be flaky on iOS 26 (missed or duplicate events), so Steward treats them as hints and never as the source of truth.

## How Steward uses it

- **Morning brief** starts on your wake signal (between 04:30 and 12:00), or at the scheduled time if no signal arrives.
- **Evening check-out** shows how the day went and asks about the biggest untracked period. Time inside a declared break is never asked about.
- **Drift check-in.** It fires only when all of these hold: at least 45 of the last 75 minutes were leisure, none of it inside a declared break, you're not in any mode, and planned work is waiting.
  - At most once per 3 hours.
  - Its buttons are *It's a break* (relabels that time as intentional), *Back to it (45m)*, and *Leave me be*.
  - On a day with nothing planned, it stays silent.
- **Time page.** Your day in 15-minute blocks, categories, top apps and sites. Change a category there, or tell Steward ("count coursera.org as learning"); past days update too.
- **Retention.** Raw 15-minute blocks are deleted after 90 days.

## Troubleshooting

| Symptom | Fix |
|---|---|
| Connectors shows the Mac as **stale** | The agent hasn't reported for 60+ min. Check `~/.steward/agent.log`, then run `npm run agent -- status`. |
| `activitywatch: stale` | macOS often silently drops the Accessibility permission after updates: remove ActivityWatch from Accessibility and add it again. |
| `browser: missing` | Install aw-watcher-web. Without it, browser time shows as the browser app only. |
| `screentime: missing/stale` | Turn on Share Across Devices on the iPhone, re-grant Full Disk Access (it resets when uv upgrades Python), then run `screentime doctor`. |
| An app is in the wrong category | Fix it on the Time page; your correction always beats the automatic one. |
