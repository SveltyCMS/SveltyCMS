/**
 * @file tests/unit/auth/login-method-mfa-matrix.test.ts
 * @description Truth-table matrix for login methods (AMR) × role `mfaRequired`
 * across the session guard, pure policy predicates and login policy resolver.
 *
 * Uses the real exported functions (no mocking of code under test):
 * - `checkMfaRequirement` (hooks/handle-authorization)
 * - `hasInteractiveMfaAmr` / `requiresSecondFactorForLogin` (databases/auth/mfa-policy)
 * - `isMfaRequiredForUser` / `validateSessionMfaRequirement` (databases/auth/permissions)
 * - `resolveLoginMfaPolicy` with an explicit `roles` array (no DB lookup)
 *
 * Features:
 * - Protected API/page/remote paths: non-interactive AMR (`pwd`, `otp`, `oidc`,
 *   `saml`, `oauth`, `trusted_device`, empty) → 403 MFA_REQUIRED / redirect
 * - Interactive AMR (`pwd+mfa`, `mfa`, `webauthn`) → allowed
 * - Exempt paths (`/user`, `/api/auth/2fa`, `/logout`, `/api/auth/session`,
 *   remote auth bootstrap) → allowed even when unenrolled and without AMR
 * - Enrolled-but-not-proven sessions stay denied; unenrolled role-mandated users
 *   receive the enrollment message; non-MFA roles stay open for every AMR
 * - `trusted_device` never satisfies role MFA; high-privilege paths return
 *   STEP_UP_MFA_REQUIRED / step-up redirect; non-bootstrap remote paths block
 * - Source-contract assertion that every approved `.createSession(` caller in
 *   `scripts/check/check-auth-session-creation.ts` still passes its AMR rule
 */

import { describe, expect, it } from "vitest";
import { checkMfaRequirement } from "@src/hooks/handle-authorization";
import {
  hasInteractiveMfaAmr,
  requiresSecondFactorForLogin,
  roleMfaRejectsSessionAmr,
} from "@src/databases/auth/mfa-policy";
import {
  isMfaRequiredForUser,
  validateSessionMfaRequirement,
} from "@src/databases/auth/permissions";
import { resolveLoginMfaPolicy } from "@src/utils/server/mfa-policy.server";
import { AppError } from "@utils/error-handling";
import {
  APPROVED_SESSION_CALLERS,
  findSessionCreationOffenses,
} from "../../../scripts/check/check-auth-session-creation";
import type { Role, User } from "@src/databases/auth/types";

const MFA_ROLE: Role = {
  _id: "role_mfa" as Role["_id"],
  name: "MFA Required",
  permissions: [],
  mfaRequired: true,
};
const PLAIN_ROLE: Role = {
  _id: "role_plain" as Role["_id"],
  name: "Plain",
  permissions: [],
};

function makeUser(role: Role, overrides: Partial<User> = {}): User {
  return {
    _id: "user-mfa-matrix",
    email: `${String(role._id)}@example.test`,
    role: String(role._id),
    permissions: [],
    is2FAEnabled: false,
    ...overrides,
  } as unknown as User;
}

const ENROLLED_MFA_USER = makeUser(MFA_ROLE, {
  is2FAEnabled: true,
  _id: "user-mfa-enrolled" as User["_id"],
});
const UNENROLLED_MFA_USER = makeUser(MFA_ROLE, {
  is2FAEnabled: false,
  _id: "user-mfa-unenrolled" as User["_id"],
});
const PLAIN_USER = makeUser(PLAIN_ROLE, {
  is2FAEnabled: false,
  _id: "user-plain" as User["_id"],
});
const ENROLLED_PLAIN_USER = makeUser(PLAIN_ROLE, {
  is2FAEnabled: true,
  _id: "user-plain-enrolled" as User["_id"],
});

type Outcome =
  | { kind: "allowed" }
  | { kind: "api-error"; status: number; code: string; message: string }
  | { kind: "redirect"; status: number; location: string };

function runCheck(
  user: unknown,
  roles: readonly Role[],
  pathname: string,
  isApi: boolean,
  amr?: string[],
): Outcome {
  try {
    checkMfaRequirement(user, roles, pathname, isApi, amr);
    return { kind: "allowed" };
  } catch (thrown) {
    if (thrown instanceof AppError) {
      return {
        kind: "api-error",
        status: thrown.status,
        code: String(thrown.code),
        message: thrown.message,
      };
    }
    const redirectError = thrown as { status?: unknown; location?: unknown };
    if (
      redirectError &&
      typeof redirectError.status === "number" &&
      typeof redirectError.location === "string"
    ) {
      return {
        kind: "redirect",
        status: redirectError.status,
        location: redirectError.location,
      };
    }
    throw thrown;
  }
}

function expectApiError(
  outcome: Outcome,
  status: number,
  code: string,
): {
  status: number;
  code: string;
  message: string;
} {
  expect(outcome.kind).toBe("api-error");
  if (outcome.kind !== "api-error") {
    throw new Error(`expected API error ${status} ${code}, got ${JSON.stringify(outcome)}`);
  }
  expect(outcome.status).toBe(status);
  expect(outcome.code).toBe(code);
  return outcome;
}

function expectRedirect(outcome: Outcome, location: string): void {
  expect(outcome.kind).toBe("redirect");
  if (outcome.kind !== "redirect") {
    throw new Error(`expected redirect to ${location}, got ${JSON.stringify(outcome)}`);
  }
  expect(outcome.status).toBe(302);
  expect(outcome.location).toBe(location);
}

const NON_INTERACTIVE_AMRS: ReadonlyArray<{ label: string; amr: string[] }> = [
  { label: "password (pwd)", amr: ["pwd"] },
  { label: "email one-time link (otp)", amr: ["otp"] },
  { label: "OIDC (oidc)", amr: ["oidc"] },
  { label: "SAML (saml)", amr: ["saml"] },
  { label: "OAuth (oauth)", amr: ["oauth"] },
  { label: "trusted device (trusted_device)", amr: ["trusted_device"] },
  { label: "empty", amr: [] },
  { label: "password + otp", amr: ["pwd", "otp"] },
  { label: "password + trusted_device", amr: ["pwd", "trusted_device"] },
];

const INTERACTIVE_AMRS: ReadonlyArray<{ label: string; amr: string[] }> = [
  { label: "password + mfa", amr: ["pwd", "mfa"] },
  { label: "mfa", amr: ["mfa"] },
  { label: "webauthn", amr: ["webauthn"] },
  { label: "password + webauthn", amr: ["pwd", "webauthn"] },
];

const ALL_AMRS: ReadonlyArray<{ label: string; amr: string[] }> = [
  ...NON_INTERACTIVE_AMRS,
  ...INTERACTIVE_AMRS,
];

describe("login-method × mfaRequired truth table", () => {
  for (const { label, amr } of NON_INTERACTIVE_AMRS) {
    it(`denies a role-mandated enrolled user with ${label} AMR`, () => {
      expect(hasInteractiveMfaAmr(amr)).toBe(false);
      expect(isMfaRequiredForUser(ENROLLED_MFA_USER, [MFA_ROLE])).toBe(true);
      expect(requiresSecondFactorForLogin(ENROLLED_MFA_USER, [MFA_ROLE])).toBe(true);
      expect(validateSessionMfaRequirement(ENROLLED_MFA_USER, [MFA_ROLE], amr)).toBe(false);
      expect(roleMfaRejectsSessionAmr(ENROLLED_MFA_USER, [MFA_ROLE], amr)).toBe(true);

      const apiError = expectApiError(
        runCheck(ENROLLED_MFA_USER, [MFA_ROLE], "/api/collections", true, amr),
        403,
        "MFA_REQUIRED",
      );
      expect(apiError.message).toBe("Multi-Factor Authentication is required for your role.");

      expectRedirect(
        runCheck(ENROLLED_MFA_USER, [MFA_ROLE], "/dashboard", false, amr),
        "/user?tab=security&mfa=required",
      );
    });
  }

  for (const { label, amr } of INTERACTIVE_AMRS) {
    it(`allows a role-mandated enrolled user with ${label} AMR`, () => {
      expect(hasInteractiveMfaAmr(amr)).toBe(true);
      expect(validateSessionMfaRequirement(ENROLLED_MFA_USER, [MFA_ROLE], amr)).toBe(true);
      expect(roleMfaRejectsSessionAmr(ENROLLED_MFA_USER, [MFA_ROLE], amr)).toBe(false);
      expect(requiresSecondFactorForLogin(ENROLLED_MFA_USER, [MFA_ROLE])).toBe(true);

      expect(runCheck(ENROLLED_MFA_USER, [MFA_ROLE], "/api/collections", true, amr)).toEqual({
        kind: "allowed",
      });
      expect(runCheck(ENROLLED_MFA_USER, [MFA_ROLE], "/dashboard", false, amr)).toEqual({
        kind: "allowed",
      });
    });
  }

  it("keeps validateSessionMfaRequirement complementary to checkMfaRequirement on protected paths", () => {
    for (const { amr } of ALL_AMRS) {
      const sessionSatisfied = validateSessionMfaRequirement(ENROLLED_MFA_USER, [MFA_ROLE], amr);
      const outcome = runCheck(ENROLLED_MFA_USER, [MFA_ROLE], "/api/collections", true, amr);

      expect(outcome.kind === "allowed").toBe(sessionSatisfied);
      expect(validateSessionMfaRequirement(ENROLLED_MFA_USER, [MFA_ROLE], amr)).toBe(
        !roleMfaRejectsSessionAmr(ENROLLED_MFA_USER, [MFA_ROLE], amr),
      );
      // Role-mandated logins always require a second factor regardless of session state.
      expect(requiresSecondFactorForLogin(ENROLLED_MFA_USER, [MFA_ROLE])).toBe(true);
    }
  });

  it("still denies an enrolled role-mandated user whose session only proved a password", () => {
    const user = makeUser(MFA_ROLE, {
      is2FAEnabled: true,
      _id: "user-enrolled-pwd" as User["_id"],
    });

    expect(validateSessionMfaRequirement(user, [MFA_ROLE], ["pwd"])).toBe(false);
    expect(requiresSecondFactorForLogin(user, [MFA_ROLE])).toBe(true);
    expectApiError(
      runCheck(user, [MFA_ROLE], "/api/collections", true, ["pwd"]),
      403,
      "MFA_REQUIRED",
    );
    expectRedirect(
      runCheck(user, [MFA_ROLE], "/collections/pages", false, ["pwd"]),
      "/user?tab=security&mfa=required",
    );
  });

  it("denies an unenrolled role-mandated user with the enrollment message, even with interactive AMR", () => {
    for (const amr of [[], ["pwd"], ["mfa"], ["webauthn"]]) {
      expect(isMfaRequiredForUser(UNENROLLED_MFA_USER, [MFA_ROLE])).toBe(true);
      expect(requiresSecondFactorForLogin(UNENROLLED_MFA_USER, [MFA_ROLE])).toBe(true);

      const apiError = expectApiError(
        runCheck(UNENROLLED_MFA_USER, [MFA_ROLE], "/api/collections", true, amr),
        403,
        "MFA_REQUIRED",
      );
      expect(apiError.message).toContain("enrollment is required");
      expectRedirect(
        runCheck(UNENROLLED_MFA_USER, [MFA_ROLE], "/dashboard", false, amr),
        "/user?tab=security&mfa=required",
      );
    }
  });

  it("allows a non-MFA-role user for every AMR", () => {
    for (const { amr } of ALL_AMRS) {
      expect(isMfaRequiredForUser(PLAIN_USER, [PLAIN_ROLE])).toBe(false);
      expect(requiresSecondFactorForLogin(PLAIN_USER, [PLAIN_ROLE])).toBe(false);
      expect(validateSessionMfaRequirement(PLAIN_USER, [PLAIN_ROLE], amr)).toBe(true);
      expect(runCheck(PLAIN_USER, [PLAIN_ROLE], "/api/collections", true, amr)).toEqual({
        kind: "allowed",
      });
      expect(runCheck(PLAIN_USER, [PLAIN_ROLE], "/dashboard", false, amr)).toEqual({
        kind: "allowed",
      });
    }
  });

  it("treats enrollment as a login-time factor while keeping non-MFA roles open at the session guard", () => {
    // Enrolled user with a plain role: login challenges for the second factor,
    // but the role does not mandate MFA so the hook guard allows any AMR.
    expect(requiresSecondFactorForLogin(ENROLLED_PLAIN_USER, [PLAIN_ROLE])).toBe(true);
    expect(validateSessionMfaRequirement(ENROLLED_PLAIN_USER, [PLAIN_ROLE], ["pwd"])).toBe(true);
    expect(runCheck(ENROLLED_PLAIN_USER, [PLAIN_ROLE], "/api/collections", true, ["pwd"])).toEqual({
      kind: "allowed",
    });
  });
});

describe("MFA exempt paths", () => {
  const EXEMPT_PATHS = [
    "/user",
    "/user?tab=security",
    "/api/auth/2fa/setup",
    "/api/auth/2fa/verify",
    "/logout",
    "/api/auth/logout",
    "/api/auth/session",
    "/_app/remote/signIn",
    "/_app/remote/verify2FA",
    "/_app/remote/signUp",
    "/_app/remote/forgotPW",
    "/_app/remote/resetPW",
    "/_app/remote/requestMagicLink",
    "/_app/remote/verifyPasskeyAuth",
    "/_app/remote/getPasskeyAuthOptions",
    "/_app/remote/prefetchFirstCollection",
  ];

  for (const pathname of EXEMPT_PATHS) {
    it(`allows ${pathname} even for an unenrolled role-mandated user without AMR`, () => {
      for (const user of [ENROLLED_MFA_USER, UNENROLLED_MFA_USER]) {
        for (const isApi of [true, false]) {
          expect(runCheck(user, [MFA_ROLE], pathname, isApi, [])).toEqual({ kind: "allowed" });
          expect(runCheck(user, [MFA_ROLE], pathname, isApi, ["pwd"])).toEqual({
            kind: "allowed",
          });
        }
      }
    });
  }
});

describe("page / remote / API matrix and trusted-device step-up", () => {
  for (const pathname of ["/_app/remote/updateSettings", "/_app/remote/signInExtra"]) {
    it(`blocks the non-bootstrap remote path ${pathname} without interactive AMR`, () => {
      expectApiError(
        runCheck(ENROLLED_MFA_USER, [MFA_ROLE], pathname, true, ["pwd"]),
        403,
        "MFA_REQUIRED",
      );
      expectRedirect(
        runCheck(ENROLLED_MFA_USER, [MFA_ROLE], pathname, false, ["pwd"]),
        "/user?tab=security&mfa=required",
      );
      expect(runCheck(ENROLLED_MFA_USER, [MFA_ROLE], pathname, true, ["mfa"])).toEqual({
        kind: "allowed",
      });
    });
  }

  for (const pathname of [
    "/api/system/settings",
    "/api/user/roles",
    "/api/collections/delete/posts",
    "/api/audit/export",
  ]) {
    it(`returns STEP_UP_MFA_REQUIRED for trusted_device-only AMR on ${pathname}`, () => {
      for (const amr of [["trusted_device"], ["pwd", "trusted_device"]]) {
        expectApiError(
          runCheck(ENROLLED_MFA_USER, [MFA_ROLE], pathname, true, amr),
          403,
          "STEP_UP_MFA_REQUIRED",
        );
        const redirectOutcome = runCheck(ENROLLED_MFA_USER, [MFA_ROLE], pathname, false, amr);
        expectRedirect(redirectOutcome, "/user?tab=security&stepup=required");

        // A true interactive proof still satisfies the step-up requirement.
        expect(runCheck(ENROLLED_MFA_USER, [MFA_ROLE], pathname, true, [...amr, "mfa"])).toEqual({
          kind: "allowed",
        });
      }
    });
  }

  it("uses plain MFA_REQUIRED (not step-up) for trusted_device on a non-privileged path", () => {
    expectApiError(
      runCheck(ENROLLED_MFA_USER, [MFA_ROLE], "/api/collections", true, ["trusted_device"]),
      403,
      "MFA_REQUIRED",
    );
  });

  it("trusted_device never satisfies role MFA across the full AMR matrix", () => {
    for (const pathname of ["/api/collections", "/dashboard"]) {
      for (const isApi of [true, false]) {
        const outcome = runCheck(ENROLLED_MFA_USER, [MFA_ROLE], pathname, isApi, [
          "pwd",
          "trusted_device",
        ]);
        expect(outcome.kind).not.toBe("allowed");
        expect(
          validateSessionMfaRequirement(ENROLLED_MFA_USER, [MFA_ROLE], ["trusted_device"]),
        ).toBe(false);
      }
    }
  });
});

describe("resolveLoginMfaPolicy with explicit roles (no DB lookup)", () => {
  it("flags role-mandated users for the login challenge whether enrolled or not", async () => {
    for (const user of [ENROLLED_MFA_USER, UNENROLLED_MFA_USER]) {
      await expect(resolveLoginMfaPolicy(user, { roles: [MFA_ROLE] })).resolves.toEqual({
        roleMfaRequired: true,
        requires2FA: true,
        mfaRequired: true,
        roles: [MFA_ROLE],
      });
    }
  });

  it("distinguishes enrollment from role mandates for plain users and missing users", async () => {
    await expect(resolveLoginMfaPolicy(PLAIN_USER, { roles: [PLAIN_ROLE] })).resolves.toEqual({
      roleMfaRequired: false,
      requires2FA: false,
      mfaRequired: false,
      roles: [PLAIN_ROLE],
    });
    await expect(
      resolveLoginMfaPolicy(ENROLLED_PLAIN_USER, { roles: [PLAIN_ROLE] }),
    ).resolves.toEqual({
      roleMfaRequired: false,
      requires2FA: true,
      mfaRequired: false,
      roles: [PLAIN_ROLE],
    });
    await expect(resolveLoginMfaPolicy(null, { roles: [MFA_ROLE] })).resolves.toEqual({
      roleMfaRequired: false,
      requires2FA: false,
      mfaRequired: false,
      roles: [],
    });
  });
});

describe("session-creation approval contract", () => {
  const FACADE_PATH = "src/databases/auth/auth-service.ts";

  it("keeps every approved .createSession caller passing with an explicit amr property", () => {
    for (const [path, reason] of Object.entries(APPROVED_SESSION_CALLERS)) {
      expect(reason.trim().length).toBeGreaterThan(0);

      const withAmr = findSessionCreationOffenses([
        {
          path,
          source: 'await auth.createSession({ user_id: "u1", amr: ["pwd"] });',
        },
      ]);
      expect(withAmr, `${path} should pass with amr`).toEqual([]);

      const withoutAmr = findSessionCreationOffenses([
        { path, source: 'await auth.createSession({ user_id: "u1" });' },
      ]);
      if (path === FACADE_PATH) {
        expect(withoutAmr, `${path} is the exempt facade`).toEqual([]);
      } else {
        expect(withoutAmr, `${path} must declare amr`).toHaveLength(1);
        expect(withoutAmr[0].reason).toContain("amr");
      }
    }
  });

  it("still lists every login-method session owner as approved", () => {
    const approved = Object.keys(APPROVED_SESSION_CALLERS);
    expect(approved).toEqual(
      expect.arrayContaining([
        "src/routes/login/auth.remote.ts",
        "src/routes/login/oauth/+page.server.ts",
        "src/databases/auth/magic-link.ts",
        "src/databases/auth/saml-auth.ts",
        "src/routes/api/[...path]/handlers/auth-oidc.ts",
        "src/routes/api/[...path]/handlers/auth-2fa.ts",
        FACADE_PATH,
      ]),
    );
  });
});
