/**
 * @file tests/unit/auth/mfa-policy.test.ts
 * @description Pure unit tests for the shared MFA policy predicates in `src/databases/auth/mfa-policy.ts`.
 *
 * ### Features:
 * - `hasInteractiveMfaAmr` rejects password, trusted-device, otp and missing markers; accepts `mfa`/`webauthn`
 * - `requiresSecondFactorForLogin` covers enrollment, role-mandated MFA, plain users and null users
 * - `roleMfaRejectsSessionAmr` combines the role policy with the interactive AMR proof
 * - `resolveRoleMfaRequirement`/`resolveLoginMfaPolicy`: supplied roles, adapter fallback, fail-closed errors
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  hasInteractiveMfaAmr,
  requiresSecondFactorForLogin,
  roleMfaRejectsSessionAmr,
} from "@src/databases/auth/two-factor-auth";
import { validateSessionMfaRequirement } from "@src/databases/auth/permissions";
import type { Role, User } from "@src/databases/auth/types";

const MFA_ROLE = {
  _id: "role_mfa",
  name: "mfa-role",
  mfaRequired: true,
  permissions: [],
} as unknown as Role;

const PLAIN_ROLE = {
  _id: "role_plain",
  name: "plain-role",
  permissions: [],
} as unknown as Role;

const ENROLLED_PLAIN_ROLE_USER = {
  _id: "user-enrolled",
  email: "enrolled@test.local",
  role: "role_plain",
  is2FAEnabled: true,
} as unknown as User;

const ENROLLED_MFA_ROLE_USER = {
  _id: "user-enrolled-mfa",
  email: "enrolled-mfa@test.local",
  role: "role_mfa",
  is2FAEnabled: true,
} as unknown as User;

const UNENROLLED_MFA_ROLE_USER = {
  _id: "user-unenrolled-mfa",
  email: "unenrolled-mfa@test.local",
  role: "role_mfa",
  is2FAEnabled: false,
} as unknown as User;

const PLAIN_USER = {
  _id: "user-plain",
  email: "plain@test.local",
  role: "role_plain",
  is2FAEnabled: false,
} as unknown as User;

const policyServerState = vi.hoisted(() => ({
  auth: null as { getAllRoles?: (options?: unknown) => Promise<unknown[]> } | null,
  adapterAuth: null as { getAllRoles?: (options?: unknown) => Promise<unknown[]> } | null,
}));

vi.mock("@src/databases/db", () => ({
  get auth() {
    return policyServerState.auth;
  },
  get dbAdapter() {
    return { auth: policyServerState.adapterAuth };
  },
}));

import {
  resolveLoginMfaPolicy,
  resolveRoleMfaRequirement,
} from "@src/utils/server/mfa-policy.server";

const SERVER_USER = {
  _id: "u1",
  email: "u@test.local",
  role: "editor",
  is2FAEnabled: false,
  tenantId: null,
} as never;

describe("hasInteractiveMfaAmr", () => {
  it("rejects non-interactive and missing AMR markers", () => {
    expect(hasInteractiveMfaAmr(undefined)).toBe(false);
    expect(hasInteractiveMfaAmr(null)).toBe(false);
    expect(hasInteractiveMfaAmr([])).toBe(false);
    expect(hasInteractiveMfaAmr(["pwd"])).toBe(false);
    expect(hasInteractiveMfaAmr(["pwd", "trusted_device"])).toBe(false);
    expect(hasInteractiveMfaAmr(["otp"])).toBe(false);
    // Presence-only passkey assertion (no UV) is not an interactive MFA proof.
    expect(hasInteractiveMfaAmr(["webauthn_up"])).toBe(false);
  });

  it("accepts interactive second-factor proofs", () => {
    expect(hasInteractiveMfaAmr(["pwd", "mfa"])).toBe(true);
    expect(hasInteractiveMfaAmr(["mfa"])).toBe(true);
    expect(hasInteractiveMfaAmr(["webauthn"])).toBe(true);
    expect(hasInteractiveMfaAmr(["pwd", "webauthn"])).toBe(true);
  });
});

describe("requiresSecondFactorForLogin", () => {
  it("returns false for a missing user", () => {
    expect(requiresSecondFactorForLogin(null, [MFA_ROLE])).toBe(false);
    expect(requiresSecondFactorForLogin(undefined, [MFA_ROLE])).toBe(false);
  });

  it("requires a second factor for an enrolled user", () => {
    expect(requiresSecondFactorForLogin(ENROLLED_PLAIN_ROLE_USER, [PLAIN_ROLE])).toBe(true);
    expect(requiresSecondFactorForLogin(ENROLLED_PLAIN_ROLE_USER)).toBe(true);
  });

  it("requires a second factor when the assigned role mandates MFA", () => {
    expect(requiresSecondFactorForLogin(UNENROLLED_MFA_ROLE_USER, [MFA_ROLE])).toBe(true);
    expect(requiresSecondFactorForLogin(ENROLLED_MFA_ROLE_USER, [MFA_ROLE])).toBe(true);
  });

  it("does not require a second factor for a plain user with a non-MFA role", () => {
    expect(requiresSecondFactorForLogin(PLAIN_USER, [PLAIN_ROLE])).toBe(false);
    expect(requiresSecondFactorForLogin(PLAIN_USER, [])).toBe(false);
  });
});

describe("roleMfaRejectsSessionAmr", () => {
  it("rejects non-interactive AMR for a role-mandated user", () => {
    for (const amr of [
      ["pwd"],
      ["pwd", "trusted_device"],
      ["otp"],
      ["webauthn_up"],
      [],
      undefined,
      null,
    ] as const) {
      expect(roleMfaRejectsSessionAmr(ENROLLED_MFA_ROLE_USER, [MFA_ROLE], amr)).toBe(true);
    }
  });

  it("denies a presence-only passkey session when the role later requires MFA", () => {
    expect(validateSessionMfaRequirement(ENROLLED_MFA_ROLE_USER, [MFA_ROLE], ["webauthn_up"])).toBe(
      false,
    );
    expect(validateSessionMfaRequirement(ENROLLED_MFA_ROLE_USER, [MFA_ROLE], ["webauthn"])).toBe(
      true,
    );
  });

  it("accepts interactive AMR for a role-mandated user", () => {
    expect(roleMfaRejectsSessionAmr(ENROLLED_MFA_ROLE_USER, [MFA_ROLE], ["pwd", "mfa"])).toBe(
      false,
    );
    expect(roleMfaRejectsSessionAmr(ENROLLED_MFA_ROLE_USER, [MFA_ROLE], ["mfa"])).toBe(false);
    expect(roleMfaRejectsSessionAmr(ENROLLED_MFA_ROLE_USER, [MFA_ROLE], ["webauthn"])).toBe(false);
  });

  it("accepts any AMR for a non-MFA role or a missing user", () => {
    expect(roleMfaRejectsSessionAmr(PLAIN_USER, [PLAIN_ROLE], ["pwd"])).toBe(false);
    expect(roleMfaRejectsSessionAmr(PLAIN_USER, [PLAIN_ROLE], undefined)).toBe(false);
    expect(roleMfaRejectsSessionAmr(null, [MFA_ROLE], ["pwd"])).toBe(false);
    expect(roleMfaRejectsSessionAmr(ENROLLED_MFA_ROLE_USER, [], ["pwd"])).toBe(false);
  });
});

describe("resolveRoleMfaRequirement", () => {
  beforeEach(() => {
    policyServerState.auth = null;
    policyServerState.adapterAuth = null;
  });

  it("returns no requirement for a missing user", async () => {
    await expect(resolveRoleMfaRequirement(null)).resolves.toEqual({
      mfaRequired: false,
      roles: [],
    });
  });

  it("uses supplied roles directly without touching the DB", async () => {
    const roles = [
      { _id: "editor", name: "Editor", permissions: [], mfaRequired: true },
    ] as unknown as Role[];

    await expect(resolveRoleMfaRequirement(SERVER_USER, { roles })).resolves.toEqual({
      mfaRequired: true,
      roles,
    });
  });

  it("fails closed when no role source is available", async () => {
    await expect(resolveRoleMfaRequirement(SERVER_USER)).rejects.toMatchObject({
      status: 503,
      code: "MFA_POLICY_UNAVAILABLE",
    });
  });

  it("falls back to the adapter auth role source", async () => {
    const roles = [{ _id: "editor", name: "Editor", permissions: [], mfaRequired: false }];
    policyServerState.adapterAuth = { getAllRoles: vi.fn().mockResolvedValue(roles) };

    const result = await resolveRoleMfaRequirement(SERVER_USER);

    expect(result.roles).toEqual(roles);
    expect(result.mfaRequired).toBe(false);
  });

  it("fails closed when the role lookup throws", async () => {
    policyServerState.auth = {
      getAllRoles: vi.fn().mockRejectedValue(new Error("db unavailable")),
    };

    await expect(resolveLoginMfaPolicy(SERVER_USER)).rejects.toMatchObject({
      status: 503,
      code: "MFA_POLICY_UNAVAILABLE",
      message: expect.stringContaining("role catalog lookup failed"),
    });
  });

  it("fails closed when the role catalog returns a malformed non-array result", async () => {
    policyServerState.auth = {
      getAllRoles: vi.fn().mockResolvedValue({ roles: [] } as unknown as unknown[]),
    };

    await expect(resolveRoleMfaRequirement(SERVER_USER)).rejects.toMatchObject({
      status: 503,
      code: "MFA_POLICY_UNAVAILABLE",
      message: expect.stringContaining("malformed role catalog"),
    });
  });

  it("flags a role-mandated MFA user for the login challenge", async () => {
    policyServerState.auth = {
      getAllRoles: vi
        .fn()
        .mockResolvedValue([{ _id: "editor", name: "Editor", permissions: [], mfaRequired: true }]),
    };

    await expect(resolveLoginMfaPolicy(SERVER_USER)).resolves.toMatchObject({
      roleMfaRequired: true,
      requires2FA: true,
      mfaRequired: true,
    });
  });
});
