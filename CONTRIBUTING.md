# Contributing to SveltyCMS

Thank you for helping build SveltyCMS. This file is the router: it gets you from a clone to a pull request and points at the detailed guides. The complete engineering rulebook is [`AGENTS.md`](./AGENTS.md).

New here? The [Contributor Handbook](https://docs.sveltycms.com/docs/contributing) is the guided route through these docs.

By participating, you agree to the [Contributor Covenant Code of Conduct](./CODE-OF-CONDUCT.md).

---

## 5-minute setup

SveltyCMS pins Bun in `package.json#packageManager` (`bun@1.5.0`). Install that version, then:

```bash
git clone https://github.com/YOUR-USERNAME/SveltyCMS.git
cd SveltyCMS
git switch next
bun install
bun run dev
```

`bun run devv` starts the same server with `LAUNCH_EDITOR='code'` and opens the browser. On a fresh database, the setup wizard runs; SQLite is the fastest option for a first run.

Requirements: the Node version in `package.json#engines` and the pinned Bun. See [Getting started](https://docs.sveltycms.com/docs/getting-started) for the full walkthrough.

Bun is the default and the only lockfile in git (`bun.lock`), but the git hooks are package-manager agnostic — pnpm, yarn and npm run the same gates through `.githooks/lib.sh`. pnpm 12+ needs the tracked `pnpm-workspace.yaml` (`pmOnFail: warn`) because `package.json#packageManager` pins bun. Full matrix: [first-pr.mdx](./docs/contributing/first-pr.mdx#package-manager-support-matrix).

---

## Find the code

You do not have to guess paths.

- **See it in the browser:** press `Alt+X` and click the element. The [Svelte Inspector](https://docs.sveltycms.com/docs/development/svelte-inspector) opens the `.svelte` component.
- **Know a word or phrase:** run `bun run find:file "media upload"`. Add `--area <slug>`, `--limit <n>`, or `--json` to narrow it.
- **Know a URL or namespace:** use the generated [routes map](https://docs.sveltycms.com/docs/reference/generated/routes) or [API namespace map](https://docs.sveltycms.com/docs/reference/generated/api-namespaces).
- **Know a subsystem:** start at the generated [source map](https://docs.sveltycms.com/docs/reference/generated/source-map).

The full decision tree is [Finding files](https://docs.sveltycms.com/docs/contributing/finding-files). A task → files → tests → docs table is in [Change recipes](https://docs.sveltycms.com/docs/contributing/change-recipes). One read and one write end to end is in [Codebase tour](https://docs.sveltycms.com/docs/contributing/codebase-tour). Reference shelves: [API](https://docs.sveltycms.com/docs/reference/api), [Widgets](https://docs.sveltycms.com/docs/development/widgets), [Tests](https://docs.sveltycms.com/docs/tests), [Architecture](https://docs.sveltycms.com/docs/reference/architecture).

---

## Pick a first task

Good first contributions are small, verifiable, and easy to review:

- A documentation typo or a broken internal link (`docs/**/*.mdx`).
- A missing `@file` / `@description` header on a source file.
- A focused bug with a reproduction.
- A [`good first issue`](https://github.com/SveltyCMS/SveltyCMS/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22).
- A missing unit test around an existing behavior.

The 15-minute path is [Your first pull request](https://docs.sveltycms.com/docs/contributing/first-pr).

---

## Commands

| Command                                 | Purpose                                                       |
| :-------------------------------------- | :------------------------------------------------------------ |
| `bun run dev`                           | Start the Vite dev server.                                    |
| `bun run devv`                          | Start dev with `LAUNCH_EDITOR='code'` and open the browser.   |
| `bun run test:unit`                     | Run the full Vitest unit suite.                               |
| `bun run test:unit:changed`             | Run the tests related to changed files.                       |
| `bun run test:unit:area tests/unit/api` | Run one area of the suite.                                    |
| `bun run test:unit:components`          | Run the real-DOM component tests.                             |
| `bun run check`                         | Format, lint, typecheck, and the fast gates.                  |
| `bun run lint:docs`                     | Lint the MDX documentation.                                   |
| `bun run test:integration`              | Build and run the SQLite integration suite.                   |
| `bun run test:parity`                   | Run the contract suites on every reachable local engine.      |
| `bun run git commit -m "..."`           | Commit through the hardened wrapper.                          |
| `bun run git push`                      | Push through the hardened wrapper and the full pre-push gate. |

Full validation order: [Validation pipeline](https://docs.sveltycms.com/docs/contributing/validation-pipeline). Test layout and fixtures: [Testing guide](https://docs.sveltycms.com/docs/tests).

---

## Branches and commits

Branch from `next`; `main` is the stable release branch.

```bash
git switch next
git pull
git switch -c feature/my-change
```

Branch prefixes: `feature/`, `fix/`, `docs/`, `refactor/`, `test/`, `chore/`.

Use [Conventional Commits](https://www.conventionalcommits.org/):

```text
feat(media): add bulk download
fix(auth): clear the lockout after a successful reset
docs(contributing): add the first-PR path
```

Subject: imperative mood, 50 characters or fewer, no trailing punctuation. Add a body only when it carries information the subject cannot.

---

## The hardened git workflow

Commit and push through the repository wrappers:

```bash
bun run git commit -m "feat(area): describe the change"
bun run git push
```

`bun run git commit` runs the pre-commit gate (format, lint, typecheck, security audit, unit tests). `bun run git push` runs the CI-parity gate (coverage, build, SQLite integration, browser contract for changed paths). `--no-verify` is blocked; do not bypass the hooks. If a gate fails, fix the cause and run the wrapper again.

The commit gate takes roughly 2–3 minutes on a warm tree; the push gate takes roughly 10–15 minutes. That is the price of a green CI run, and it is cheaper than a red pull request.

---

## Pull requests

Open the pull request against `next`. Keep it focused on one problem.

Before you open it:

- [ ] `bun run test:unit:changed` passes.
- [ ] `bun run check` passes.
- [ ] `bun run lint:docs` passes when docs changed.
- [ ] `.svelte` changes pass `bun run test:unit:components`.
- [ ] A new file has a `@file` and `@description` header.
- [ ] Generated docs were regenerated with `bun run docs:source-map`, not hand-edited.
- [ ] No secrets, credentials, or `config/private.ts` changes are included.
- [ ] The PR description explains what changed, how it was tested, and which issue it closes.

CI runs the fast tier on every pull request and the full tier (4 databases, benchmarks, 11 E2E shards) in the merge queue. A green local gate is required before CI, not a substitute for it.

---

## Documentation

Every user-visible change updates its documentation. The writing, placement, frontmatter, and review rules are in [Contributing to the documentation](https://docs.sveltycms.com/docs/contributing/contributing-docs). The documentation matrix and key-file map are in [Agent reference maps](https://docs.sveltycms.com/docs/contributing/agent-reference).

Rules that are easy to miss:

- Documentation pages under `docs/` are `.mdx`.
- Frontmatter requires `path`, `title`, `description`, `order`, `icon`, `author`, `created`, `updated`, and `tags`.
- Assets belong under `static/docs/`, referenced with an absolute path.
- `docs/reference/generated/**` is generated. Run `bun run docs:source-map`.

---

## Project structure

```text
src/
├── routes/              # SvelteKit routes
│   ├── (app)/           # Admin UI
│   ├── (site)/          # Optional public site starter
│   └── api/             # REST + GraphQL dispatcher
├── hooks/               # Middleware handlers used by hooks.server.ts
├── services/            # SDK, media, content, and domain services
├── databases/           # Adapter contract + SQLite, PostgreSQL, MariaDB, MongoDB
├── components/          # Svelte components, including the native UI kit
├── widgets/             # Field widgets (core and custom)
└── utils/               # Shared utilities
docs/                    # Documentation and generated reference maps
tests/                   # Unit, integration, and Playwright suites
config/                  # Collection schemas, database config, private config (never commit secrets)
```

Key entry points:

- `src/hooks.server.ts` — request pipeline (security, auth, tenant context, API dispatch)
- `src/routes/api/[...path]/+server.ts` — single API dispatcher
- `src/services/sdk/index.ts` — `LocalCMS`, the server-to-server SDK
- `src/databases/db-interface.ts` — `IDBAdapter`, the adapter contract

---

## Security

Do not open a public issue for a vulnerability. Report it privately through the [GitHub Security tab](https://github.com/SveltyCMS/SveltyCMS/security/advisories) (the only intake channel).

See [`SECURITY.md`](./SECURITY.md) for the policy and response targets. The non-negotiable security rules — CSPRNG, secrets handling, fail-closed API authorization, account lockout, session cookies, setup gating, tenant scoping, SSRF and SVG handling — are in [`AGENTS.md`](./AGENTS.md) §2.

---

## Community

- Questions and ideas: [GitHub Discussions](https://github.com/SveltyCMS/SveltyCMS/discussions)
- Bugs and feature requests: [GitHub Issues](https://github.com/SveltyCMS/SveltyCMS/issues)
- Chat: [Discord](https://discord.gg/qKQRB6mP)
- Documentation: [docs.sveltycms.com](https://docs.sveltycms.com)

---

## License

By contributing, you agree that your contributions are licensed under the same license as the project: the Business Source License 1.1 in [`LICENSE`](./LICENSE).

---

Thank you for contributing to SveltyCMS.
