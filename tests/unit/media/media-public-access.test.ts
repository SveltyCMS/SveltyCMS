/**
 * @file tests/unit/media/media-public-access.test.ts
 * @description MEDIA-08 — public/global media URLs stay reachable without a
 * session; only `private`/`protected` (or signed) assets require auth.
 *
 * The `/files/**` route owns the access decision. The middleware must classify
 * it as static/public so a browser following a copied asset URL is not bounced
 * to `/login` before the route can decide.
 */

import { describe, expect, it } from "vitest";
import { isPublicRoute, isStaticOrInternalRequest } from "@utils/hook-utils";
import { decideMediaAccess } from "@utils/media/media-access";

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

describe("public media contract", () => {
  it("serves a public global asset to an anonymous caller", () => {
    expect(
      decideMediaAccess({
        access: "public",
        authenticated: false,
        callerTenantId: null,
        pathTenant: "global",
      }),
    ).toEqual({ allowed: true, reason: "public" });
  });

  it("still requires auth for a private asset", () => {
    expect(
      decideMediaAccess({
        access: "private",
        authenticated: false,
        callerTenantId: null,
        pathTenant: "tenant-a",
      }),
    ).toEqual({ allowed: false, reason: "auth-required" });
  });

  it("lets a valid signed URL through regardless of session", () => {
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
