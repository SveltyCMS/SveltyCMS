/**
 * @file tests/unit/media/media-access.test.ts
 * @description Private-media access decision table and free-text search read-surface classification.
 *
 * Features:
 * - media-access: original suite (kept verbatim)
 * - media-search-waf: merged suite preserved verbatim under its stem describe
 */

import { describe, expect, it } from "vitest";
import { decideMediaAccess, isPrivateAccessEnforced } from "../../../src/utils/media/media-access";
import { isPublicRoute, isStaticOrInternalRequest } from "@utils/hook-utils";
import { scanPayload } from "@src/services/security/threat-scan";
import { scanReadSurface } from "@utils/security/read-surface";

const base = { pathTenant: "tenant-a", authenticated: true, callerTenantId: "tenant-a" } as const;

describe("decideMediaAccess", () => {
  it("serves public media to anyone", () => {
    expect(
      decideMediaAccess({ ...base, access: "public", authenticated: false, callerTenantId: null }),
    ).toEqual({ allowed: true, reason: "public" });
  });

  it("treats a missing/legacy access value as public", () => {
    expect(decideMediaAccess({ ...base, access: undefined })).toEqual({
      allowed: true,
      reason: "legacy-unmarked",
    });
  });

  it("restricts both private and protected", () => {
    expect(decideMediaAccess({ ...base, access: "protected" })).toEqual({
      allowed: true,
      reason: "owner-tenant",
    });
    expect(decideMediaAccess({ ...base, access: "protected", authenticated: false })).toMatchObject(
      { allowed: false },
    );
  });

  it("requires authentication for private media", () => {
    expect(
      decideMediaAccess({ ...base, access: "private", authenticated: false, callerTenantId: null }),
    ).toEqual({ allowed: false, reason: "auth-required" });
  });

  it("allows an authenticated caller in the owning tenant", () => {
    expect(decideMediaAccess({ ...base, access: "private" })).toEqual({
      allowed: true,
      reason: "owner-tenant",
    });
  });

  it("denies a caller from another tenant", () => {
    expect(decideMediaAccess({ ...base, access: "private", callerTenantId: "tenant-b" })).toEqual({
      allowed: false,
      reason: "tenant-mismatch",
    });
  });

  it("denies a non-admin whose tenant is 'global'", () => {
    expect(
      decideMediaAccess({ ...base, access: "private", callerTenantId: "global", isAdmin: false }),
    ).toEqual({ allowed: false, reason: "tenant-mismatch" });
  });

  it("allows a system admin regardless of tenant", () => {
    expect(
      decideMediaAccess({
        ...base,
        access: "private",
        callerTenantId: "tenant-b",
        isAdmin: true,
      }),
    ).toEqual({ allowed: true, reason: "admin" });
  });

  it("denies an authenticated caller with no tenant context", () => {
    expect(decideMediaAccess({ ...base, access: "private", callerTenantId: null })).toEqual({
      allowed: false,
      reason: "tenant-mismatch",
    });
  });

  it("lets a valid signed URL win even for an anonymous private request", () => {
    expect(
      decideMediaAccess({
        access: "private",
        authenticated: false,
        callerTenantId: null,
        pathTenant: "tenant-a",
        signedUrlValid: true,
      }),
    ).toEqual({ allowed: true, reason: "signed-url" });
  });
});

describe("isPrivateAccessEnforced", () => {
  it("enforces when the setting is unconfigured (fail closed by default)", () => {
    expect(isPrivateAccessEnforced(undefined)).toBe(true);
    expect(isPrivateAccessEnforced(null)).toBe(true);
  });

  it("enforces when the setting is explicitly true", () => {
    expect(isPrivateAccessEnforced(true)).toBe(true);
  });

  it("only an explicit false opts out", () => {
    expect(isPrivateAccessEnforced(false)).toBe(false);
  });
});

describe("/files/** middleware classification", () => {
  it("is a static/public surface (no login redirect)", () => {
    const url = "/files/global/abc123/original/hero.png";
    expect(isStaticOrInternalRequest(url)).toBe(true);
    expect(isPublicRoute(url, false, "GET")).toBe(true);
  });

  it("also classifies an extensionless storage path", () => {
    expect(isStaticOrInternalRequest("/files/tenant-a/abc123/variants/thumbnail-200")).toBe(true);
  });
});

describe("media-search-waf", () => {
  describe("scanReadSurface — free-text search", () => {
    it("documents the raw payload scanner's apostrophe false positive", () => {
      expect(scanPayload("O'Neil")).toBe("critical");
    });

    it("allows an apostrophe in the gallery search query", () => {
      expect(scanReadSurface("/mediagallery", "?q=O'Neil")).toBe("none");
      expect(scanReadSurface("/mediagallery", "?q=O%27Neil")).toBe("none");
      expect(scanReadSurface("/api/media/search", "?filename=D%27Angelo.pdf")).toBe("none");
    });

    it("does not run SQL-keyword heuristics on free-text search", () => {
      expect(scanReadSurface("/mediagallery", "?q=union%20select%20from")).toBe("none");
    });

    it("still flags a dangerous pathname and traversal", () => {
      expect(scanReadSurface("/api/media/../../etc/passwd", "")).not.toBe("none");
      expect(scanReadSurface("/api/media/<script>alert(1)</script>", "")).not.toBe("none");
    });
  });
});
