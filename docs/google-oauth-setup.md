# Built-in "Sign in with Google": maintainer setup

This page is for **the maintainer** of the Steward project. Users don't need it: with the built-in
client in place, they just press **Sign in with Google** on Connectors → Google Calendar.

## How it works

Steward ships the id and secret of one Google OAuth client of type **Desktop app** (an "installed
application"). Google treats installed-app clients as public: their secret
[is not treated as a secret](https://developers.google.com/identity/protocols/oauth2#installed),
so it may sit in this open-source repo. The sign-in is protected by:

- **PKCE (S256)**: every sign-in has a fresh code verifier that never leaves the user's server; a
  stolen authorization code is useless without it.
- **A single-use `state`** (random, in memory, 15 minutes), checked on return.
- **A loopback redirect** (`http://127.0.0.1:<port>/connectors/google/callback`, or the
  `localhost` address the dashboard is open on). Desktop clients accept any loopback port, so one
  client works for every install, wherever it runs:
  - Dashboard open on the same machine as Steward (`http://localhost:8080`): Google sends the browser
    straight back to Steward, which finishes the sign-in.
  - Dashboard on another device or behind a domain: Google's last step lands on
    `http://127.0.0.1:8080/…`, which doesn't load on that device. The dashboard shows a **Paste the
    address from your browser** box; the server checks the pasted address (host 127.0.0.1/localhost,
    path, matching unused state) and finishes the sign-in.

Tokens are stored encrypted on the user's server, with the id of the client that issued them
(refresh tokens only work with that client). If a user switches between the built-in client and
their own, Steward asks them to sign in again.

Users who prefer their own Google Cloud project can still paste a Web application client under
**Advanced: use your own Google Cloud client** (or set `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`);
their own client always wins.

## 1. Create the Google Cloud project

1. Open <https://console.cloud.google.com/>, create a project named **Steward**.
2. **APIs & Services → Library**: enable **Google Calendar API** and **YouTube Data API v3**.

## 2. OAuth consent screen (Google Auth Platform)

1. **Branding**
   - App name: **Steward**
   - User support email and developer contact: a project address you check.
   - App logo: `site/public/apple-touch-icon.png` (optional; a logo triggers brand verification).
   - App home page: `https://sujallchaudhary.github.io/steward/`
   - Privacy policy: `https://sujallchaudhary.github.io/steward/privacy.html` (`site/public/privacy.html`)
   - Terms of service: optional (can link the Apache-2.0 licence).
   - Authorized domains: `sujallchaudhary.github.io` (verify ownership in Google Search Console if asked;
     a GitHub Pages site can be verified with an HTML file or meta tag in `site/public/`).
2. **Audience**: User type **External**.
3. **Data access** → add scopes:

   | Scope | Why | Sensitivity |
   |---|---|---|
   | `openid`, `.../auth/userinfo.email` | Show which account is connected | non-sensitive |
   | `.../auth/calendar.readonly` | Plan the day around events | **sensitive** |
   | `.../auth/youtube.readonly` | Read the "Learn Later" playlist | **sensitive** |
   | `.../auth/calendar.events` | Time-blocking, only when the user turns it on, each change approved | **sensitive** |

   None of these are *restricted* scopes, so no third-party security assessment (CASA) is needed.
4. **Publish the app: Audience → Publishing status → Publish app (In production).** In Testing mode,
   refresh tokens expire after **7 days** and only listed test users can sign in.

## 3. Create the Desktop client

1. **Clients → Create client → Application type: Desktop app**, name "Steward (built-in)".
2. Copy the client ID (ends in `.apps.googleusercontent.com`) and the client secret (`GOCSPX-…`).
3. Put them in `apps/server/src/integrations/google-client.ts`:

   ```ts
   export const SHARED_GOOGLE_CLIENT_ID = "1234…apps.googleusercontent.com";
   export const SHARED_GOOGLE_CLIENT_SECRET = "GOCSPX-…";
   ```

   Commit, release. (For testing a build without committing them, set
   `STEWARD_GOOGLE_SHARED_CLIENT_ID` and `STEWARD_GOOGLE_SHARED_CLIENT_SECRET` in the server's
   environment; they override the constants.)

No redirect URIs are registered for a Desktop client: loopback addresses on any port are allowed.

## 4. Verification

Until Google verifies the app for its sensitive scopes:

- Users see a **"Google hasn't verified this app"** warning and must click *Advanced → Go to Steward
  (unsafe)*.
- The app is capped at **100 users** (lifetime, across all installs, counted per Google account).

Submit for verification from **Verification Center** once the branding is final. Checklist:

- [ ] Home page and privacy policy are live on the authorized domain and the privacy policy names the
      Google data used, says it stays on the user's own server, and states Limited Use compliance.
- [ ] Domain ownership verified in Search Console.
- [ ] Each sensitive scope has a justification (the table above) and is the narrowest that works
      (`calendar.events`, not `calendar`; `youtube.readonly`, not `youtube`).
- [ ] A demo video (unlisted YouTube) showing: the Google sign-in with the consent screen in English and
      the client id visible in the address bar, the Calendar card listing events, the YouTube "Learn
      Later" playlist syncing, and "Enable time-blocking" with an approval before an event is created.
- [ ] App is In production (not Testing).
- [ ] Brand verification (name, logo) passes; it usually takes a few business days, sensitive-scope
      review a few weeks.

Users can always avoid the warning by using their own Google Cloud client (Advanced section), and
YouTube Learn Later also works with no Google sign-in at all, from an unlisted or public playlist link.
