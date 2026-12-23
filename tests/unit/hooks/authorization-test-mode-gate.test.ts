/**
 * @file tests/unit/hooks/authorization-test-mode-gate.test.ts
 * @description H7 regression: a stray `VITE_TEST_MODE=true` must NOT disable
 * `/api` authorization on a production server.
 *
 * `VITE_`-prefixed variables are exposed to the client bundle by Vite convention, so
 * operators set them for frontend work. The authorization hook used to re-derive
 * `IS_TEST_MODE` from `TEST_MODE`/`VITE_TEST_MODE` with no production guard and
 * early-returned for every `/api` path, skipping `checkEndpointPermission` and
 * `checkMfaRequirement`. It now imports the production-gated flag from
 * `@utils/hook-utils`, which requires `TEST_API_SECRET` (or an explicit
 * `ALLOW_TEST_MODE_IN_PROD=true`) whenever `NODE_ENV=production`.
 */

import { describe, it, expect, vi } from "vitest";
import type { RequestEvent } from "@sveltejs/kit";
import { applyHooksEnv, restoreHooksEnv, snapshotHooksEnv } from "./hooks-fixtures";

vi.mock("@src/databases/db", () => ({
  dbAdapter: {
    auth: { validateSession: vi.fn(), getAllRoles: vi.fn().mockResolvedValue([]) },
    collection: { getModel: vi.fn() },
  },
  getDb: vi.fn().mockReturnValue({
    auth: { validateSession: vi.fn(), getAllRoles: vi.fn().mockResolvedValue([]) },
  }),
  isDbConnected: vi.fn().mockReturnValue(true),
  getDbInitPromise: vi.fn().mockResolvedValue(undefined),
  auth: new Proxy({}, { get: () => undefined }),
}));

vi.mock("$app/environment", () => ({
  browser: false,
  dev: false,
}));

describe("authorization hook — production test-mode gate", () => {
  it("does not bypass /api authorization when VITE_TEST_MODE=true and no test secret", async () => {
    const saved = snapshotHooksEnv();
    try {
      applyHooksEnv({
        NODE_ENV: "production",
        VITE_TEST_MODE: "true",
        TEST_MODE: undefined,
        PLAYWRIGHT_TEST: undefined,
        TEST_API_SECRET: undefined,
        ALLOW_TEST_MODE_IN_PROD: undefined,
      });

      vi.resetModules();
      const { handleAuthorization } = await import("@src/hooks/handle-authorization");

      const event = {
        url: new URL("http://localhost/api/collections"),
        request: new Request("http://localhost/api/collections"),
        locals: { user: null, roles: [], cms: { context: { isLocal: false } } },
        cookies: { get: vi.fn(), set: vi.fn(), delete: vi.fn() },
      } as unknown as RequestEvent;
      const resolve = vi.fn().mockResolvedValue(new Response("bypassed"));

      const response = await handleAuthorization({ event, resolve } as never);

      // Test-mode pass-through would have called resolve() and returned its body.
      expect(resolve).not.toHaveBeenCalled();
      expect((response as Response).status).toBe(401);
    } finally {
      restoreHooksEnv(saved);
      vi.resetModules();
    }
  });

  it("still bypasses /api authorization in a production harness that carries TEST_API_SECRET", async () => {
    const saved = snapshotHooksEnv();
    try {
      applyHooksEnv({
        NODE_ENV: "production",
        VITE_TEST_MODE: "true",
        TEST_MODE: undefined,
        PLAYWRIGHT_TEST: undefined,
        TEST_API_SECRET: "harness-secret",
        ALLOW_TEST_MODE_IN_PROD: undefined,
      });

      vi.resetModules();
      const { handleAuthorization } = await import("@src/hooks/handle-authorization");

      const event = {
        url: new URL("http://localhost/api/collections"),
        request: new Request("http://localhost/api/collections", {
          headers: { "x-test-secret": "harness-secret" },
        }),
        locals: { user: null, roles: [], cms: { context: { isLocal: false } } },
        cookies: { get: vi.fn(), set: vi.fn(), delete: vi.fn() },
      } as unknown as RequestEvent;
      const resolve = vi.fn().mockResolvedValue(new Response("ok"));

      const response = await handleAuthorization({ event, resolve } as never);

      expect(resolve).toHaveBeenCalled();
      expect(await (response as Response).text()).toBe("ok");
    } finally {
      restoreHooksEnv(saved);
      vi.resetModules();
    }
  });
});
