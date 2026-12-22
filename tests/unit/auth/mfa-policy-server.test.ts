/**
 * @file tests/unit/auth/mfa-policy-server.test.ts
 * @description Role-mandated MFA policy resolver: null user, missing role
 * source, adapter fallback, lookup failure, and role-mandated success.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  auth: null as { getAllRoles?: (options?: unknown) => Promise<unknown[]> } | null,
  adapterAuth: null as { getAllRoles?: (options?: unknown) => Promise<unknown[]> } | null,
}));

vi.mock("@src/databases/db", () => ({
  get auth() {
    return state.auth;
  },
  get dbAdapter() {
    return { auth: state.adapterAuth };
  },
}));

import {
  resolveLoginMfaPolicy,
  resolveRoleMfaRequirement,
} from "@src/utils/server/mfa-policy.server";

const USER = {
  _id: "u1",
  email: "u@test.local",
  role: "editor",
  is2FAEnabled: false,
  tenantId: null,
} as never;

describe("resolveRoleMfaRequirement", () => {
  beforeEach(() => {
    state.auth = null;
    state.adapterAuth = null;
  });

  it("returns no requirement for a missing user", async () => {
    await expect(resolveRoleMfaRequirement(null)).resolves.toEqual({
      mfaRequired: false,
      roles: [],
    });
  });

  it("returns no requirement when no role source is available", async () => {
    await expect(resolveRoleMfaRequirement(USER)).resolves.toEqual({
      mfaRequired: false,
      roles: [],
    });
  });

  it("falls back to the adapter auth role source", async () => {
    const roles = [{ _id: "editor", name: "Editor", permissions: [], mfaRequired: false }];
    state.adapterAuth = { getAllRoles: vi.fn().mockResolvedValue(roles) };

    const result = await resolveRoleMfaRequirement(USER);

    expect(result.roles).toEqual(roles);
    expect(result.mfaRequired).toBe(false);
  });

  it("logs and degrades when the role lookup throws", async () => {
    state.auth = { getAllRoles: vi.fn().mockRejectedValue(new Error("db unavailable")) };

    await expect(resolveLoginMfaPolicy(USER)).resolves.toEqual({
      roleMfaRequired: false,
      requires2FA: false,
      mfaRequired: false,
      roles: [],
    });
  });

  it("flags a role-mandated MFA user for the login challenge", async () => {
    state.auth = {
      getAllRoles: vi
        .fn()
        .mockResolvedValue([{ _id: "editor", name: "Editor", permissions: [], mfaRequired: true }]),
    };

    await expect(resolveLoginMfaPolicy(USER)).resolves.toMatchObject({
      roleMfaRequired: true,
      requires2FA: true,
      mfaRequired: true,
    });
  });
});
