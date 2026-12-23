/**
 * @file scripts/test/lib/p0-coverage.ts
 * @description Single source of truth for the P0 coverage surface: the source
 * globs vitest instruments for the P0 profile, the test directories the full
 * P0 pass runs, and a matcher so push tooling can tell whether a changed
 * file is P0-covered (and therefore needs coverage measurement).
 *
 * The surface is the security/core set plus the auth entrypoints where the
 * 2026 MFA bypass lived (login routes + remote functions, auth API handlers,
 * the endpoint permission map, the route table and field-redaction gate they
 * derive from). Keeping entrypoints in the gate means a login regression is
 * measured by the same thresholds as the auth core it calls.
 *
 * The rate-limit engine and tenant helpers are included because the security
 * hook is a thin wrapper over them: a regression in Redis fallback, adaptive
 * tiers, tenant-plan scaling or tenant isolation bypasses the hook-level gate.
 */

export const P0_COVERAGE_INCLUDE: readonly string[] = [
  "src/hooks/**/*.ts",
  "src/databases/auth/**/*.ts",
  "src/utils/test-bypass.server.ts",
  "src/utils/error-handling.ts",
  "src/utils/security/**/*.ts",
  "src/utils/rate-limit/**/*.ts",
  "src/utils/tenant-isolation.server.ts",
  "src/utils/tenant.ts",
  "src/routes/login/**/*.ts",
  "src/routes/**/*.remote.ts",
  "src/routes/api/[...path]/+server.ts",
  "src/routes/api/[...path]/response-headers.ts",
  "src/routes/api/[...path]/endpoint-permissions.ts",
  "src/routes/api/[...path]/route-table.ts",
  "src/routes/api/[...path]/field-redaction-gate.ts",
  // Use `**` rather than a literal `[...path]` segment: picomatch parses
  // `[...]` as a character class once the pattern also has a wildcard, so
  // `[...path]/handlers/auth*.ts` silently matched nothing and the auth API
  // handlers were excluded from the P0 report.
  "src/routes/api/**/handlers/auth*.ts",
];

/** Directories the full P0 coverage profile runs (mirrors `test:coverage:p0`). */
export const P0_TEST_DIRS: readonly string[] = [
  "tests/unit/api",
  "tests/unit/auth",
  "tests/unit/core",
  "tests/unit/hooks",
  "tests/unit/security",
  "tests/unit/databases",
  "tests/unit/routes",
  "tests/unit/utils",
  "tests/unit/services",
  "tests/unit/server",
  "tests/unit/plugins",
  "tests/unit/rate-limit",
  "tests/unit/multi-tenancy",
  "tests/unit/permissions",
  "tests/unit/setup",
];

function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        if (glob[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${re}$`);
}

const P0_COVERAGE_MATCHERS = P0_COVERAGE_INCLUDE.map(globToRegExp);

export function normalizeRepoPath(file: string): string {
  return file.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

export function isP0SourceFile(file: string): boolean {
  const path = normalizeRepoPath(file);
  return P0_COVERAGE_MATCHERS.some((re) => re.test(path));
}
