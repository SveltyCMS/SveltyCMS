/**
 * @file tests/unit/databases/relational-auth-map-user.test.ts
 * @description
 * Unit guard for `RelationalAuthModule.mapUser()` — the single boundary that
 * turns an adapter row into the shared `User` shape for SQLite, PostgreSQL and
 * MariaDB (parity with MongoDB's `mapUser`).
 *
 * Features:
 * - Boolean columns are coerced to real booleans: the raw-SQLite fast path
 *   returns integer `0/1`, and the 2FA flow compares `is2FAEnabled === true` /
 *   `twoFactorPending === true`, so a raw integer must never leak through
 * - `isRegistered`, `blocked`, `isAdmin`, `emailVerified` keep their truthiness
 *   (falsy values stay `false`, never inverted)
 * - Primary-role precedence: `roleIds[0]` > `role` (when not `"user"`) > `"user"`
 * - A missing row throws instead of returning a half-built user
 */

import { describe, expect, it } from "vitest";
import { RelationalAuthModule } from "@src/databases/core/relational-auth";

/** Subclass exposing the protected mapper without touching adapter state. */
class ExposedRelationalAuth extends RelationalAuthModule {
  map(row: unknown) {
    return this.mapUser(row);
  }
}

function makeAuth() {
  return new ExposedRelationalAuth({} as never, {} as never);
}

function userRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    _id: "user-1",
    email: "user@example.com",
    username: "user",
    role: "user",
    roleIds: ["user"],
    isRegistered: true,
    blocked: false,
    isAdmin: false,
    emailVerified: true,
    is2FAEnabled: false,
    twoFactorPending: false,
    permissions: [],
    tenantId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("RelationalAuthModule.mapUser", () => {
  it("throws when the row is missing", () => {
    const auth = makeAuth();
    expect(() => auth.map(null)).toThrow("User not found");
  });

  it("coerces raw-SQLite integer flags (0/1) to real booleans", () => {
    const auth = makeAuth();

    const enabled = auth.map(
      userRow({ is2FAEnabled: 1, twoFactorPending: 1, isRegistered: 1, emailVerified: 1 }),
    );
    expect(enabled.is2FAEnabled).toBe(true);
    expect(enabled.twoFactorPending).toBe(true);
    expect(enabled.isRegistered).toBe(true);
    expect(enabled.emailVerified).toBe(true);

    const disabled = auth.map(
      userRow({ is2FAEnabled: 0, twoFactorPending: 0, isRegistered: 0, emailVerified: 0 }),
    );
    expect(disabled.is2FAEnabled).toBe(false);
    expect(disabled.twoFactorPending).toBe(false);
    expect(disabled.isRegistered).toBe(false);
    expect(disabled.emailVerified).toBe(false);
  });

  it("keeps truthiness for isRegistered / blocked / isAdmin (no inversion)", () => {
    const auth = makeAuth();

    const truthy = auth.map(userRow({ isRegistered: true, blocked: true, isAdmin: true }));
    expect(truthy.isRegistered).toBe(true);
    expect(truthy.blocked).toBe(true);
    expect(truthy.isAdmin).toBe(true);

    const falsy = auth.map(userRow({ isRegistered: false, blocked: false, isAdmin: false }));
    expect(falsy.isRegistered).toBe(false);
    expect(falsy.blocked).toBe(false);
    expect(falsy.isAdmin).toBe(false);
  });

  it("treats absent boolean columns as false", () => {
    const auth = makeAuth();
    const row = userRow();
    delete row.isRegistered;
    delete row.blocked;
    delete row.isAdmin;
    delete row.emailVerified;
    delete row.is2FAEnabled;
    delete row.twoFactorPending;

    const mapped = auth.map(row);
    expect(mapped.isRegistered).toBe(false);
    expect(mapped.blocked).toBe(false);
    expect(mapped.isAdmin).toBe(false);
    expect(mapped.emailVerified).toBe(false);
    expect(mapped.is2FAEnabled).toBe(false);
    expect(mapped.twoFactorPending).toBe(false);
  });

  it("resolves the primary role: roleIds[0] > role (unless 'user') > 'user'", () => {
    const auth = makeAuth();

    expect(auth.map(userRow({ roleIds: ["editor", "user"], role: "user" })).role).toBe("editor");
    expect(auth.map(userRow({ roleIds: [], role: "editor" })).role).toBe("editor");
    expect(auth.map(userRow({ roleIds: [], role: "user" })).role).toBe("user");
    expect(auth.map(userRow({ roleIds: [], role: undefined })).role).toBe("user");
  });
});
