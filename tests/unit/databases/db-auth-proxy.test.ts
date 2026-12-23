/**
 * @file tests/unit/databases/db-auth-proxy.test.ts
 * @description Unit tests for the `auth` reactive proxy in `db.ts`, covering the
 * early-resolution fallback that reads `adapter.authService` before the auth
 * facade is promoted into `__AUTH_INSTANCE__`, plus `this`-preserving method
 * binding and the precedence of the promoted global.
 *
 * The `@src/databases/db` module is normally mocked by the shared unit setup, so
 * these tests load the real module via `vi.importActual` and drive the proxy
 * through `globalThis`-backed keys (`__AUTH_INSTANCE__` / `__DB_ADAPTER_INSTANCE__`).
 */

import { afterEach, describe, expect, it, vi } from "vitest";

const AUTH_KEY = "__AUTH_INSTANCE__";
const ADAPTER_KEY = "__DB_ADAPTER_INSTANCE__";

function clearGlobals(): void {
  delete (globalThis as Record<string, unknown>)[AUTH_KEY];
  delete (globalThis as Record<string, unknown>)[ADAPTER_KEY];
}

async function loadRealDb() {
  return vi.importActual<typeof import("@src/databases/db")>("@src/databases/db");
}

describe("db.ts auth proxy", () => {
  afterEach(clearGlobals);

  it("resolves auth methods from adapter.authService before global promotion", async () => {
    const { auth } = await loadRealDb();
    const seenThis: unknown[] = [];
    const service = {
      login: function (this: unknown): string {
        seenThis.push(this);
        return "ok";
      },
    };
    (globalThis as Record<string, unknown>)[ADAPTER_KEY] = { authService: service };
    delete (globalThis as Record<string, unknown>)[AUTH_KEY];

    const bound = (auth as { login: () => string }).login;
    expect(typeof bound).toBe("function");
    expect(bound()).toBe("ok");
    expect(seenThis[0]).toBe(service);
  });

  it("prefers the promoted __AUTH_INSTANCE__ and preserves `this`", async () => {
    const { auth } = await loadRealDb();
    const promoted = {
      login: function (this: unknown): unknown {
        return this;
      },
    };
    (globalThis as Record<string, unknown>)[AUTH_KEY] = promoted;
    (globalThis as Record<string, unknown>)[ADAPTER_KEY] = {
      authService: { login: () => "wrong" },
    };

    const bound = (auth as { login: () => unknown }).login;
    expect(bound()).toBe(promoted);
  });
});
