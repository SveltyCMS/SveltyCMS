/**
 * @file tests/unit/media/media-public-access.test.ts
 * @description MEDIA-08 — public/global media URLs stay reachable without a
 * session; only `private`/`protected` (or signed) assets require auth.
 *
 * The `/files/**` route owns the access decision (pinned in media-access.test.ts).
 * The middleware must classify it as static/public so a browser following a copied
 * asset URL is not bounced to `/login` before the route can decide.
 */

import { describe, expect, it } from "vitest";
import { isPublicRoute, isStaticOrInternalRequest } from "@utils/hook-utils";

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
