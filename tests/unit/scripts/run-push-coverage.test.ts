/**
 * @file tests/unit/scripts/run-push-coverage.test.ts
 * @description Pins the push-coverage planner: which unit tests run, whether
 * coverage is collected, which P0 areas are compared, and the shared P0 path
 * matcher. Also pins the expanded P0 coverage surface (rate-limit engine, tenant
 * helpers, route table, field-redaction gate) so a regression in the logic the
 * security hooks call cannot silently fall outside the measured gate. Pure
 * functions only — no Vitest spawn, no coverage report needed.
 */

import { describe, expect, it } from "vitest";
import {
  planPushCoverage,
  restrictReportToP0,
  type PushCoveragePlan,
} from "../../../scripts/test/run-push-coverage.ts";
import {
  P0_COVERAGE_INCLUDE,
  P0_TEST_DIRS,
  isP0SourceFile,
  normalizeRepoPath,
} from "../../../scripts/test/lib/p0-coverage.ts";

function plan(overrides: Partial<Parameters<typeof planPushCoverage>[0]> = {}): PushCoveragePlan {
  return planPushCoverage({
    changedPaths: [],
    additions: new Map(),
    ...overrides,
  });
}

describe("planPushCoverage", () => {
  it("runs the full suite when the test harness changed", () => {
    const result = plan({ changedPaths: ["scripts/test/check-coverage-budget.ts"] });
    expect(result.mode).toBe("full");
    expect(result.coverage).toBe(true);
    expect(result.testArgs).toEqual([]);
    expect(result.changedSelection).toBe(false);
  });

  it("runs the full suite when the shared setup or its mock module changed", () => {
    expect(plan({ changedPaths: ["tests/unit/setup.ts"] }).mode).toBe("full");
    expect(plan({ changedPaths: ["tests/unit/setup-mocks.ts"] }).mode).toBe("full");
  });

  it("runs the full suite when the vitest config changed", () => {
    const result = plan({ changedPaths: ["vitest.config.ts"] });
    expect(result.mode).toBe("full");
    expect(result.includeP0).toBe(true);
    expect(result.changedSelection).toBe(false);
  });

  it("scopes to the touched P0 area and selects related tests", () => {
    const result = plan({
      changedPaths: ["src/utils/security/csrf.ts"],
      additions: new Map([["src/utils/security/csrf.ts", new Set([10, 11])]]),
    });
    expect(result.mode).toBe("p0-scoped");
    expect(result.budgetAreas).toEqual(["utils/security"]);
    expect(result.changedSelection).toBe(true);
    expect(result.addPatchTargets).toBe(true);
  });

  it("runs patch-only related tests for non-P0 source changes", () => {
    const result = plan({
      changedPaths: ["src/routes/health/+server.ts"],
      additions: new Map([["src/routes/health/+server.ts", new Set([3])]]),
    });
    expect(result.mode).toBe("patch-only");
    expect(result.budgetAreas).toEqual([]);
    expect(result.includeP0).toBe(false);
  });

  it("skips coverage for test-only or docs-only pushes", () => {
    const result = plan({ changedPaths: ["tests/unit/scripts/foo.test.ts"] });
    expect(result.mode).toBe("scoped");
    expect(result.coverage).toBe(false);
  });

  it("respects an explicit full gate flag", () => {
    const result = plan({ changedPaths: [], full: true });
    expect(result.mode).toBe("full");
  });

  it("supports the patch-only orchestrator mode", () => {
    const result = plan({ changedPaths: ["src/routes/health/+server.ts"], patchOnly: true });
    expect(result.mode).toBe("patch-only");
    expect(result.changedSelection).toBe(true);
  });
});

describe("planPushCoverage with hooks changes", () => {
  it("scopes hooks changes to the hooks area instead of a full run", () => {
    const result = plan({ changedPaths: ["src/hooks/authentication.ts"] });
    expect(result.mode).toBe("p0-scoped");
    expect(result.budgetAreas).toEqual(["hooks"]);
  });

  it("scopes login auth entrypoint changes to the auth-boundary budget areas", () => {
    const remote = plan({ changedPaths: ["src/routes/login/auth.remote.ts"] });
    expect(remote.mode).toBe("p0-scoped");
    expect(remote.budgetAreas).toEqual(["routes/remotes"]);

    const page = plan({ changedPaths: ["src/routes/login/+page.server.ts"] });
    expect(page.mode).toBe("p0-scoped");
    expect(page.budgetAreas).toEqual(["routes/login"]);

    const handler = plan({ changedPaths: ["src/routes/api/[...path]/handlers/auth-session.ts"] });
    expect(handler.mode).toBe("p0-scoped");
    expect(handler.budgetAreas).toEqual(["routes/api"]);
  });
});

describe("p0-coverage matcher", () => {
  it("matches P0 globs and rejects unrelated files", () => {
    expect(isP0SourceFile("src/hooks/authentication.ts")).toBe(true);
    expect(isP0SourceFile("src/utils/security/csrf.ts")).toBe(true);
    expect(isP0SourceFile("src/routes/api/[...path]/+server.ts")).toBe(true);
    expect(isP0SourceFile("src/routes/api/[...path]/endpoint-permissions.ts")).toBe(true);
    expect(isP0SourceFile("src/routes/api/[...path]/route-table.ts")).toBe(true);
    expect(isP0SourceFile("src/routes/api/[...path]/field-redaction-gate.ts")).toBe(true);
    expect(isP0SourceFile("src/routes/api/[...path]/handlers/auth-session.ts")).toBe(true);
    expect(isP0SourceFile("src/utils/rate-limit/redis-client.ts")).toBe(true);
    expect(isP0SourceFile("src/utils/tenant-isolation.server.ts")).toBe(true);
    expect(isP0SourceFile("src/utils/tenant.ts")).toBe(true);
    expect(isP0SourceFile("src/routes/login/+page.server.ts")).toBe(true);
    expect(isP0SourceFile("src/routes/login/auth.remote.ts")).toBe(true);
    expect(isP0SourceFile("src/routes/(app)/user/user.remote.ts")).toBe(true);
    expect(isP0SourceFile("src/utils/logger.ts")).toBe(false);
    expect(isP0SourceFile("tests/unit/hooks/foo.test.ts")).toBe(false);
  });

  it("normalizes Windows separators and dot prefixes", () => {
    expect(normalizeRepoPath(".\\src\\hooks\\x.ts")).toBe("src/hooks/x.ts");
    expect(isP0SourceFile(".\\src\\hooks\\x.ts")).toBe(true);
  });
});

describe("restrictReportToP0", () => {
  it("drops instrumented non-P0 files so the budget total stays comparable", () => {
    const report = {
      "/repo/src/hooks/a.ts": { path: "/repo/src/hooks/a.ts" },
      "/repo/src/routes/health/+server.ts": {
        path: "/repo/src/routes/health/+server.ts",
      },
    };
    const restricted = restrictReportToP0(report, "/repo");
    expect(Object.keys(restricted)).toEqual(["/repo/src/hooks/a.ts"]);
  });
});

const NEWLY_INCLUDED = [
  "src/utils/rate-limit/index.ts",
  "src/utils/rate-limit/adaptive.ts",
  "src/utils/rate-limit/redis-client.ts",
  "src/utils/rate-limit/memory-store.ts",
  "src/utils/rate-limit/tenant-plan.ts",
  "src/utils/rate-limit/nested/extra.ts",
  "src/utils/tenant-isolation.server.ts",
  "src/utils/tenant.ts",
  "src/routes/api/[...path]/route-table.ts",
  "src/routes/api/[...path]/field-redaction-gate.ts",
] as const;

const EXISTING_INCLUDED = [
  "src/hooks/authentication.ts",
  "src/utils/security/csrf.ts",
  "src/routes/api/[...path]/+server.ts",
  "src/routes/api/[...path]/endpoint-permissions.ts",
  "src/routes/api/[...path]/handlers/auth-session.ts",
  "src/routes/api/[...path]/handlers/auth-2fa.ts",
  "src/routes/api/[...path]/handlers/auth-oidc.ts",
  "src/routes/login/+page.server.ts",
  "src/routes/login/auth.remote.ts",
  "src/routes/(app)/user/user.remote.ts",
] as const;

const NON_P0_CONTROLS = [
  "src/utils/rate-limit-page.ts",
  "src/utils/logger.ts",
  "src/routes/api/[...path]/handlers/media.ts",
  "src/routes/health/+server.ts",
  "src/services/content/content-service.ts",
  "scripts/test/lib/p0-coverage.ts",
  "tests/unit/rate-limit/adaptive.test.ts",
] as const;

describe("P0 coverage scope", () => {
  it.each(NEWLY_INCLUDED)("matches newly included P0 file %s", (file) => {
    expect(isP0SourceFile(file)).toBe(true);
  });

  it.each(EXISTING_INCLUDED)("keeps existing P0 file %s matched", (file) => {
    expect(isP0SourceFile(file)).toBe(true);
  });

  it.each(NON_P0_CONTROLS)("rejects non-P0 control file %s", (file) => {
    expect(isP0SourceFile(file)).toBe(false);
  });

  it("normalizes Windows separators for the expanded files", () => {
    expect(isP0SourceFile(".\\src\\utils\\tenant.ts")).toBe(true);
    expect(isP0SourceFile("src\\utils\\rate-limit\\index.ts")).toBe(true);
    expect(isP0SourceFile("src\\routes\\api\\[...path]\\route-table.ts")).toBe(true);
  });

  it("lists every include glob exactly once", () => {
    expect(new Set(P0_COVERAGE_INCLUDE).size).toBe(P0_COVERAGE_INCLUDE.length);
  });

  it("never mixes a bracket path segment with a wildcard", () => {
    // picomatch parses `[...path]` as a character class once the pattern also
    // has `*`, so a glob like `[...path]/handlers/auth*.ts` silently matched
    // nothing and excluded the auth handlers from the measured P0 surface.
    const broken = P0_COVERAGE_INCLUDE.filter(
      (glob) => glob.includes("*") && /\[[^\]]+\]/.test(glob),
    );
    expect(broken).toEqual([]);
  });

  it("includes the rate-limit and multi-tenancy test directories in the P0 pass", () => {
    expect(P0_TEST_DIRS).toContain("tests/unit/rate-limit");
    expect(P0_TEST_DIRS).toContain("tests/unit/multi-tenancy");
    expect(P0_TEST_DIRS).toContain("tests/unit/utils");
    expect(P0_TEST_DIRS).toContain("tests/unit/api");
  });
});
