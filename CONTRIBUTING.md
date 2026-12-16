# Contributing to Steward

Thanks for your interest. Steward is a small, opinionated, single-user project; contributions that keep it calm, private and dependable are very welcome. By participating you agree to the [Code of Conduct](CODE_OF_CONDUCT.md).

## Before you start

- **Bugs:** open an issue with the bug report template. For security problems, follow [SECURITY.md](SECURITY.md) instead; don't open a public issue.
- **Features:** open an issue with the feature request template *before* writing code, describing the problem rather than the solution. Steward deliberately leaves things out (multi-user, streaks and gamification, a "teach me" mode, unbounded learning queues, nudges decided by the model), so a short discussion saves wasted work.
- **Small fixes** (typos, docs, obvious bugs) can go straight to a pull request.

## Setup

Requirements: Node 24 and git. Docker is optional (only for a real Postgres or the full stack).

```bash
git clone <your fork> steward && cd steward
npm install
npm test
npm run web:build && npm run preview     # dashboard on demo data, no Docker or API key
```

To run the real server, see [docs/development.md](docs/development.md#setup).

## Checks that must pass

CI runs these on every pull request; run them locally first:

```bash
npm run typecheck   # server packages + web app
npm test            # vitest with PGlite (in-process Postgres)
npm run web:build   # dashboard builds
```

Also:
- If you changed `packages/core/src/db/schema.ts`, run `npm run db:generate` and commit the migration. CI fails on schema drift.
- If you changed prompts, tools or model routing, run `npm run eval` (needs Claude credentials or `-- --dashboard-config`, about $0.55–1.50) and mention the result in the pull request.
- For UI changes, include a screenshot from `npm run preview`.

## Architecture rules

The full list is in [CLAUDE.md](CLAUDE.md) and [docs/architecture.md](docs/architecture.md). The ones reviewers check most:

- **Domain data changes only through services** (`packages/core/src/services/*`). The model reaches them only through typed tools (`packages/brain/src/tools*.ts`), which are audited. New tools must be classified as read-only and/or `NOT_FOR_MCP`.
- **Deterministic before LLM.** Rules, triggers, budgets, ranking, timetables and review numbers are plain code; the model writes language and makes judgment calls. Never let the model invent times or numbers, or decide whether a nudge is delivered.
- **Services take `now: Date`.** No `new Date()` deep in logic.
- **Prompt caching:** keep `SYSTEM_PROMPT` and the tool list byte-stable; per-request state goes in the state snapshot. History is replayed as plain text only.
- **Guardrails are features:** the audit log, spend cap, no delete tools, `untrusted()` wrapping of outside text, quote-verified memory writes. Don't bypass them.
- **External writes** go through `proposeApproval` and an executor in `apps/server/src/approvals.ts`, never directly from a tool.
- **URLs** from users, the model or the web are fetched only through `safeFetch`.
- **Proactive features** are a new detector type plus buttons, not a new loop. Proactive sends go through `recordingNotifier`.
- **Runtime config:** new settings are fields in `SECTIONS` (`apps/server/src/config.ts`), read at use time with `config.get()`.
- **Tracking privacy:** only app/bundle id, domain and seconds per 15 minutes may leave the Mac.
- **Migrations** are forward-only and backward compatible (expand, then contract later). Never edit an applied migration.
- **Product limits** (3 active learning tracks, 5 queued per track) are decisions, not bugs.

Guides for common changes (a tool, a detector, a connector setting) are in [docs/development.md](docs/development.md).

## Code style

- TypeScript ESM on Node 24; imports inside packages use `.ts` extensions. Match the style of the surrounding code; there's no separate formatter config beyond [.editorconfig](.editorconfig).
- Keep comments for the *why*. Keep functions small and testable; put pure logic in `packages/core/src/planning`.
- Tests for new behaviour, using `createTestDb()` and a fixed `now`.
- User-facing text follows the voice in [docs/brand-guidelines.md](docs/brand-guidelines.md): short, direct, kind, absolute dates, never moralising.
- Third-party code you port keeps a header naming its origin and gets an entry in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) (and [NOTICE](NOTICE) for Apache-2.0 sources). Only port code under licenses compatible with Apache-2.0.

## Commits and pull requests

- Write commit subjects in the imperative or as a short description of the change, capitalised, without a trailing period, under about 72 characters (e.g. "Pin things to a time from chat"). Use the body for the *why* and notable details, as bullet points if helpful.
- One logical change per pull request; keep unrelated refactors out.
- Fill in the pull request template, link the issue, and update docs (`docs/`, `.env.example`, `CHANGELOG.md` under "Unreleased") when behaviour or settings change.
- Never commit `.env`, keys or real personal data. Test fixtures and demo data use fictional names and placeholder numbers.

## License

By contributing, you agree that your contributions are licensed under the [Apache License 2.0](LICENSE), the project's license.
