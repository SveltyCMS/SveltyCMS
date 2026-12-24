/**
 * @file .github/workflows/e2e-matrix.ts
 * @description
 * Generates a GitHub Actions matrix JSON for Playwright E2E test sharding.
 *
 * Architecture:
 *   wizard + firstuser + auth-setup → sequential in e2e-prep
 *   chromium → parallel named groups partitioned by --grep only
 *   mobile, chromium-csp, firefox-smoke → dedicated projects with their own
 *   `testMatch` (not part of the chromium grep partition)
 *
 * IMPORTANT: Each group uses shard=1/1. Grep already partitions the suite.
 * Combining --grep with --shard=N/M drops ~(M-1)/M of each group's tests
 * (and empty shards fail), which made CI look "elementary" and flaky.
 *
 * Groups must form a partition: every chromium spec matches exactly one grep,
 * otherwise it silently never runs. When splitting a group, split its regex
 * into two disjoint expressions instead of adding a second broad match.
 *
 * Usage:
 *   node .github/workflows/e2e-matrix.ts
 */

interface E2eMatrixInclude {
  project: string;
  shard: string;
  shardId: string;
  "total-shards": number;
  workers: number;
  name: string;
  grep: string;
  /** True on the shard that starts the UDH Postgres fixture (hard-fails optional infra). */
  optionalInfra?: boolean;
}

interface E2eMatrix {
  name: string[];
  include: E2eMatrixInclude[];
}

/**
 * Named groups — Playwright's `--grep` matches the spec path (relative to
 * `testDir`, OS-separated) followed by every describe/test title.
 *
 * Two rules keep this a true partition:
 * 1. Anchor on the **path**, not on loose words — a title mentioning "dashboard"
 *    or "rbac" used to pull eleven specs into a second shard.
 * 2. Never match `/` only — Windows hands Playwright `routes\config\...`, so a
 *    slash-only pattern silently selects zero tests and the shard looks green.
 *
 * `tests/unit/ci/e2e-matrix-partition.test.ts` fails the fast tier when a spec
 * matches zero groups (silently never runs) or two (runs twice).
 *
 * Groups are sized for a 3-minute shard budget: setup (~45 s) + boot (~3 s) leaves
 * ~100 s of test time, so the 14-spec Config group was split rather than left to
 * drift.
 */
/** Path separator as either slash form. */
const S = "[\\\\/]";

/** Any run of characters inside a single path segment (no separator). */
const SEG = "[^\\\\/]*";

/** Start of the haystack or a space — top-level specs have no `routes/` prefix. */
const TOP = "(?:^|\\s)";

/** Files owned by "Config — Ops & Extensions" and "Config — Appearance & Design"
 * (kept in one place so the split stays a partition). New config specs fall into
 * "Config & System" by default instead of silently matching nothing. */
const CONFIG_OPS = "extensions|operations|redirects|route-breadth|unified-hub|webhooks|workflows";
const CONFIG_DESIGN =
  "appearance|appearance-golden|design-system|design-system-discard|email-previews-audit|surface-consistency";

export const SHARD_GROUPS: Array<{ name: string; grep: string; optionalInfra?: boolean }> = [
  {
    name: "Config & System",
    grep: `routes${S}config${S}(?!${SEG}(${CONFIG_OPS}|${CONFIG_DESIGN})\\.spec)`,
  },
  {
    name: "Config — Appearance & Design",
    grep: `routes${S}config${S}${SEG}(${CONFIG_DESIGN})\\.spec`,
  },
  {
    // Owns unified-hub.spec.ts, whose Postgres-backed suite needs the UDH
    // external Postgres fixture on 5432 and `REQUIRE_OPTIONAL_INFRA=true` so it
    // hard-fails instead of soft-skipping in CI.
    name: "Config — Ops & Extensions",
    grep: `routes${S}config${S}${SEG}(${CONFIG_OPS})\\.spec`,
    optionalInfra: true,
  },
  {
    name: "Builder & Content",
    grep: `(routes${S}collection-builder${S}|${TOP}smoke\\.spec\\.ts)`,
  },
  {
    // Split from one shard: five specs did not fit the 6-minute job ceiling
    // (cancelled at 6m33s on b6aeab94e, before any test change). Two shards keep
    // each well inside the budget without raising the timeout.
    name: "Users & Profile",
    grep: `routes${S}user${S}(account-smoke|profile)${SEG}\\.spec`,
  },
  {
    // Rebalanced after measurement: three specs at ~2.2 min each still exceeded the
    // 6-minute job ceiling (cancelled at 6m31s), while the sibling shard finished in
    // 2 min. `management` joins Users & Profile; two specs remain here.
    name: "User Accounts & Sessions",
    grep: `routes${S}user${S}(session-revocation|token-actions)${SEG}\\.spec`,
  },
  {
    // `management` alone costs ~4.4 min (measured: account-smoke+profile = 2 min,
    // both shards that included management were cancelled at 6m26s / 6m31s), so it
    // gets its own shard instead of dragging a neighbour over the ceiling.
    name: "User Management",
    grep: `routes${S}user${S}management${SEG}\\.spec`,
  },
  {
    name: "RBAC & Enforcement",
    grep: `routes${S}system${S}(permissions|rbac|permission-enforcement)\\.spec`,
  },
  {
    name: "User Journeys",
    grep: `routes${S}user${S}(coverage-100|p0-journeys|complete-coverage)\\.spec`,
  },
  {
    // Split from the former "Media & Dashboard" shard: the 20 media specs
    // (including the serial media-widget flow) alone fill the shard budget.
    name: "Media",
    grep: `routes${S}mediagallery${S}`,
  },
  {
    // The dashboard axe audit belongs to Auth & Branding (the a11y shard).
    name: "Dashboard",
    grep: `routes${S}dashboard${S}(?!accessibility\\.spec)`,
  },
  {
    name: "Auth & Branding",
    grep: `(${TOP}accessibility\\.spec\\.ts|routes${S}dashboard${S}accessibility\\.spec\\.ts|routes${S}login${S}(branding|accessibility|extended-auth)\\.spec|routes${S}admin-theme${S}|routes${S}system${S}language\\.spec)`,
  },
  {
    name: "Admin & Catch-All",
    // `routes/meta` holds cross-cutting contracts (hydration marker/gate) — it
    // matches no other group, so without this the spec would never run in CI.
    grep: `(${TOP}(browser-vitality|layout-shift)\\.spec|multi-tenancy${S}|routes${S}admin${S}|routes${S}meta${S}|routes${S}site${S}|routes${S}system${S}(settings|hooks-lane-smoke)\\.spec)`,
  },
];

const include: E2eMatrixInclude[] = [];
const TOTAL = SHARD_GROUPS.length;

for (let i = 0; i < SHARD_GROUPS.length; i++) {
  const group = SHARD_GROUPS[i]!;
  // Grep partitions the suite — always run the full matching set (1/1).
  include.push({
    project: "chromium",
    shard: "1/1",
    shardId: `${i + 1}-${TOTAL}`,
    "total-shards": 1,
    workers: 1,
    name: group.name,
    grep: group.grep,
    ...(group.optionalInfra ? { optionalInfra: true } : {}),
  });
}

/**
 * Phone-viewport project. Deliberately **not** part of `SHARD_GROUPS`: those
 * groups partition the `chromium` suite by `--grep`, while this project is
 * already restricted by its own `testMatch` (`tests/e2e/routes/mobile/**`).
 * One shard, one worker — the whole mobile suite is a handful of specs sharing
 * a single server boot, and the documented chromium shard count stays 13.
 */
const MOBILE_GROUP: E2eMatrixInclude = {
  project: "mobile",
  shard: "1/1",
  shardId: `${SHARD_GROUPS.length + 1}-${SHARD_GROUPS.length + 1}`,
  "total-shards": 1,
  workers: 1,
  name: "Mobile viewport",
  grep: `routes${S}mobile${S}`,
};
include.push(MOBILE_GROUP);

/**
 * CSP-enforced Chromium project. The chromium shard greps never match
 * `csp-enforcement.spec.ts` (the spec self-enforces `bypassCSP: false` for
 * unfiltered runs); this row selects `chromium-csp` (`bypassCSP: false`) so CI
 * explicitly runs the browser-enforced nonce-policy contract. One spec, so one
 * worker and a full `1/1` shard.
 */
const CSP_GROUP: E2eMatrixInclude = {
  project: "chromium-csp",
  shard: "1/1",
  shardId: `${SHARD_GROUPS.length + 2}-${SHARD_GROUPS.length + 2}`,
  "total-shards": 1,
  workers: 1,
  name: "CSP enforcement",
  grep: `${TOP}csp-enforcement\\.spec\\.ts`,
};
include.push(CSP_GROUP);

/**
 * Gecko smoke project. Always configured in playwright.config.ts; the CI job
 * must install Firefox on this runner before the test step runs (see the e2e
 * job's conditional install step). One smoke spec, one worker.
 */
const FIREFOX_GROUP: E2eMatrixInclude = {
  project: "firefox-smoke",
  shard: "1/1",
  shardId: `${SHARD_GROUPS.length + 3}-${SHARD_GROUPS.length + 3}`,
  "total-shards": 1,
  workers: 1,
  name: "Firefox smoke",
  grep: `${TOP}smoke\\.spec\\.ts`,
};
include.push(FIREFOX_GROUP);

const e2eMatrix: E2eMatrix = {
  name: [...SHARD_GROUPS.map((g) => g.name), MOBILE_GROUP.name, CSP_GROUP.name, FIREFOX_GROUP.name],
  include,
};

// biome-ignore lint: top-level console for CI script output
// Print only when executed as the matrix generator; unit tests import
// SHARD_GROUPS and must not emit a matrix JSON into their output.
const isEntrypoint = process.argv[1]
  ?.replaceAll("\\", "/")
  .endsWith(".github/workflows/e2e-matrix.ts");
if (isEntrypoint) console.log(JSON.stringify(e2eMatrix));
