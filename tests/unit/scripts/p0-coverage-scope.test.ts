/**
 * @file tests/unit/scripts/p0-coverage-scope.test.ts
 * @description Pins the expanded P0 coverage surface (rate-limit engine, tenant
 * helpers, route table, field-redaction gate) so a regression in the logic the
 * security hooks call cannot silently fall outside the measured gate.
 */

import { describe, expect, it } from "vitest";
import {
  P0_COVERAGE_INCLUDE,
  P0_TEST_DIRS,
  isP0SourceFile,
} from "../../../scripts/test/lib/p0-coverage.ts";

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
