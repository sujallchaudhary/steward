## What and why

<!-- What does this change, and why? Link the issue: "Closes #123". -->

## How it was tested

<!-- Tests added or changed, manual checks, screenshots from `npm run preview` for UI changes. -->

## Checklist

- [ ] `npm run typecheck`, `npm test` and `npm run web:build` pass
- [ ] Schema changes come with a generated, backward-compatible migration (`npm run db:generate`)
- [ ] Prompt, tool or model changes: `npm run eval` run, results noted above
- [ ] New tools are classified (`READ_ONLY_TOOLS` / `NOT_FOR_MCP`); external writes go through approvals
- [ ] No guardrail bypassed (audit log, spend cap, `untrusted()`, quote-verified memory, `safeFetch`, owner checks)
- [ ] Docs, `.env.example` and `CHANGELOG.md` (Unreleased) updated where behaviour or settings changed
- [ ] No secrets or real personal data in code, fixtures or screenshots
