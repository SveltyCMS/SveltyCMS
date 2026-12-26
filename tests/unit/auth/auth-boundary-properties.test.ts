/**
 * @file tests/unit/auth/auth-boundary-properties.test.ts
 * @description Property-based tests for the authentication boundary using fast-check
 * against real exported modules (no mocks of the functions under test).
 *
 * ### Features:
 * - `can()`: empty/unknown principals deny; admin requires the flag (role-name strings
 *   cannot escalate); tenant isolation beats admin; alias/canonical grants are equivalent;
 *   grant addition is monotonic; own/section scopes never widen; revocation epochs deny
 * - `hasPermissionWithRoles()`: exact union-of-matching-roles semantics and role-addition monotonicity
 * - MFA policy: interactive AMR requires exact `mfa`/`webauthn` proof, enrolled-but-unproven
 *   sessions are rejected, role-mandated MFA blocks non-exempt paths, exempt paths stay open
 * - HMAC tokens: domain separation, part/secret binding, tamper/expiry rejection
 * - CSPRNG tokens + SHA-256 credential hashing: charset/length, expiry bounds, sync === async,
 *   and the stored digest is never the raw token
 * - Real in-memory SQLite adapter: type isolation, wrong-user denial, single-use replay denial,
 *   and hashed-at-rest storage
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as fc from "fast-check";
import {
  SESSION_TTL_DEFAULT_HOURS,
  generateRandomToken,
  generateTokenWithExpiry,
  isAdmin,
  sessionTtlMs,
} from "@src/databases/auth/constants";
import { can, type CanActor } from "@src/databases/auth/endpoint-authorization";
import {
  hasPermissionWithRoles,
  invalidatePermissionCache,
  isMfaRequiredForUser,
  validateSessionMfaRequirement,
} from "@src/databases/auth/permissions";
import {
  hasInteractiveMfaAmr,
  requiresSecondFactorForLogin,
  roleMfaRejectsSessionAmr,
} from "@src/databases/auth/two-factor-auth";
import { PERMISSION_CATALOG, resolvePermissionId } from "@src/databases/auth/permission-catalog";
import { resetRevocationEpochs, revokeUserSessions } from "@src/databases/auth/revocation-epoch";
import { checkMfaRequirement } from "@src/hooks/handle-authorization";
import { AppError } from "@utils/error-handling";
import {
  hashCredentialSha256Hex,
  hashCredentialSha256HexSync,
} from "@utils/security/credential-hash";
import { signHmacToken, verifyHmacToken } from "@utils/server/hmac-token.server";
import { SQLiteAdapter } from "@src/databases/sqlite/sqlite-adapter";
import { dateToISODateString, nowISODateString } from "@utils/date";
import { generateUUID } from "@utils/native-utils";
import type { Role, User } from "@src/databases/auth/types";
import type { DatabaseId, DatabaseResult, ISODateString } from "@src/databases/db-interface";

// ---------------------------------------------------------------------------
// Shared generators and fixtures
// ---------------------------------------------------------------------------

const CANONICAL_PERMISSIONS: readonly string[] = PERMISSION_CATALOG.map((entry) => entry.id);
const ALIAS_PAIRS: ReadonlyArray<{ canonical: string; alias: string }> = PERMISSION_CATALOG.flatMap(
  (entry) => (entry.aliases ?? []).map((alias) => ({ canonical: entry.id, alias })),
);

const permissionArb = fc.constantFrom(...CANONICAL_PERMISSIONS);
const aliasPairArb = fc.constantFrom(...ALIAS_PAIRS);

const ADMIN_FLAG_VALUES: readonly unknown[] = [
  true,
  1,
  "1",
  false,
  0,
  "0",
  "true",
  "yes",
  "",
  null,
  undefined,
  2,
  -1,
  Number.NaN,
];

const ROLE_NAME_STRINGS = [
  "admin",
  "super-admin",
  "administrator",
  "root",
  "editor",
  "custom-role",
] as const;

let idSequence = 0;
function nextId(prefix: string): DatabaseId {
  idSequence += 1;
  return `${prefix}-${idSequence}` as DatabaseId;
}

function makeUser(overrides: Partial<User> = {}): User {
  const now = nowISODateString();
  return {
    _id: overrides._id ?? nextId("user"),
    createdAt: now,
    updatedAt: now,
    email: "user@example.test",
    role: "editor",
    permissions: [],
    ...overrides,
  } as unknown as User;
}

interface RoleOptions {
  isAdmin?: boolean;
  mfaRequired?: boolean;
  name?: string;
}

function makeRole(id: string, permissions: string[], options: RoleOptions = {}): Role {
  return {
    _id: id as DatabaseId,
    name: options.name ?? `Custom ${id}`,
    permissions,
    ...(options.isAdmin !== undefined ? { isAdmin: options.isAdmin } : {}),
    ...(options.mfaRequired !== undefined ? { mfaRequired: options.mfaRequired } : {}),
  };
}

afterAll(() => {
  invalidatePermissionCache();
  resetRevocationEpochs();
});

// ---------------------------------------------------------------------------
// can() — authorization decision boundaries
// ---------------------------------------------------------------------------

describe("can() authorization boundary", () => {
  it("denies empty principals and never treats role-name strings or loose flags as admin", () => {
    fc.assert(
      fc.property(
        permissionArb,
        fc.constantFrom(...ADMIN_FLAG_VALUES),
        fc.constantFrom(...ROLE_NAME_STRINGS),
        (permission, flag, roleName) => {
          expect(isAdmin(null)).toBe(false);
          expect(isAdmin(undefined)).toBe(false);
          expect(isAdmin({ isAdmin: flag })).toBe(flag === true || flag === 1 || flag === "1");

          const flaggedUser = {
            ...makeUser({ _id: nextId("flag-user"), role: "custom-role", permissions: [] }),
            isAdmin: flag,
          } as unknown as User;
          const expectedFlagAdmin = flag === true || flag === 1 || flag === "1";
          expect(can({ user: flaggedUser }, permission)).toBe(expectedFlagAdmin);
          expect(hasPermissionWithRoles(flaggedUser, permission, [])).toBe(expectedFlagAdmin);

          const roleOnlyUser = makeUser({
            _id: nextId("role-only"),
            role: roleName,
            permissions: [],
            isAdmin: false,
          });
          expect(isAdmin(roleOnlyUser)).toBe(false);
          expect(can({ user: roleOnlyUser, roles: [] }, permission)).toBe(false);
          expect(hasPermissionWithRoles(roleOnlyUser, permission, [])).toBe(false);

          expect(can(null, permission)).toBe(false);
          expect(can(undefined, permission)).toBe(false);
          expect(can({}, permission)).toBe(false);
          expect(can({ grants: [] }, permission)).toBe(false);
          expect(can({ user: makeUser({ permissions: [] }), roles: [] }, permission)).toBe(false);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("grants admins only via the flag and enforces tenant isolation ahead of admin", () => {
    fc.assert(
      fc.property(
        permissionArb,
        fc.boolean(),
        fc.string({ minLength: 1, maxLength: 12 }),
        (permission, useActorFlag, tenant) => {
          const otherTenant = `${tenant}-other`;
          const adminActor: CanActor = useActorFlag
            ? {
                isAdmin: true,
                user: makeUser({ tenantId: tenant as DatabaseId }),
                tenantId: tenant,
              }
            : {
                user: makeUser({ isAdmin: true, tenantId: tenant as DatabaseId }),
                tenantId: tenant,
              };

          expect(can(adminActor, permission)).toBe(true);
          expect(can(adminActor, permission, { tenantId: tenant })).toBe(true);
          expect(can(adminActor, permission, { tenantId: otherTenant })).toBe(false);
          expect(can(adminActor, "")).toBe(false);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("treats alias and canonical grants equivalently and never answers an unrelated permission", () => {
    fc.assert(
      fc.property(
        aliasPairArb,
        permissionArb,
        fc.array(permissionArb, { maxLength: 3 }),
        permissionArb,
        (pair, otherPermission, baseGrants, extraGrant) => {
          expect(resolvePermissionId(pair.alias)).toBe(pair.canonical);
          expect(resolvePermissionId(pair.canonical)).toBe(pair.canonical);
          expect(resolvePermissionId(resolvePermissionId(pair.alias))).toBe(pair.canonical);

          expect(can({ grants: [pair.canonical] }, pair.alias)).toBe(true);
          expect(can({ grants: [pair.alias] }, pair.canonical)).toBe(true);

          const sameCanonical =
            resolvePermissionId(otherPermission) === resolvePermissionId(pair.canonical);
          expect(can({ grants: [pair.canonical] }, otherPermission)).toBe(sameCanonical);
          expect(can({ grants: [pair.alias] }, otherPermission)).toBe(sameCanonical);

          const aliasActor = makeUser({
            _id: nextId("alias-user"),
            permissions: [pair.alias],
          });
          expect(hasPermissionWithRoles(aliasActor, pair.canonical, [])).toBe(true);

          // Adding grants can only widen the decision (monotonic).
          const baseActor = { grants: baseGrants };
          const base = can(baseActor, pair.canonical);
          const extended = can({ grants: [...baseGrants, extraGrant] }, pair.canonical);
          if (base) expect(extended).toBe(true);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("keeps own and section grants inside their declared scope", () => {
    fc.assert(
      fc.property(
        permissionArb,
        fc.constantFrom("blog", "news", "docs", "*"),
        fc.uuid(),
        fc.uuid(),
        (permission, section, actorId, otherId) => {
          const actor = makeUser({ _id: actorId as DatabaseId, permissions: [] });
          const grant = (suffix: string): CanActor => ({
            user: actor,
            grants: [`${permission}${suffix}`],
          });

          // An unscoped grant answers every scope, including rows owned by another user.
          const unscoped = grant("");
          expect(can(unscoped, permission)).toBe(true);
          expect(can(unscoped, permission, { scope: "own", ownerId: otherId })).toBe(true);
          expect(can(unscoped, permission, { scope: `section:${section}` })).toBe(true);

          // An own grant never answers the tenant-wide or section question.
          const own = grant("!own");
          expect(can(own, permission)).toBe(false);
          expect(can(own, permission, { scope: "any" })).toBe(false);
          expect(can(own, permission, { scope: "own", ownerId: actorId })).toBe(true);
          expect(can(own, permission, { scope: "own", ownerId: otherId })).toBe(false);
          expect(can(own, permission, { scope: "own", ownerId: null })).toBe(false);
          expect(can(own, permission, { scope: "own" })).toBe(false);
          expect(can(own, permission, { scope: `section:${section}` })).toBe(false);

          // A section grant is never an ownership proof and only matches its section (or *).
          const sectionGrant = grant(`!section:${section}`);
          expect(can(sectionGrant, permission, { scope: "own", ownerId: actorId })).toBe(false);
          expect(can(sectionGrant, permission, { scope: "any" })).toBe(false);
          expect(can(sectionGrant, permission, { scope: `section:${section}` })).toBe(true);
          expect(
            can(sectionGrant, permission, { scope: `section:${section}`, sectionId: section }),
          ).toBe(true);

          const otherSection = section === "*" ? "other" : `${section}-other`;
          expect(can(sectionGrant, permission, { scope: `section:${otherSection}` })).toBe(
            section === "*",
          );
        },
      ),
      { numRuns: 100 },
    );
  });

  it("denies sessions issued at or before a user's revocation epoch without affecting others", () => {
    fc.assert(
      fc.property(permissionArb, (permission) => {
        const revokedUserId = nextId("revoked");
        const otherUserId = nextId("other");
        const revokedAt = revokeUserSessions(String(revokedUserId));

        const actorFor = (userId: DatabaseId, issuedAt: number): CanActor => ({
          user: makeUser({ _id: userId, permissions: [permission] }),
          grants: [permission],
          sessionIssuedAt: issuedAt,
        });

        expect(can(actorFor(revokedUserId, revokedAt), permission)).toBe(false);
        expect(can(actorFor(revokedUserId, revokedAt - 1), permission)).toBe(false);
        expect(can(actorFor(revokedUserId, revokedAt + 1), permission)).toBe(true);
        expect(can(actorFor(otherUserId, revokedAt), permission)).toBe(true);
      }),
      { numRuns: 100 },
    );
  });
});

// ---------------------------------------------------------------------------
// hasPermissionWithRoles() — RBAC union semantics
// ---------------------------------------------------------------------------

const roleSpecArb = fc.record({
  id: fc.constantFrom("r-alpha", "r-beta", "r-gamma", "r-delta"),
  permissions: fc.uniqueArray(permissionArb, { maxLength: 3 }),
  isAdmin: fc.boolean(),
});

describe("hasPermissionWithRoles() RBAC union", () => {
  it("grants iff the admin flag, a direct user grant, or a matching role carries it, and adding a granting role is monotonic", () => {
    fc.assert(
      fc.property(
        permissionArb,
        fc.array(roleSpecArb, { maxLength: 4 }),
        fc.constantFrom("r-alpha", "r-beta", "r-gamma", "r-delta", "r-missing"),
        fc.uniqueArray(permissionArb, { maxLength: 2 }),
        fc.boolean(),
        (permission, specs, userRole, userPermissions, userIsAdmin) => {
          const roles = specs.map((spec) =>
            makeRole(spec.id, spec.permissions, { isAdmin: spec.isAdmin }),
          );
          const user = makeUser({
            _id: nextId("rbac-union"),
            role: userRole,
            permissions: userPermissions,
            isAdmin: userIsAdmin,
          });

          const matchingRoles = specs.filter((spec) => spec.id === userRole);
          const expected =
            userIsAdmin ||
            userPermissions.includes(permission) ||
            matchingRoles.some((spec) => spec.isAdmin || spec.permissions.includes(permission));
          expect(hasPermissionWithRoles(user, permission, roles)).toBe(expected);

          // Unassigned admin roles and unassigned grants never leak into the decision.
          const extraRole = makeRole("r-extra-match", [permission], { isAdmin: false });
          if (expected) {
            const extended = hasPermissionWithRoles(user, permission, [...roles, extraRole]);
            expect(extended).toBe(true);
          }

          const freshUser = makeUser({
            _id: nextId("rbac-mono"),
            role: "r-extra-match",
            permissions: [],
            isAdmin: false,
          });
          const nonMatching = makeRole("r-nonmatching", [permission], { isAdmin: true });
          expect(hasPermissionWithRoles(freshUser, permission, [nonMatching])).toBe(false);
          expect(hasPermissionWithRoles(freshUser, permission, [nonMatching, extraRole])).toBe(
            true,
          );
        },
      ),
      { numRuns: 100 },
    );
  });
});

// ---------------------------------------------------------------------------
// MFA / AMR policy
// ---------------------------------------------------------------------------

describe("MFA and AMR policy boundary", () => {
  it("follows the assigned role across id and default-name matching for login MFA decisions", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("r-alpha", "r-beta"),
        fc.boolean(),
        fc.boolean(),
        (roleId, viaDefaultName, mfaRequired) => {
          const user = makeUser({
            _id: nextId("mfa-role"),
            role: viaDefaultName ? "editor" : roleId,
            is2FAEnabled: false,
            permissions: [],
          });
          const target = viaDefaultName
            ? makeRole("role-default-name", [], { name: "Editor", mfaRequired })
            : makeRole(roleId, [], { mfaRequired });
          const distractor = makeRole("r-unrelated", [], {
            name: "Unrelated",
            mfaRequired: !mfaRequired,
          });
          const roles = [target, distractor];

          expect(isMfaRequiredForUser(user, roles)).toBe(mfaRequired);
          expect(isMfaRequiredForUser(user, [])).toBe(false);
          expect(isMfaRequiredForUser(null, roles)).toBe(false);
          expect(requiresSecondFactorForLogin(user, roles)).toBe(mfaRequired);
          expect(requiresSecondFactorForLogin({ ...user, is2FAEnabled: true }, roles)).toBe(true);
          expect(requiresSecondFactorForLogin(null, roles)).toBe(false);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("requires exact mfa/webauthn AMR markers and rejects every non-interactive proof", () => {
    const amrMarkers: readonly string[] = [
      "pwd",
      "otp",
      "trusted_device",
      "oauth",
      "saml",
      "magic_link",
      "MFA",
      "WebAuthn",
      "webauthn ",
      "mfa-x",
      "",
    ];
    const nonInteractiveMarkers: readonly string[] = [
      "pwd",
      "otp",
      "trusted_device",
      "oauth",
      "saml",
      "magic_link",
      "MFA",
      "WebAuthn",
      "webauthn ",
      "mfa-x",
    ];
    const amrArb = fc.array(fc.constantFrom(...amrMarkers), { maxLength: 5 });

    fc.assert(
      fc.property(
        amrArb,
        fc.constantFrom(...nonInteractiveMarkers),
        fc.boolean(),
        (amr, nonInteractive, enrolled) => {
          const interactive = amr.includes("mfa") || amr.includes("webauthn");
          expect(hasInteractiveMfaAmr(amr)).toBe(interactive);
          expect(hasInteractiveMfaAmr([...amr, nonInteractive])).toBe(interactive);
          expect(hasInteractiveMfaAmr([...amr, "mfa"])).toBe(true);
          expect(hasInteractiveMfaAmr([...amr, "webauthn"])).toBe(true);
          expect(hasInteractiveMfaAmr(null)).toBe(false);
          expect(hasInteractiveMfaAmr(undefined)).toBe(false);

          const user = makeUser({
            _id: nextId("amr"),
            role: "role-mfa",
            is2FAEnabled: enrolled,
            permissions: [],
          });
          const mfaRole = makeRole("role-mfa", [], { mfaRequired: true });
          const plainRole = makeRole("role-plain", [], { mfaRequired: false });

          expect(roleMfaRejectsSessionAmr(user, [mfaRole], amr)).toBe(!interactive);
          expect(validateSessionMfaRequirement(user, [mfaRole], amr)).toBe(interactive);
          expect(roleMfaRejectsSessionAmr(user, [plainRole], amr)).toBe(false);
          expect(validateSessionMfaRequirement(user, [plainRole], amr)).toBe(true);
          expect(roleMfaRejectsSessionAmr(null, [mfaRole], amr)).toBe(false);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("blocks role-mandated non-exempt access without an interactive proof and exempts setup paths", () => {
    const mfaPaths = [
      { pathname: "/api/collections", exempt: false },
      { pathname: "/api/media/upload", exempt: false },
      { pathname: "/dashboard", exempt: false },
      { pathname: "/collections/pages", exempt: false },
      { pathname: "/api/audit/export", exempt: false },
      { pathname: "/user", exempt: true },
      { pathname: "/user?tab=security", exempt: true },
      { pathname: "/api/auth/2fa/setup", exempt: true },
      { pathname: "/api/auth/2fa/verify", exempt: true },
      { pathname: "/logout", exempt: true },
      { pathname: "/api/auth/logout", exempt: true },
      { pathname: "/api/auth/session", exempt: true },
      { pathname: "/_app/remote/signIn", exempt: true },
    ] as const;
    const amrMarkers: readonly string[] = [
      "pwd",
      "otp",
      "trusted_device",
      "oauth",
      "saml",
      "magic_link",
      "mfa",
    ];
    const amrArb = fc.array(fc.constantFrom(...amrMarkers), { maxLength: 4 });

    fc.assert(
      fc.property(
        fc.constantFrom(...mfaPaths),
        amrArb,
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        ({ pathname, exempt }, amr, enrolled, mfaRequired, isApi) => {
          const user = makeUser({
            _id: nextId("hook-mfa"),
            role: "role-check",
            is2FAEnabled: enrolled,
            permissions: [],
          });
          const role = makeRole("role-check", [], { mfaRequired });
          const interactive = amr.includes("mfa") || amr.includes("webauthn");
          const shouldBlock = !exempt && mfaRequired && !(enrolled && interactive);

          if (!shouldBlock) {
            expect(() => checkMfaRequirement(user, [role], pathname, isApi, amr)).not.toThrow();
            return;
          }

          let caught: unknown;
          try {
            checkMfaRequirement(user, [role], pathname, isApi, amr);
          } catch (thrown) {
            caught = thrown;
          }
          expect(caught).toBeDefined();
          if (isApi) {
            expect(caught).toBeInstanceOf(AppError);
            const appError = caught as AppError;
            expect(appError.status).toBe(403);
            expect(["MFA_REQUIRED", "STEP_UP_MFA_REQUIRED"]).toContain(appError.code);
          } else {
            const redirectError = caught as { status?: number; location?: string };
            expect(redirectError.status).toBe(302);
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});

// ---------------------------------------------------------------------------
// Token cryptography — signed HMAC tokens and hashed CSPRNG tokens
// ---------------------------------------------------------------------------

describe("token primitives", () => {
  const hmacDomains = ["pending2fa", "reauth", "magic-link", "password-reset", ""] as const;
  const domainPairs: ReadonlyArray<readonly [string, string]> = hmacDomains.flatMap((issued) =>
    hmacDomains.filter((other) => other !== issued).map((other) => [issued, other] as const),
  );
  const domainPairArb = fc.constantFrom(...domainPairs);
  const HMAC_SECRET = "auth-boundary-property-secret";
  const HMAC_TTL_MS = 60_000;

  it("separates HMAC token domains, binds every part and secret, and rejects tamper or expiry", () => {
    const malformedTokens = [
      "",
      "noseparator",
      "abc:sig",
      "123:abc:def",
      "NaN:sig",
      "Infinity:sig",
      "0:sig",
      "-1:sig",
    ];
    for (const candidate of malformedTokens) {
      expect(verifyHmacToken(candidate, "pending2fa", ["user"], HMAC_TTL_MS, HMAC_SECRET)).toBe(
        false,
      );
    }
    expect(verifyHmacToken(null, "pending2fa", ["user"], HMAC_TTL_MS, HMAC_SECRET)).toBe(false);
    expect(verifyHmacToken(undefined, "pending2fa", ["user"], HMAC_TTL_MS, HMAC_SECRET)).toBe(
      false,
    );

    fc.assert(
      fc.property(
        domainPairArb,
        fc.uuid(),
        fc.uuid(),
        fc.constantFrom(1, 2),
        fc.string({ maxLength: 64 }),
        ([issuedDomain, otherDomain], userId, sessionId, partCount, garbage) => {
          const parts = partCount === 1 ? [userId] : [userId, sessionId];
          const exp = Date.now() + HMAC_TTL_MS;
          const token = signHmacToken(issuedDomain, parts, exp, HMAC_SECRET);
          expect(verifyHmacToken(token, issuedDomain, parts, HMAC_TTL_MS, HMAC_SECRET)).toBe(true);

          // Token type/domain confusion is rejected.
          expect(verifyHmacToken(token, otherDomain, parts, HMAC_TTL_MS, HMAC_SECRET)).toBe(false);
          expect(
            verifyHmacToken(token, issuedDomain, [...parts, "extra"], HMAC_TTL_MS, HMAC_SECRET),
          ).toBe(false);
          const changedParts = parts.map((part, index) => (index === 0 ? `${part}-other` : part));
          expect(verifyHmacToken(token, issuedDomain, changedParts, HMAC_TTL_MS, HMAC_SECRET)).toBe(
            false,
          );
          expect(
            verifyHmacToken(token, issuedDomain, parts, HMAC_TTL_MS, `${HMAC_SECRET}-other`),
          ).toBe(false);
          expect(verifyHmacToken(token, issuedDomain, parts, HMAC_TTL_MS, "")).toBe(false);

          const separator = token.indexOf(":");
          const expirySegment = token.slice(0, separator);
          const signature = token.slice(separator + 1);
          const lastChar = signature.charAt(signature.length - 1);
          const tamperedSignature = `${expirySegment}:${signature.slice(0, -1)}${
            lastChar === "A" ? "B" : "A"
          }`;
          expect(
            verifyHmacToken(tamperedSignature, issuedDomain, parts, HMAC_TTL_MS, HMAC_SECRET),
          ).toBe(false);
          const tamperedExpiry = `${Number(expirySegment) + 1}:${signature}`;
          expect(
            verifyHmacToken(tamperedExpiry, issuedDomain, parts, HMAC_TTL_MS, HMAC_SECRET),
          ).toBe(false);

          const expired = signHmacToken(issuedDomain, parts, Date.now() - 1_000, HMAC_SECRET);
          expect(verifyHmacToken(expired, issuedDomain, parts, HMAC_TTL_MS, HMAC_SECRET)).toBe(
            false,
          );
          const farFuture = signHmacToken(
            issuedDomain,
            parts,
            Date.now() + HMAC_TTL_MS + 60_000,
            HMAC_SECRET,
          );
          expect(verifyHmacToken(farFuture, issuedDomain, parts, HMAC_TTL_MS, HMAC_SECRET)).toBe(
            false,
          );

          expect(() =>
            verifyHmacToken(garbage, issuedDomain, parts, HMAC_TTL_MS, HMAC_SECRET),
          ).not.toThrow();
        },
      ),
      { numRuns: 100 },
    );
  });

  it("generates CSPRNG tokens with the requested format/entropy and hashes credentials deterministically away from raw", async () => {
    const rawTokenArb = fc.stringMatching(/^[A-Za-z0-9]{1,96}$/);
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 64 }),
        fc.integer({ min: 1, max: 720 }),
        rawTokenArb,
        async (length, minutes, rawToken) => {
          const first = generateRandomToken(length);
          const second = generateRandomToken(length);
          expect(first).toHaveLength(length);
          expect(first).toMatch(/^[A-Za-z0-9]+$/);
          expect(second).toHaveLength(length);
          expect(second).toMatch(/^[A-Za-z0-9]+$/);
          if (length >= 16) expect(first).not.toBe(second);

          const before = Date.now();
          const { token, expires } = generateTokenWithExpiry(minutes);
          const after = Date.now();
          expect(token).toHaveLength(32);
          expect(token).toMatch(/^[A-Za-z0-9]{32}$/);
          expect(expires.getTime()).toBeGreaterThanOrEqual(before + minutes * 60_000);
          expect(expires.getTime()).toBeLessThanOrEqual(after + minutes * 60_000);

          expect(sessionTtlMs(minutes)).toBe(minutes * 60 * 60 * 1000);
          expect(sessionTtlMs(undefined)).toBe(SESSION_TTL_DEFAULT_HOURS * 60 * 60 * 1000);

          const tokenHash = await hashCredentialSha256Hex(token);
          expect(hashCredentialSha256HexSync(token)).toBe(tokenHash);
          expect(tokenHash).toMatch(/^[0-9a-f]{64}$/);
          expect(tokenHash).not.toBe(token);
          expect(await hashCredentialSha256Hex(token)).toBe(tokenHash);

          const rawHash = await hashCredentialSha256Hex(rawToken);
          expect(hashCredentialSha256HexSync(rawToken)).toBe(rawHash);
          expect(rawHash).toMatch(/^[0-9a-f]{64}$/);
          expect(rawHash).not.toBe(rawToken);
        },
      ),
      { numRuns: 100 },
    );
  });
});

// ---------------------------------------------------------------------------
// Real SQLite adapter — token type isolation, replay and at-rest hashing
// ---------------------------------------------------------------------------

type ConsumeEnvelope = { status: boolean; message: string; code?: string };
interface TestUser {
  userId: DatabaseId;
  email: string;
}

const TOKEN_TTL_MS = 10 * 60_000;

function normalizeConsume(result: DatabaseResult<ConsumeEnvelope>): ConsumeEnvelope {
  if (!result.success) {
    return { status: false, message: result.message, code: result.error.code };
  }
  const data = result.data as Partial<ConsumeEnvelope> | undefined;
  if (data && typeof data.status === "boolean") {
    return { status: data.status, message: data.message ?? "", code: data.code };
  }
  return { status: false, message: "Unexpected adapter envelope" };
}

describe("auth tokens on a real in-memory SQLite adapter", () => {
  let adapter: SQLiteAdapter;
  let owner: TestUser;
  let intruder: TestUser;

  async function createUser(label: string): Promise<TestUser> {
    const marker = generateUUID().slice(0, 12);
    const email = `auth-prop-${label}-${marker}@example.test`;
    const result = await adapter.auth.createUser({
      _id: generateUUID() as DatabaseId,
      email,
      username: `auth_prop_${label}_${marker.slice(0, 8)}`,
      role: "user",
      tenantId: null,
    });
    if (!result.success) throw new Error(`createUser failed: ${result.message}`);
    return { userId: result.data._id, email: result.data.email ?? email };
  }

  beforeAll(async () => {
    adapter = new SQLiteAdapter();
    const connection = await adapter.connect(":memory:");
    expect(connection.success).toBe(true);
    await (adapter as unknown as { provision: () => Promise<void> }).provision();
    owner = await createUser("owner");
    intruder = await createUser("intruder");
  });

  afterAll(async () => {
    if (adapter?.isConnected()) await adapter.disconnect();
  });

  it("isolates token types, rejects wrong users, prevents replay, and stores only the token hash", async () => {
    const tokenTypeArb = fc.stringMatching(/^[a-z][a-z0-9_-]{1,24}$/);
    await fc.assert(
      fc.asyncProperty(tokenTypeArb, async (tokenType) => {
        const created = await adapter.auth.createToken({
          user_id: owner.userId,
          email: owner.email,
          expires: dateToISODateString(new Date(Date.now() + TOKEN_TTL_MS)) as ISODateString,
          type: tokenType,
          tenantId: null,
        });
        expect(created.success).toBe(true);
        if (!created.success) return;
        const rawToken = created.data;
        expect(rawToken.length).toBeGreaterThanOrEqual(32);

        const stored = await adapter.auth.getTokenByValue(rawToken);
        expect(stored.success).toBe(true);
        if (!stored.success || !stored.data) throw new Error("expected stored token row");
        expect(stored.data.type).toBe(tokenType);
        expect(String(stored.data.user_id)).toBe(String(owner.userId));
        expect(stored.data.token).not.toBe(rawToken);
        expect(stored.data.token).toMatch(/^[0-9a-f]{64}$/);
        expect(stored.data.token).toBe(await hashCredentialSha256Hex(rawToken));

        // A wrong token type must not claim or spend the token.
        const wrongTypeClaim = normalizeConsume(
          await adapter.auth.consumeToken(rawToken, owner.userId, `${tokenType}_other`),
        );
        expect(wrongTypeClaim.status).toBe(false);
        expect(wrongTypeClaim.code).toBe("TOKEN_CLAIM_FAILED");

        // A wrong user must not claim or spend the token.
        const wrongUserClaim = normalizeConsume(
          await adapter.auth.consumeToken(rawToken, intruder.userId, tokenType),
        );
        expect(wrongUserClaim.status).toBe(false);
        expect(wrongUserClaim.code).toBe("TOKEN_CLAIM_FAILED");

        // The token remains redeemable exactly once by its owner and type.
        const stillStored = await adapter.auth.getTokenByValue(rawToken);
        expect(stillStored.success && stillStored.data !== null).toBe(true);
        const validBefore = await adapter.auth.validateToken(rawToken, owner.userId, tokenType);
        expect(validBefore.success && validBefore.data.success).toBe(true);

        const claimed = normalizeConsume(
          await adapter.auth.consumeToken(rawToken, owner.userId, tokenType),
        );
        expect(claimed.status).toBe(true);

        const replay = normalizeConsume(
          await adapter.auth.consumeToken(rawToken, owner.userId, tokenType),
        );
        expect(replay.status).toBe(false);
        expect(["TOKEN_ALREADY_CONSUMED", "TOKEN_CLAIM_FAILED"]).toContain(replay.code);

        const validAfter = await adapter.auth.validateToken(rawToken, owner.userId, tokenType);
        expect(validAfter.success && validAfter.data.success).toBe(false);
        const lookupAfter = await adapter.auth.getTokenByValue(rawToken);
        expect(lookupAfter.success).toBe(true);
        if (lookupAfter.success) expect(lookupAfter.data).toBeNull();
      }),
      { numRuns: 100 },
    );
  });
});
