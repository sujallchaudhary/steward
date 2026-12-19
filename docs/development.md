# Development

How to work on Steward's code. Read [architecture.md](architecture.md) first, and [CONTRIBUTING.md](../CONTRIBUTING.md) for the rules a pull request must follow. Before writing something that might already exist in open source, check [REUSE.md](REUSE.md).

## Setup

Requirements: Node 24 (`ts-fsrs` and the codebase need it) and git. Docker is only needed to run a real Postgres or the full stack.

```bash
npm install
npm test             # no database needed
npm run web:build && npm run preview   # the dashboard on demo data
```

To run the real server with Node:

```bash
cp .env.example .env          # set APP_SECRET (openssl rand -base64 32) and DATABASE_URL
npm run db:up                 # just Postgres (pgvector/pgvector:pg16) in Docker, on localhost:5432
npm run web:build && npm run dev   # server with file watching, loads .env
```

The server migrates the database on start and prints a one-time sign-in link on first run (or run `npm run login-link`). To work on the dashboard with hot reload, run `npm run web:dev` next to `npm run dev` and open `http://localhost:5173` (Steward detects that address; `PUBLIC_URL=http://localhost:5173` in `.env` makes the first sign-in link point there too).

## Commands

| Command | What it does |
|---|---|
| `npm test` | Vitest over `packages/*/test`, `apps/*/test` and `evals/test`. Each test file gets its own in-process Postgres (PGlite with pgvector) with all migrations applied. |
| `npm run test:watch` | Watch mode. |
| `npm run typecheck` | `tsc` over the server packages and, separately, the web app (its own DOM tsconfig). |
| `npm run web:build` | Typecheck and build the dashboard into `apps/web/dist`. |
| `npm run preview` | Dashboard on demo data with PGlite; scripted, or live with `ANTHROPIC_API_KEY`. The quickest visual check. |
| `npm run dev` / `npm start` | Run the server (with or without file watching). |
| `npm run db:generate` | Generate a migration after editing `packages/core/src/db/schema.ts`. |
| `npm run eval` | LLM eval scenarios against the real agent; compares with `evals/baseline.json`. `-- --dashboard-config` uses the AI settings saved in the dashboard (reads `DATABASE_URL` and `APP_SECRET`, read-only), `--id <scenario>` runs one, `--save-baseline` records a new baseline. |
| `npm run agent -- <cmd>` | The Mac agent CLI (`install`, `status`, `sync --dry-run`, `uninstall`). |
| `npm run login-link` | Print a one-time dashboard sign-in link. |

CI (`.github/workflows/ci-cd.yml`) runs `npm ci`, typecheck, tests, the dashboard build, a migration drift check and `npm audit --omit=dev --audit-level=high` on every push and pull request.

## Tests

- **Database tests** use `createTestDb()` from `@steward/core/testing`: a fresh PGlite instance with migrations applied, closed in `afterAll`. No Docker, no shared state.
- **Time is injected.** Services take `now: Date`, and the agent, jobs and HTTP app take a `now()` function. Never call `new Date()` deep inside logic; pass a fixed date in tests.
- **Model calls are faked** in unit tests with stub clients; see `packages/brain/test/agent.test.ts` and `providers.test.ts`.
- **The scheduler** has a property suite (`packages/core/test/schedule-properties.test.ts`, 10,000 seeded random days via `schedule-gen.ts`) plus scenario tests. Known greedy limitations are recorded as `it.fails`.
- **Privacy tests** guard the Mac agent's output (`apps/mac-agent/test/summarise.test.ts`: no titles or URLs) and the guardrails (`packages/core/test/guardrails.test.ts`). Keep them passing.

## Evals

`evals/` runs the real agent on scenarios that each encode a promised behaviour (capture, dates, no deletes, memory needing your words, learning approvals, weekly priorities, muting, safety…). Each scenario seeds a PGlite database, plays one or more user turns, then scores the result with code checks (database state, tool calls) and optionally a judge model.

```bash
npm run eval                                  # all 35 scenarios, ~$1–2 with Claude
npm run eval -- --tag safety                  # by tag
npm run eval -- --id capture-task-with-deadline
npm run eval -- --no-judge --concurrency 2
npm run eval -- --save-baseline               # write evals/baseline.json
```

It needs Claude credentials (`ANTHROPIC_API_KEY` or `ant auth login`; `STEWARD_PROVIDER=bedrock` with `AWS_REGION` for Bedrock). Results go to `evals/results/` (git-ignored). The run exits non-zero if a scenario that passed in `evals/baseline.json` now fails.

**Status:** no baseline has been committed yet. Run the evals before changing prompts, tools or models, and once a trusted baseline exists, compare against it.

## Migrations

- Edit `packages/core/src/db/schema.ts`, then `npm run db:generate`. Commit the generated SQL and snapshot in `packages/core/migrations/`.
- **Never hand-edit a migration that has been applied** anywhere.
- **Migrations must be backward compatible** (expand, then contract in a later release): add tables and columns; drop or rename only after a release in which nothing uses them. Automatic rollbacks in the optional deploy pipeline rely on the previous app version working against the migrated schema.
- CI fails if the schema changed without a committed migration.

## Adding a tool

Tools are how the model reaches your data. They live in `packages/brain/src/tools.ts` (domain), `tools-ops.ts` (ops) and `tools-calendar.ts` (calendar).

1. **Put the logic in a service** in `packages/core/src/services/*`, taking `db` and `now`. Domain data changes only through services.
2. **Define the tool** with `defineTool({ name, description, inputSchema: z.object({...}), run })`. Wrap the body in `guard(async () => …)` so errors become messages the model can recover from. Return compact text; show ids as 8-character short ids (`shortId`) and resolve inputs with `resolveId`.
3. **Classify it** in `tools.ts`: add read-only tools to `READ_ONLY_TOOLS`; add anything that edits memory, writes externally, involves money or sign-in, or messages the user's phone to `NOT_FOR_MCP`. Add a test asserting the classification (see `ops-tools.test.ts`, `calendar-tools.test.ts`).
4. **External writes** never happen in a tool: call `proposeApproval` and add an executor in `apps/server/src/approvals.ts`.
5. **Outside text** in results (web, calendar titles, audit entries) must be wrapped with `untrusted()`.
6. **Keep the tool list byte-stable**: no per-request values in names, descriptions or schemas (prompt caching). Add a line to `SYSTEM_PROMPT` in `prompts.ts` only if the model needs guidance on when to use it.
7. **Test it** against PGlite through `buildTools(ctx)` (see `brain-tools.test.ts`), and run `npm run eval` if it changes conversational behaviour.

All tools are audited automatically by `buildTools` (`withAudit`).

## Adding a detector (proactive feature)

New proactive behaviour is a new detector type plus buttons, not a new loop or timer.

1. **Add the type** to `DETECTOR_TYPES` in `packages/core/src/services/detectors.ts` and produce candidates in `detectMatters`: `{ key, type, impact, deadline?, evidence, summary, taskId? }`. Detectors are plain code with no model calls. `key` identifies the topic (one matter per key); `evidence` must hold only *material* fields, because the matter re-notifies only when its evidence hash changes.
2. **Buttons:** add a case to `buttonsFor` in `packages/brain/src/observer.ts`, and handle any new actions in `handleButton` (`apps/server/src/buttons.ts`), which both Telegram and WhatsApp use.
3. **Preparation:** if the model should prepare something specific, describe it in the observer's prepare prompt.
4. **Labels:** add a human label to `NUDGE_LABEL` in `apps/web/src/pages/Review.tsx` and the type map in `apps/web/src/pages/Inbox.tsx`.
5. **Don't touch delivery.** `decideDelivery` decides whether and when it's sent (mute, snooze, modes, quiet hours, "fewer of these", budget). The mute list accepts any `DETECTOR_TYPES` value automatically.
6. **Test** the detector with PGlite and a fixed `now` (see `packages/brain/test/proactive.test.ts`).

## Adding a connector setting

Settings are declared once and appear in the dashboard automatically.

1. **Add the field** to the right section of `SECTIONS` in `apps/server/src/config.ts`: `key`, `label`, `type` (`text`, `secret`, `select`, `number`), `env` (the override variable), optional `default`, `options`, `placeholder`, `help`, `showIf`, `choices`, and a zod `schema`. Add it to the matching `SectionValues` type. Cross-field rules go in `checkSection`.
2. **A new section** is stored automatically (as `config.<section>` in `integrations`), but needs a card in `connectorList` (`apps/server/src/http.ts`) and an entry in the `SECTION` map in `apps/web/src/pages/Connectors.tsx` (or a `<ConfigForm section=… />` on the Settings page).
3. **Read it at use time** with `config.get("<section>")`, never captured at startup. If a client depends on it, rebuild it in the `config.onChange` listener in `apps/server/src/index.ts`.
4. **Secrets are write-only:** `type: "secret"` is never returned by `view()`.
5. **Document it** in `.env.example` (commented-out override) and [configuration.md](configuration.md).
6. **Test** in `apps/server/test/config.test.ts`.

## Conventions

- TypeScript ESM on Node 24, run with `tsx`. Imports inside packages use `.ts` extensions. Workspace packages export `src/index.ts`; there's no build step except the dashboard.
- Fetch user-, model- or web-supplied URLs only through `safeFetch` (`apps/server/src/integrations/web.ts`).
- Proactive sends go through `recordingNotifier`; changes outside `/api` mutations call `bus.emit(...)`.
- Web app types in `apps/web/src/lib/api.ts` mirror the server JSON; update both together. Use the brand ramps and `--surface` / `--hairline` variables, not raw hex ([brand-guidelines.md](brand-guidelines.md)). Charts follow the dataviz conventions (fixed slot order, a table view).
- Telegram replies are plain text (no `parse_mode`); `chunkText` handles the 4,096-character limit.
- Ported third-party code keeps a header naming its origin and gets an entry in [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md); Apache-2.0 sources also go in [NOTICE](../NOTICE).
- `CLAUDE.md` holds the same rules in compact form for AI coding agents.
