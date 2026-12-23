/**
 * @file tests/integration/api/collection-structure.test.ts
 * @description Promote collection-builder risk out of flaky E2E into HTTP:
 * authenticated content/collections structure is readable; unauth denied.
 *
 * Full GUI create flows stay in one golden E2E; this locks the headless surface
 * the builder load path depends on.
 */

import { beforeAll, describe, expect, it } from "vitest";
import { waitForServer } from "../helpers/server";
import { prepareAuthenticatedContext } from "../helpers/test-setup";
import { authGet } from "../helpers/config-http";
import { expectErrorResult } from "../helpers/negative-assertions";

const AUTH_REQUIRED = {
  status: 401,
  code: "UNAUTHORIZED",
  message: "Authentication required",
} as const;

describe("Collection structure HTTP (builder dependency)", () => {
  let adminCookie: string;

  beforeAll(async () => {
    await waitForServer();
    adminCookie = await prepareAuthenticatedContext();
  }, 120_000);

  it("GET /api/collections without auth → 401 UNAUTHORIZED", async () => {
    const result = await authGet("/api/collections");
    expectErrorResult(result, AUTH_REQUIRED, "unauth GET /api/collections");
  });

  it("GET /api/collections as admin → 200 list envelope", async () => {
    const { status, body } = await authGet("/api/collections", adminCookie);
    expect(status).toBe(200);
    // Empty install is OK — structure is an array or success envelope
    const raw = body?.data ?? body;
    const ok = Array.isArray(raw) || body?.success === true || (raw && typeof raw === "object");
    expect(ok, `unexpected collections body: ${JSON.stringify(body).slice(0, 200)}`).toBe(true);
  });

  it("GET /api/content without auth → 401 UNAUTHORIZED", async () => {
    const result = await authGet("/api/content");
    // A missing route (404) must not satisfy the unauth contract.
    expectErrorResult(result, AUTH_REQUIRED, "unauth GET /api/content");
  });
});
