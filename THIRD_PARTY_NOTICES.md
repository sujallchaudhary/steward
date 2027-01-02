# Third-party code

Steward is licensed under the Apache License 2.0 (see `LICENSE` and `NOTICE`). It vendors or ports code from the following open-source projects. Each ported file names its origin in a header comment.

## Tududi
- Source: https://github.com/chrisvel/tududi
- License: MIT. Copyright (c) Chris Veleris.
- Ported: `backend/modules/daily-plan/slots.js` → `packages/core/src/planning/slots.ts`

```
The MIT License (MIT)

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
associated documentation files (the "Software"), to deal in the Software without restriction,
including without limitation the rights to use, copy, modify, merge, publish, distribute,
sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or
substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT
NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES
OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

## nod
- Source: https://github.com/n8n-io/nod
- License: Apache-2.0. Copyright 2026 n8n GmbH. "This product includes software developed at n8n GmbH (https://n8n.io/)."
- Adapted:
  - `src/shared/untrusted.ts` → `untrusted()` in `packages/core/src/services/guardrails.ts`
  - Credential patterns from `src/server/redaction.ts` → `redactSecrets()` in the same file
  - `isQuietTime` / `deliveryTime` from `src/server/preferences.ts` → `packages/core/src/planning/quiet.ts`
  - Card-number check (issuer prefixes + Luhn, split digit runs) from `src/server/personal-data.ts` and `src/server/memory-tree.ts` → `containsSecret()` in `packages/core/src/services/guardrails.ts`
- Patterns only (no code): typed memories with validity, supersede-and-archive corrections, evidence counts, watermarked reflection and model-free memory upkeep → `packages/core/src/services/memory.ts`, `packages/brain/src/reflect.ts`
- Full license text: https://www.apache.org/licenses/LICENSE-2.0

## pi-ai (model catalog data)
- Source: https://github.com/earendil-works/pi (`packages/ai`, npm `@earendil-works/pi-ai`). License: MIT. Copyright (c) Mario Zechner.
- Used: the generated per-provider model data (`dist/providers/data/*.json`: ids, names, prices, context windows, input types) → trimmed into `packages/brain/src/catalog/models.json` by `scripts/update-model-catalog.mjs` (data only; the package's code is never installed or run). Provider list and onboarding flow follow nod's Models docs (see nod above).

## Dex (prompt ideas only, no code)
- Source: https://github.com/davekilleen/Dex. License: MIT.
- The date-accuracy rules, the "never invent results" rule, and confirm-before-creating for inferred commitments in `packages/brain/src/prompts.ts` are adapted from its CLAUDE.md and skills.
  - The proactivity design (one record per matter, evidence fingerprints, "model judges usefulness, code decides delivery", proactive allowance with worst-case reservation) follows `docs/src/content/docs/how-it-works/proactivity.md`; implemented independently in `packages/core/src/services/matters.ts` and `packages/brain/src/observer.ts`.

## Tududi (recurrence)
- Ported: `backend/modules/tasks/recurringTaskService.js` (date arithmetic) → `packages/core/src/planning/recurrence.ts`. MIT, as above.

## google-calendar-mcp (pattern)
- Source: https://github.com/nspady/google-calendar-mcp. License: MIT.
- Followed its OAuth refresh / `invalid_grant` handling in `apps/server/src/integrations/google.ts` (no code copied).

## activitywatch-mcp-server (pattern)
- Source: https://github.com/8bitgentleman/activitywatch-mcp-server. License: MIT.
- Its active-window AW query (window events intersected with not-AFK) is used in `apps/mac-agent/src/aw.ts`; the client is rewritten with fetch.

## screentime (used as-is, not vendored)
- Source: https://github.com/nichtlegacy/screentime (pinned commit c25696a). License: MIT.
- Users install it separately; `apps/mac-agent/src/screentime.ts` only reads its SQLite output (read-only).

## Baileys (dependency, used as-is)
- Source: https://github.com/WhiskeySockets/Baileys (npm `baileys`, pinned). License: MIT.
- Unofficial WhatsApp Web client for the WhatsApp channel. `apps/server/src/integrations/whatsapp-auth.ts` follows the record layout of its `useMultiFileAuthState`, stored in Postgres instead of files.

## nod (WhatsApp pattern, no code)
- The linked-device design (encrypted session in Postgres, single allowed number with LID resolution, dropping groups/status, backoff reconnects, time-boxed linking) follows nod's WhatsApp "linked" mode. Written independently.

## Inter and Geist Mono (fonts, used as-is)
- Sources: https://github.com/rsms/inter and https://github.com/vercel/geist-font, installed via Fontsource packages.
- License: SIL Open Font License 1.1. The fonts are bundled unmodified into the dashboard build.

## AI Elements (chat components, copied and adapted)
- Source: https://github.com/vercel/ai-elements (added with the `ai-elements` / shadcn CLI into `apps/web/src/components/ai-elements/`). License: Apache-2.0, Copyright 2023 Vercel, Inc.
- Used for the full-page chat (`apps/web/src/pages/Chat.tsx`) and its live turn view (`components/ChatTurn.tsx`: `reasoning.tsx`, `chain-of-thought.tsx`). Adapted: `message.tsx` loads only the code-highlighting markdown plugin; `chain-of-thought.tsx` takes a header icon; `reasoning.tsx` no longer passes the collapsible's props to the markdown renderer. Dependencies used as-is: streamdown and @streamdown/code (Apache-2.0, Vercel), use-stick-to-bottom (MIT), motion (MIT), nanoid (MIT), @radix-ui/react-use-controllable-state (MIT).

## shadcn/ui (components, copied and adapted)
- Source: https://github.com/shadcn-ui/ui (added with the `shadcn` CLI into `apps/web/src/components/ui/`, plus the `cn` helper package). License: MIT.
- Built on Radix UI primitives (https://github.com/radix-ui/primitives, MIT), cmdk (MIT) and sonner (MIT), used as dependencies.

## ChatGPT logo (brand asset, used as-is)
- Source: OpenAI's Sign in with ChatGPT button assets (https://developers.openai.com/assets/siwc/sign-in-buttons/chatgpt-logo-black.svg, linked from https://developers.openai.com/siwc/ui-ux-guidelines). ChatGPT and the ChatGPT logo are trademarks of OpenAI.
- Used only in the "Continue with ChatGPT" button and the ChatGPT plan notices (`apps/web/src/components/models/ChatGpt.tsx`), as OpenAI's branding guidelines for Sign in with ChatGPT describe. Not covered by Steward's license.
