# Security Policy

SveltyCMS is built with defense in depth: a fail-closed API permission map, a linear WAF scan (not a WASM module), Argon2id passwords, AES-256-GCM, a SHA-256 audit chain, and session, API-key, magic-link, SSO, and WebAuthn sign-in. The unwired Policy-as-Code engine has been removed.

| Dimension             | Weight | Score | Detail                                                                                                                          |
| --------------------- | :----: | :---: | ------------------------------------------------------------------------------------------------------------------------------- |
| CVE Track Record      |  25%   |  100  | This run: `bun audit` 0 findings in 718 packages; OSV.dev 0 affected of 764                                                     |
| Cryptography          |  15%   |  100  | AES-256-GCM, Argon2id, HMAC-SHA-256, SHA-256 audit chain                                                                        |
| Auth & Session        |  20%   | 99.8  | Argon2id, CSPRNG, `__Host-` cookies, 2FA, lockout, user-agent step-up, WebAuthn ceremony. Back-channel logout is process-local. |
| Input Validation      |  15%   | 99.8  | Linear WAF scan, Valibot, DOMPurify, private-field redaction on read                                                            |
| Disclosure & Response |  10%   |  100  | security.txt (RFC 9116), staged disclosure, incident runbook, secrets inventory                                                 |
| Dependency Hygiene    |  15%   |  100  | `bun audit` and OSV.dev in `bun run risk:audit`                                                                                 |

**Weighted: 99.93/100 (~99.9%)** — self-assessed on 2026-09-29 with `bun run risk:audit` (5/5) and `bun run test:security` (19 files, 343 tests). This is not a penetration test. A dated third-party test is still open. Method and residuals: [docs/reference/security/index.mdx](./docs/reference/security/index.mdx).

📖 **Full Security Docs**: [docs/reference/security/index.mdx](./docs/reference/security/index.mdx)  
🛡️ **WAF and middleware**: [docs/reference/security/policy-as-code-and-wasm.mdx](./docs/reference/security/policy-as-code-and-wasm.mdx)  
🔑 **Secrets Inventory**: [docs/reference/security/secrets-inventory.mdx](./docs/reference/security/secrets-inventory.mdx)  
🛡️ **API Security**: [docs/reference/security/api-security.mdx](./docs/reference/security/api-security.mdx)  
📋 **Security.txt**: [static/.well-known/security.txt](./static/.well-known/security.txt)  
🇪🇺 **EU Directive 2006/114/EC Compliant**: All competitive comparisons use verifiable public data.

## Advisory and evidence

- **Security case (dated evidence map)**: [docs/reference/security/security-case.mdx](./docs/reference/security/security-case.mdx)
- **External assurance readiness (penetration test, SLSA L3)**: [docs/reference/security/penetration-test-readiness.mdx](./docs/reference/security/penetration-test-readiness.mdx)
- **Advisory process**: [docs/reference/security/advisory-process.mdx](./docs/reference/security/advisory-process.mdx)
- **Patch latency**: [docs/reference/security/patch-latency.mdx](./docs/reference/security/patch-latency.mdx)

As of 2026-12-23, an external penetration test **has not been performed**. The machine-readable record in [`scripts/security/external-validation.json`](./scripts/security/external-validation.json) shows `pending` for the penetration test, `tracked` for the OpenSSF Scorecard (8.45/10), and `achieved` at SLSA Build Level 2 with `enabled` Sigstore-backed release attestations (`.github/workflows/auto-release.yaml`). SveltyCMS is an open-source project and does **not** offer monetary bounties or run a bug-bounty programme. The engagement plan, environment bootstrap, RFP checklist, coordinated-disclosure process, and the remaining SLSA L3 work are in the [external assurance readiness pack](./docs/reference/security/penetration-test-readiness.mdx). Internal scanner and regression results are self-assessments, not an audit.

### AI-assisted security

- AI tools may draft triage notes, regression tests, threat models, and advisory text.
- A named human maintainer reviews and signs every security fix before merge.
- Model output is untrusted input and is reviewed like any external contribution.
- No secrets, credentials, or customer data are sent to models.
- Self-assessments are labelled; model output is not presented as independent validation.

## Supported Versions

Security support follows the **latest tagged release on `main`**. `next` is supported for
pre-release testing only. **No LTS branch is maintained:** security fixes are not backported
to older minor or patch releases, so operators must upgrade to the latest release to receive
them. End-of-support for a release is the publication of its successor.

| Version                        | Supported                                     |
| ------------------------------ | --------------------------------------------- |
| Latest release on `main` (0.x) | :white_check_mark:                            |
| `next`                         | :white_check_mark: (pre-release testing only) |
| Older tags / branches          | ❌                                            |

## Reporting a Vulnerability

**Preferred method (private & recommended):**

1. Go to the [Security tab](https://github.com/SveltyCMS/SveltyCMS/security/advisories) → **Report a vulnerability**
2. Use the private form (GitHub will notify only maintainers)

**Alternative:**
Email security@sveltycms.com (PGP key available on request).

**Machine-readable endpoint:** [`/.well-known/security.txt`](https://sveltycms.com/.well-known/security.txt) (RFC 9116) points to this policy.

**What to include:**

- A clear summary and impact statement (for example unauthenticated access, data leak, or remote code execution).
- Affected version, branch, or commit SHA, and the environment or configuration needed to reproduce it.
- Step-by-step reproduction with a minimal, non-destructive proof of concept.
- Whether the issue is already public or has been reported elsewhere.
- Redacted logs or screenshots, if useful.
- Your preferred credit name and contact, or a request for anonymity.

**Report quality:**

- Use test accounts on your own deployment; never access, modify, or retain another person's data.
- Keep the proof of concept minimal; stop and report immediately if you encounter credentials or personal data.
- Do not run automated scanning against shared infrastructure without prior approval; describe the tools and request rate limits first.
- Redact secrets, tokens, cookies, and personal data from logs and screenshots.
- Explain any precondition that limits real-world exploitability.

We aim to reply within **48 hours** and fix critical issues within **7 days**. See [Scope](#scope) and [Safe Harbor](#safe-harbor).

## Staged Disclosure Timeline (coordinated)

Follows the coordinated-disclosure model used by mature OSS CMS projects: reporters get credit, fixes ship before public details, and the community gets a complete advisory at patch time.

| Severity                                   | Initial reply | Fix window | Advisory publication                                      |
| ------------------------------------------ | ------------- | ---------- | --------------------------------------------------------- |
| **Critical** (RCE, auth bypass, data leak) | 48h           | 7 days     | GHSA + release notes at patch time; full details same day |
| **High** (privilege escalation, XSS, SSRF) | 48h           | 30 days    | GHSA + release notes at patch time                        |
| **Medium/Low**                             | 72h           | 90 days    | Coordinated with reporter; GHSA on patch                  |

- **Embargo**: public disclosure of a non-public report is expected to wait for the fix (or 90 days, whichever is earlier) so users can patch.
- **Missed window**: if a fix window is at risk, the reporter is notified before the deadline and the advisory records the revised date; a missed SLA is reported on the [patch-latency page](https://docs.sveltycms.com/reference/security/patch-latency), not silently extended.
- **Credit**: reporters are credited in release notes and this file unless they prefer anonymity.
- **Retest**: critical and high fixes are retested with the reporter where practical before the advisory is published.

## Scope

**In scope:**

- The latest tagged release on `main` and the `next` branch: `src/`, `scripts/`, `tests/`, `config/`, and `static/`.
- A running deployment configured from this repository, tested with your own test accounts and test data.
- Authentication and sessions, 2FA, magic links, SSO (SAML 2.0 and OIDC), WebAuthn/passkeys, RBAC, field-level access control, row ownership, and tenant isolation.
- REST and GraphQL APIs, API keys and tokens, file uploads and media handling, SVG processing, SSRF/egress controls, WebSockets, rate limiting, WAF, setup gating, and the testing-API gate.
- Backup/restore, migration, and plugin sandbox paths where they can be reached from the documented interface.

**Out of scope:**

- Third-party dependencies, unless you demonstrate an exploitable integration.
- Social engineering, phishing, physical access, and testing of third-party identity providers or supplier systems.
- Denial of service, stress testing, or resource exhaustion that degrades shared infrastructure.
- Production or customer deployments, or accessing, modifying, or retaining data that is not yours.
- Automated scanning without prior approval, spam, and public disclosure before the coordinated window.
- Unsupported older tags or branches.

For an independent penetration test, the broader engagement scope (including the database matrix, Redis fallback, and warm lanes) is in the [external assurance readiness pack](./docs/reference/security/penetration-test-readiness.mdx).

## Safe Harbor

We consider good-faith security research that follows this policy to be authorized research. To the extent permitted by applicable law, we will not initiate legal action or refer the matter to law enforcement for accidental or good-faith violations of this policy, and we will not pursue civil claims for such research. If a third party initiates legal action against you for research conducted in accordance with this policy, we will make it clear that the research was considered authorized.

This commitment applies only to in-scope targets and does not authorize testing of third-party systems, access to customer data, destructive testing, denial of service, or activity that is unlawful or violates another party's rights. If you are unsure whether an action is permitted, contact [security@sveltycms.com](mailto:security@sveltycms.com) before testing.

## Responsible Disclosure

SveltyCMS is an open-source project and does **not** offer monetary bounties or operate a bug-bounty programme. We recognize valid reports through non-monetary credit:

- **Credit**: named in release notes, the Security Advisory, and this file (unless you prefer anonymity).
- **Hall of Fame**: listed on [sveltycms.com/security/hall-of-fame](https://sveltycms.com/security/hall-of-fame).
- **Swag**: SveltyCMS stickers and merchandise for critical findings.
- **Advisory acknowledgement**: your name or handle in the published advisory when you agree to be credited.

### Disclosure rules

- Report in good faith and stay within the [scope](#scope).
- The vulnerability must affect the latest tagged release on `main` or the `next` branch, not only older tags.
- No automated scanning without prior approval — contact [security@sveltycms.com](mailto:security@sveltycms.com) first.
- Allow 90 days before public disclosure (see the [staged timeline](#staged-disclosure-timeline-coordinated) above), or earlier if a fix ships first.
- Do not extort, threaten disclosure, or demand payment; coordinated disclosure is the only supported path.

## Key Rotation

Bootstrap secrets in `config/private.ts` and DB-driven secrets managed via System Settings UI should be rotated periodically. See [secrets-inventory.mdx](./docs/reference/security/secrets-inventory.mdx) for the full inventory.

| Secret              | Rotation       | Procedure                                            |
| ------------------- | -------------- | ---------------------------------------------------- |
| `JWT_SECRET_KEY`    | Every 90 days  | Generate new CSPRNG key → all sessions invalidated   |
| `ENCRYPTION_KEY`    | Every 180 days | Re-encrypt sensitive data with new key               |
| `RATE_LIMIT_SECRET` | Every 90 days  | Update key → existing rate limit states remain valid |
| `TEST_API_SECRET`   | Every 30 days  | Rotate in CI environment variables                   |
| SAML signing keys   | Every 180 days | Regenerate -> update IdP metadata                    |
| **API Keys**        | Every 90 days  | Create new key → update service → revoke old key     |

```bash
# Generate a new CSPRNG secret (Bun / Node.js)
bun -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

After rotation, verify: `bun run check && bun run test:unit`

Thank you for helping keep SveltyCMS safe! ❤️
