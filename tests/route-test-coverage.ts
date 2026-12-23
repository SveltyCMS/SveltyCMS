/**
 * @file tests/route-test-coverage.ts
 * @description Route → test coverage manifest and verification for every page route under `src/routes`.
 *
 * The reported regressions (token edit/delete resolving the wrong identifier, collection
 * edit/delete not persisting, sign-up invite-token recovery, the error boundary showing
 * "page moved" on a 500) all escaped the three test layers because no gate answered the
 * simplest question: **does every page route have at least one test at some layer?**
 *
 * The earlier manifest covered only admin `(app)` routes. Auth screens (`login`, `setup`),
 * the public site `(site)` group, and the capability-token `share` page are now first-class
 * manifest rows too — the login route where the MFA bypass lived was previously invisible.
 *
 * This module makes the question CI-enforced in both directions plus a guard contract:
 *
 *  1. **Inventory parity** — every page route discovered on disk (a directory under
 *     `src/routes` owning `+page.server.ts`, `+page.svelte`, or `+page.ts`) must appear in
 *     `APP_ROUTE_COVERAGE`. Adding a route without a manifest row fails the gate.
 *  2. **Coverage parity** — every test file listed for a route must exist and contain at
 *     least one `it`/`test`/`setup` case. Deleting/emptying a covering test fails the gate.
 *  3. **Guard assertions** — non-admin routes must declare an `access` contract, and every
 *     entry marked `auth-guarded` / `public` (or carrying `expectedAssertions`) must have
 *     covering test source matching the deterministic assertion patterns.
 *
 * ### Features:
 * - deterministic page-route enumeration from disk (admin `(app)` + auth/public routes)
 * - explicit route → test-file manifest with optional `access` / `expectedAssertions`
 * - structured gaps for `missing-test-file`, `untracked-route`, `stale-route`, `empty-test-file`,
 *   `missing-access-classification`, and `missing-assertion`
 * - vitest-compatible (no `bun:test` imports)
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

/** Access contract enforced against the combined source of a route's covering tests. */
export type RouteAccessContract = "auth-guarded" | "public";

export interface AppRouteCoverageEntry {
  /**
   * Route key using forward slashes: relative to `src/routes/(app)` for admin routes,
   * otherwise relative to `src/routes` (including any route-group prefix, e.g. `(site)/shop`).
   */
  route: string;
  /** Test files (relative to project root) that must cover this route at any layer. */
  testFiles: string[];
  /**
   * Access contract verified against the covering test source. Required for routes
   * outside `(app)`; optional for admin rows whose tests only exercise the loader contract.
   */
  access?: RouteAccessContract;
  /**
   * Extra deterministic regex sources that the combined covering-test source must match.
   * Evaluated on top of the `access` contract defaults.
   */
  expectedAssertions?: string[];
}

export type AppRouteCoverageGapType =
  | "untracked-route"
  | "stale-route"
  | "missing-test-file"
  | "empty-test-file"
  | "missing-access-classification"
  | "missing-assertion";

export interface AppRouteCoverageGap {
  route: string;
  type: AppRouteCoverageGapType;
  filePath?: string;
  message: string;
}

export interface AppRouteCoverageResult {
  gaps: AppRouteCoverageGap[];
  totalRoutes: number;
  passed: boolean;
}

/** Directory components of the route tree, relative to the project root. */
const ROUTES_DIR = ["src", "routes"] as const;

/** Route group that owns the authenticated admin surface. */
const APP_ROUTE_GROUP = "(app)";

/** Files that make a directory a SvelteKit page route. */
const PAGE_BOUNDARY_FILES = ["+page.server.ts", "+page.svelte", "+page.ts"] as const;

/** Regex matching test-case declarations: it(), test(), or setup() from Playwright. */
const TEST_CASE_RE = /(?:^|\s)(?:it|test|setup)\s*\(["'`]/gm;

/**
 * Deterministic assertion patterns required by each access contract. Every pattern in
 * the contract (plus any entry-specific `expectedAssertions`) must match the combined
 * source of the entry's non-empty covering test files.
 */
export const ACCESS_ASSERTION_PATTERNS: Record<RouteAccessContract, readonly string[]> = {
  "auth-guarded": [
    String.raw`\bexpect\s*\(|\brejects\b`,
    String.raw`\b(?:redirect\w*|401|403|unauthori[sz]ed|forbidden)\b|status\s*:\s*(?:401|403)|location\s*:\s*["']\/login|expectAdminGate`,
  ],
  public: [
    String.raw`\bexpect\s*\(|\brejects\b`,
    String.raw`\b(?:redirect\w*|401|403|resolves|allowed|anonymous|public|toMatchObject|toBeVisible|status)\b`,
  ],
};

/**
 * Page routes that must remain covered. Keep this list in lock-step with
 * `src/routes` — `verifyAppRouteCoverage` reports drift in both directions.
 *
 * The manifest is layer-agnostic: a route is "covered" if any of unit /
 * integration / E2E provides a test. Rows marked `access` add a guard-assertion
 * contract on top of presence. Layer-specific depth is enforced by
 * `tests/critical-test-paths.ts` and the P0 lists in `docs/tests/three-layer-completeness.mdx`.
 */
export const APP_ROUTE_COVERAGE: AppRouteCoverageEntry[] = [
  {
    route: "[language=language]",
    access: "auth-guarded",
    testFiles: [
      "tests/e2e/routes/system/language.spec.ts",
      "tests/unit/setup/language-packs.test.ts",
      "tests/unit/params/language-matcher.test.ts",
      "tests/unit/routes/language-redirect-page-server.test.ts",
      "tests/unit/routes/route-guards.test.ts",
    ],
  },
  {
    route: "[language=language]/[...collection]",
    access: "auth-guarded",
    testFiles: [
      "tests/integration/routes/collection-page-load.test.ts",
      "tests/e2e/routes/collection-builder/content-entries.spec.ts",
      "tests/e2e/routes/collection-builder/kitchen-sink.spec.ts",
      "tests/unit/routes/preview-guard.test.ts",
    ],
  },
  {
    route: "config",
    access: "auth-guarded",
    testFiles: [
      "tests/integration/api/config-admin-surface.test.ts",
      "tests/unit/api/config-handler.test.ts",
    ],
  },
  {
    route: "config/access-management",
    access: "auth-guarded",
    testFiles: [
      "tests/unit/routes/access-management-page-server.test.ts",
      "tests/e2e/routes/config/access-management.spec.ts",
      "tests/e2e/routes/admin/editor-boundary.spec.ts",
    ],
  },
  {
    route: "config/user",
    access: "auth-guarded",
    testFiles: [
      "tests/unit/routes/config-user-redirect-route.test.ts",
      "tests/e2e/routes/system/rbac.spec.ts",
    ],
  },
  {
    route: "config/api",
    access: "auth-guarded",
    testFiles: [
      "tests/unit/routes/api-playground-page-server.test.ts",
      "tests/unit/routes/api-keys-handler.test.ts",
    ],
  },
  {
    route: "config/automations",
    access: "auth-guarded",
    testFiles: [
      "tests/unit/routes/automations-page-server.test.ts",
      "tests/unit/config/automations-api.test.ts",
      "tests/integration/api/automations.test.ts",
    ],
  },
  {
    route: "config/automations/[id]",
    access: "auth-guarded",
    testFiles: [
      "tests/unit/routes/automations-page-server.test.ts",
      "tests/unit/config/automations-api.test.ts",
      "tests/integration/api/automations.test.ts",
    ],
  },
  {
    route: "config/collectionbuilder",
    access: "auth-guarded",
    testFiles: [
      "tests/unit/routes/collectionbuilder-page-server.test.ts",
      "tests/integration/collectionbuilder/structure-persistence.test.ts",
      "tests/e2e/routes/collection-builder/builder.spec.ts",
    ],
  },
  {
    route: "config/collectionbuilder/[action]/[...contentPath]",
    access: "auth-guarded",
    testFiles: [
      "tests/unit/routes/collectionbuilder-page-server.test.ts",
      "tests/unit/compilation/compile-manifest.test.ts",
    ],
  },
  {
    route: "config/design-system",
    access: "auth-guarded",
    testFiles: [
      "tests/e2e/routes/config/design-system.spec.ts",
      "tests/unit/theme-contrast.test.ts",
    ],
  },
  {
    route: "config/extensions",
    access: "auth-guarded",
    testFiles: [
      "tests/unit/routes/extensions-page-server.test.ts",
      "tests/unit/config/plugins-api.test.ts",
      "tests/unit/config/widgets-api.test.ts",
    ],
  },
  {
    route: "config/migration",
    access: "auth-guarded",
    testFiles: [
      "tests/unit/services/migration-rename-exempt.test.ts",
      "tests/e2e/routes/config/data-management.spec.ts",
      "tests/unit/routes/route-guards.test.ts",
    ],
  },
  {
    route: "config/monitor",
    access: "auth-guarded",
    testFiles: [
      "tests/unit/routes/monitor-page-server.test.ts",
      "tests/unit/routes/monitor-helpers.test.ts",
    ],
  },
  {
    route: "config/audit-logs",
    access: "auth-guarded",
    testFiles: ["tests/unit/routes/audit-logs-page-server.test.ts"],
  },
  {
    route: "config/queue",
    access: "auth-guarded",
    testFiles: [
      "tests/unit/routes/queue-page-server.test.ts",
      "tests/unit/routes/queue-actions.server.test.ts",
    ],
  },
  {
    route: "config/redirects",
    access: "auth-guarded",
    testFiles: [
      "tests/unit/routes/redirects-page-server.test.ts",
      "tests/unit/utils/redirects-utils.test.ts",
      "tests/e2e/routes/config/redirects.spec.ts",
    ],
  },
  {
    route: "config/sync",
    access: "auth-guarded",
    testFiles: [
      "tests/unit/routes/sync-trash-page-server.test.ts",
      "tests/integration/api/config-sync.test.ts",
    ],
  },
  {
    route: "config/system-settings",
    access: "auth-guarded",
    testFiles: [
      "tests/unit/routes/system-settings-page-server.test.ts",
      "tests/unit/config/settings-utils.test.ts",
      "tests/e2e/routes/config/appearance.spec.ts",
    ],
  },
  {
    route: "config/tenants",
    access: "auth-guarded",
    testFiles: [
      "tests/unit/routes/admin-tenants-page-server.test.ts",
      "tests/unit/routes/admin-tenant-actions.test.ts",
      "tests/e2e/routes/config/tenants.spec.ts",
    ],
  },
  {
    route: "config/trash",
    access: "auth-guarded",
    testFiles: [
      "tests/unit/config/trash-api.test.ts",
      "tests/unit/routes/sync-trash-page-server.test.ts",
    ],
  },
  {
    route: "config/webhooks",
    access: "auth-guarded",
    testFiles: [
      "tests/unit/routes/webhooks-page-server.test.ts",
      "tests/unit/config/webhooks-api.test.ts",
      "tests/integration/api/webhooks.test.ts",
    ],
  },
  {
    route: "config/webhooks/logs",
    access: "auth-guarded",
    testFiles: [
      "tests/unit/routes/webhooks-page-server.test.ts",
      "tests/integration/api/webhooks.test.ts",
    ],
  },
  {
    route: "email-previews",
    access: "auth-guarded",
    testFiles: ["tests/unit/routes/email-previews.test.ts"],
  },
  {
    route: "config/workflows",
    access: "auth-guarded",
    testFiles: [
      "tests/unit/routes/workflows-page-server.test.ts",
      "tests/unit/config/workflows-api.test.ts",
    ],
  },
  {
    route: "dashboard",
    access: "auth-guarded",
    testFiles: [
      "tests/unit/routes/dashboard-page-server.test.ts",
      "tests/integration/api/dashboard.test.ts",
      "tests/e2e/routes/dashboard/dashboard.spec.ts",
    ],
  },
  {
    route: "inbox",
    access: "auth-guarded",
    testFiles: [
      "tests/unit/routes/inbox-page-server.test.ts",
      "tests/integration/messaging-backbone.test.ts",
    ],
  },
  {
    route: "mediagallery",
    access: "auth-guarded",
    testFiles: [
      "tests/unit/routes/mediagallery-page-server.test.ts",
      "tests/integration/api/media.test.ts",
      "tests/e2e/routes/mediagallery/mediagallery.spec.ts",
    ],
  },
  {
    route: "mediagallery/upload-media",
    access: "auth-guarded",
    testFiles: ["tests/unit/media/streaming-upload.test.ts", "tests/integration/api/media.test.ts"],
  },
  {
    route: "plugin",
    access: "auth-guarded",
    testFiles: ["tests/unit/routes/plugin-page-server.test.ts"],
  },
  {
    route: "plugin/[...path]",
    access: "auth-guarded",
    testFiles: ["tests/unit/routes/plugin-page-server.test.ts"],
  },
  {
    route: "user",
    access: "auth-guarded",
    testFiles: [
      "tests/unit/routes/user-page-server.test.ts",
      "tests/integration/api/token.test.ts",
      "tests/e2e/routes/user/token-actions.spec.ts",
    ],
  },
  // Non-admin page routes (auth, setup, public site, share). Keys are relative
  // to `src/routes` so route-group prefixes stay visible.
  {
    route: "(site)",
    access: "public",
    testFiles: [
      "tests/unit/routes/site-page-servers.test.ts",
      "tests/unit/routes/site-layout-server.test.ts",
      "tests/e2e/routes/site/site-starter.spec.ts",
    ],
  },
  {
    route: "(site)/[...slug]",
    access: "public",
    testFiles: [
      "tests/unit/routes/site-page-servers.test.ts",
      "tests/e2e/routes/site/site-starter.spec.ts",
    ],
  },
  {
    route: "(site)/account/addresses",
    access: "auth-guarded",
    testFiles: [
      "tests/unit/routes/site-commerce-page-servers.test.ts",
      "tests/unit/routes/route-guards.test.ts",
    ],
  },
  {
    route: "(site)/account/orders",
    access: "auth-guarded",
    testFiles: [
      "tests/unit/routes/site-commerce-page-servers.test.ts",
      "tests/unit/routes/route-guards.test.ts",
    ],
  },
  {
    route: "(site)/account/orders/[id]",
    access: "auth-guarded",
    testFiles: [
      "tests/unit/routes/site-commerce-page-servers.test.ts",
      "tests/unit/routes/route-guards.test.ts",
    ],
  },
  {
    route: "(site)/account/orders/[id]/receipt",
    access: "auth-guarded",
    testFiles: [
      "tests/unit/routes/site-commerce-page-servers.test.ts",
      "tests/unit/routes/route-guards.test.ts",
    ],
  },
  {
    route: "(site)/cart",
    access: "public",
    testFiles: [
      "tests/unit/routes/site-commerce-page-servers.test.ts",
      "tests/e2e/routes/site/commerce-golden.spec.ts",
    ],
  },
  {
    route: "(site)/checkout",
    access: "public",
    testFiles: ["tests/unit/routes/site-page-servers.test.ts"],
  },
  {
    route: "(site)/legal/[page]",
    access: "public",
    testFiles: ["tests/unit/routes/site-page-servers.test.ts"],
  },
  {
    route: "(site)/shop",
    access: "public",
    testFiles: [
      "tests/unit/routes/site-page-servers.test.ts",
      "tests/e2e/routes/site/commerce-golden.spec.ts",
    ],
  },
  {
    route: "(site)/shop/[slug]",
    access: "public",
    testFiles: [
      "tests/unit/routes/site-page-servers.test.ts",
      "tests/e2e/routes/site/commerce-golden.spec.ts",
    ],
  },
  {
    route: "(site)/widerruf",
    access: "public",
    testFiles: ["tests/unit/routes/site-page-servers.test.ts"],
  },
  {
    route: "login",
    access: "public",
    testFiles: [
      "tests/unit/routes/login-page-load.test.ts",
      "tests/unit/routes/login-page-server-module.test.ts",
      "tests/unit/routes/login-forgot-pw-reset-link.test.ts",
      "tests/unit/auth/auth-remote-commands.test.ts",
      "tests/unit/auth/magic-link-mfa-bypass.test.ts",
      "tests/integration/routes/login/signup.test.ts",
      "tests/e2e/routes/login/login.spec.ts",
      "tests/e2e/routes/login/signup.spec.ts",
      "tests/e2e/smoke.spec.ts",
    ],
  },
  {
    route: "login/oauth",
    access: "public",
    testFiles: [
      "tests/unit/routes/oauth-page-server.test.ts",
      "tests/integration/routes/login/signup.test.ts",
      "tests/e2e/routes/login/oauth.spec.ts",
    ],
  },
  {
    route: "setup",
    access: "public",
    testFiles: [
      "tests/unit/routes/setup-page-server.test.ts",
      "tests/unit/routes/setup-remote-command.test.ts",
      "tests/unit/routes/setup-test-database-read-only.test.ts",
      "tests/e2e/routes/setup/setup-wizard.spec.ts",
    ],
  },
  {
    route: "share/[token]",
    access: "public",
    testFiles: [
      "tests/unit/routes/share-page-server.test.ts",
      "tests/integration/routes/share-password.test.ts",
      "tests/e2e/routes/site/share-link.spec.ts",
    ],
  },
];

/** Normalize an OS-specific path to forward slashes. */
function toPosix(p: string): string {
  return p.split(sep).join("/");
}

/** True when the directory owns a page boundary file (route or redirect only). */
function hasPageBoundary(dir: string): boolean {
  if (!existsSync(dir)) return false;
  return PAGE_BOUNDARY_FILES.some((file) => existsSync(join(dir, file)));
}

/** Walk a subtree and collect page-route keys via `keyForDir`. */
function walkPageRoutes(base: string, keyForDir: (dir: string) => string): string[] {
  const found: string[] = [];
  if (!existsSync(base)) return found;

  function walk(dir: string): void {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    if (hasPageBoundary(dir)) {
      found.push(keyForDir(dir));
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        walk(join(dir, entry.name));
      }
    }
  }

  walk(base);
  return found;
}

/**
 * Recursively enumerate admin page routes under `src/routes/(app)`, returning
 * paths relative to that route group.
 */
export function enumerateAppRouteGroups(projectRoot: string): string[] {
  const base = join(projectRoot, ...ROUTES_DIR, APP_ROUTE_GROUP);
  return walkPageRoutes(base, (dir) => toPosix(relative(base, dir))).sort();
}

/**
 * Enumerate page routes outside `src/routes/(app)` (auth, setup, public site,
 * share). Keys are relative to `src/routes`, keeping route-group prefixes visible
 * (`(site)/shop`, `login/oauth`, `share/[token]`, …). A root page maps to `/`.
 */
export function enumerateNonAppPageRoutes(projectRoot: string): string[] {
  const routesBase = join(projectRoot, ...ROUTES_DIR);
  if (!existsSync(routesBase)) return [];

  const found: string[] = [];
  if (hasPageBoundary(routesBase)) found.push("/");

  let entries;
  try {
    entries = readdirSync(routesBase, { withFileTypes: true });
  } catch {
    return found.sort();
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === APP_ROUTE_GROUP) continue;
    const dir = join(routesBase, entry.name);
    found.push(...walkPageRoutes(dir, (candidate) => toPosix(relative(routesBase, candidate))));
  }
  return found.sort();
}

/** Enumerate every page route under `src/routes` (admin + non-admin). */
export function enumeratePageRoutes(projectRoot: string): string[] {
  return [
    ...enumerateAppRouteGroups(projectRoot),
    ...enumerateNonAppPageRoutes(projectRoot),
  ].sort();
}

/** Read a test source file, returning null when it cannot be read. */
function readTestSource(filePath: string): string | null {
  try {
    return readFileSync(filePath, "utf-8");
  } catch {
    return null;
  }
}

/** Count test-case declarations in source. */
function countTestCases(content: string): number {
  const matches = content.match(TEST_CASE_RE);
  return matches ? matches.length : 0;
}

export interface VerifyRouteCoverageOptions {
  /** Project root (defaults to `process.cwd()`). */
  projectRoot?: string;
  /** Manifest override (defaults to `APP_ROUTE_COVERAGE`), used by unit tests. */
  manifest?: readonly AppRouteCoverageEntry[];
}

/**
 * Verify bidirectional parity between the page-route inventory on disk and the
 * `APP_ROUTE_COVERAGE` manifest, confirm every listed test file exists and is
 * non-empty, and enforce the access/assertion contract on classified routes.
 */
export function verifyAppRouteCoverage(
  options: VerifyRouteCoverageOptions = {},
): AppRouteCoverageResult {
  const root = options.projectRoot ?? process.cwd();
  const manifest = options.manifest ?? APP_ROUTE_COVERAGE;
  const gaps: AppRouteCoverageGap[] = [];

  const appRoutes = enumerateAppRouteGroups(root);
  const nonAppRoutes = enumerateNonAppPageRoutes(root);
  const diskRoutes = [...appRoutes, ...nonAppRoutes].sort();
  const appRouteSet = new Set(appRoutes);
  const diskRouteSet = new Set(diskRoutes);
  const manifestRoutes = new Map(manifest.map((e) => [e.route, e]));

  // Direction 1: disk → manifest (untracked routes).
  for (const route of diskRoutes) {
    if (!manifestRoutes.has(route)) {
      gaps.push({
        route,
        type: "untracked-route",
        message: `Page route "${route}" has no coverage entry in APP_ROUTE_COVERAGE. Add a manifest row with at least one covering test file.`,
      });
    }
  }

  // Direction 2: manifest → disk (stale routes), access classification, and test-file presence.
  for (const entry of manifest) {
    if (!diskRouteSet.has(entry.route)) {
      gaps.push({
        route: entry.route,
        type: "stale-route",
        message: `Manifest route "${entry.route}" no longer exists under src/routes. Update or remove the APP_ROUTE_COVERAGE entry.`,
      });
      continue;
    }

    if (!appRouteSet.has(entry.route) && !entry.access) {
      gaps.push({
        route: entry.route,
        type: "missing-access-classification",
        message: `Page route "${entry.route}" is outside src/routes/(app) and must declare access ("auth-guarded" or "public").`,
      });
    }

    if (entry.testFiles.length === 0) {
      gaps.push({
        route: entry.route,
        type: "missing-test-file",
        message: `Route "${entry.route}" lists no covering test files.`,
      });
      continue;
    }

    const sources: string[] = [];
    for (const filePath of entry.testFiles) {
      const absolutePath = resolve(root, filePath);
      if (!existsSync(absolutePath)) {
        gaps.push({
          route: entry.route,
          type: "missing-test-file",
          filePath,
          message: `Covering test file missing for route "${entry.route}": ${filePath}`,
        });
        continue;
      }
      const content = readTestSource(absolutePath);
      if (content === null) {
        gaps.push({
          route: entry.route,
          type: "missing-test-file",
          filePath,
          message: `Covering test file could not be read for route "${entry.route}": ${filePath}`,
        });
        continue;
      }
      if (countTestCases(content) === 0) {
        gaps.push({
          route: entry.route,
          type: "empty-test-file",
          filePath,
          message: `Covering test file is empty for route "${entry.route}": ${filePath}`,
        });
        continue;
      }
      sources.push(content);
    }

    const patterns = [
      ...(entry.access ? ACCESS_ASSERTION_PATTERNS[entry.access] : []),
      ...(entry.expectedAssertions ?? []),
    ];
    if (patterns.length === 0 || sources.length === 0) continue;

    const combinedSource = sources.join("\n");
    for (const pattern of patterns) {
      let matcher: RegExp;
      try {
        matcher = new RegExp(pattern);
      } catch {
        gaps.push({
          route: entry.route,
          type: "missing-assertion",
          message: `Route "${entry.route}" declares an invalid assertion pattern: ${pattern}`,
        });
        continue;
      }
      if (!matcher.test(combinedSource)) {
        gaps.push({
          route: entry.route,
          type: "missing-assertion",
          message: `Route "${entry.route}" (${entry.access ?? "assertion contract"}) has no covering test matching required assertion pattern: ${pattern}`,
        });
      }
    }
  }

  return {
    gaps,
    totalRoutes: diskRoutes.length,
    passed: gaps.length === 0,
  };
}
