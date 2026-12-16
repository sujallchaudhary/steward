# Security policy

Steward holds sensitive personal data, so security reports are very welcome.

## Reporting a vulnerability

**Please don't open a public issue, discussion or pull request for a vulnerability.**

Report it privately through GitHub Security Advisories:

1. Open the repository's **Security** tab.
2. Choose **Report a vulnerability**.
3. Describe the issue, the affected version or commit, and steps to reproduce. A proof of concept helps.

Only the maintainers can see the report. We'll acknowledge it, keep you updated in the advisory, and credit you in the fix unless you prefer otherwise. Steward is maintained by volunteers, so please allow reasonable time before any public disclosure; we'll agree on a date with you in the advisory.

## Supported versions

Steward is early (0.x). Only the latest release and the `main` branch receive security fixes. Please check that an issue still exists on `main` before reporting.

| Version | Supported |
|---|---|
| `main` | yes |
| latest 0.x release | yes |
| older releases | no |

## Scope

In scope: the code in this repository, including

- the server (`apps/server`): authentication and sessions, the owner checks on Telegram and WhatsApp, the HTTP API, MCP and ingest endpoints, approvals, runtime config and credential encryption, `safeFetch`;
- the agent and tools (`packages/brain`, `packages/core`): bypasses of guardrails such as quote-verified memory writes, the approval gate, the spending cap, MCP tool restrictions, the untrusted-content wrapper, or the secret filter, including through **prompt injection** from web pages, feeds, calendar events, transcripts or MCP clients;
- the Mac agent (`apps/mac-agent`): anything that makes window titles, URLs or other data beyond app/domain/seconds leave the Mac;
- the deployment files (`infra/`, `scripts/`): insecure defaults.

Out of scope:

- vulnerabilities in third-party services (Anthropic, OpenAI, Google, Telegram, WhatsApp…) or in dependencies, unless Steward uses them in an insecure way (please report those upstream; we track advisories with Dependabot and `npm audit`);
- WhatsApp banning a number that runs Steward: that's a documented risk of the unofficial client;
- attacks that need shell access to the host, the database, or `APP_SECRET`;
- a model producing a bad answer without crossing a guardrail;
- denial of service against your own self-hosted instance by its owner.

The threat model is described in [docs/privacy-and-security.md](docs/privacy-and-security.md).
