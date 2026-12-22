/**
 * @file tests/unit/auth/permissions-and-constants-deep.test.ts
 * @description Deep behavioral unit tests for RBAC permissions evaluation (`permissions.ts`)
 * and client/server auth constants & token/cookie primitives (`constants.ts`).
 *
 * Features:
 * - Permission registry lookups (`getPermissionById`, `isAcceptablePermissionId`, `setRolePermissions`)
 * - Field-Level Access Control (`field:*` -> `evaluateFieldPermission`) and >64-bit dynamic fallback (`evaluateUnmappedPermission`)
 * - Action-based permission checks (`hasPermissionByAction`), `getRolePermissionsWithRoles`, `validateUserPermission`, `checkPermissions`
 * - Role MFA requirements (`isMfaRequiredForUser`, `validateSessionMfaRequirement`) and Collection Builder gate
 * - CSPRNG `generateRandomToken` (uniform charset, multi-batch lengths, fail-closed missing crypto)
 * - `generateTokenWithExpiry`, `sessionTtlMs`, `isAdmin`, `isSecureCookieContext`, and cookie header helpers
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  COLLECTION_BUILDER_PERMISSION_ID,
  checkPermissions,
  getCallerRoles,
  getPermissionById,
  getRolePermissionsWithRoles,
  hasAnyRolePermission,
  hasCollectionBuilderPermission,
  hasPermissionByAction,
  hasPermissionWithRoles,
  invalidatePermissionCache,
  isAcceptablePermissionId,
  isAdminRoleWithRoles,
  isMfaRequiredForUser,
  registerPermission,
  resolveCallerRoles,
  setRolePermissions,
  validateSessionMfaRequirement,
  validateUserPermission,
} from "@src/databases/auth/permissions";
import { getRoleBitsetVersion, getRolePermMask } from "@src/databases/auth/permission-bitmask";
import {
  HOST_SESSION_COOKIE_NAME,
  SECURE_SESSION_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  SESSION_COOKIE_VARIANTS,
  SESSION_TTL_DEFAULT_HOURS,
  generateRandomToken,
  generateTokenWithExpiry,
  getSessionCookieName,
  isAdmin,
  isSecureCookieContext,
  sessionTtlMs,
} from "@src/databases/auth/constants";
import {
  clearAllSessionCookies,
  readSessionCookie,
  readSessionIdFromCookieHeader,
} from "@src/utils/security/session-cookie";
import { PermissionAction, PermissionType } from "@src/databases/auth/permission-constants";
import type { Role, User } from "@src/databases/auth/types";
import type { DatabaseId } from "@src/databases/db-interface";
import { nowISODateString } from "@utils/date";

function makeUser(overrides: Partial<User> = {}): User {
  const now = nowISODateString();
  return {
    _id: "perm-user-1" as DatabaseId,
    email: "perm@example.com",
    role: "editor",
    permissions: [],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeRole(overrides: Partial<Role> = {}): Role {
  return {
    _id: "editor" as DatabaseId,
    name: "Editor",
    permissions: ["collection:read", "media:read"],
    isAdmin: false,
    ...overrides,
  };
}

describe("permissions.ts deep coverage", () => {
  beforeEach(() => {
    invalidatePermissionCache();
  });

  afterEach(() => {
    invalidatePermissionCache();
  });

  it("looks up core/dynamic permissions via getPermissionById and validates registry + catalog-only ids via isAcceptablePermissionId", () => {
    const dashPerm = getPermissionById("system:dashboard");
    expect(dashPerm).toBeDefined();
    expect(dashPerm?._id).toBe("system:dashboard");
    expect(dashPerm?.action).toBe(PermissionAction.ACCESS);
    expect(getPermissionById("does:not:exist")).toBeUndefined();

    // Core registry permission
    expect(isAcceptablePermissionId("system:dashboard")).toBe(true);
    // Catalog-only permission (not in legacy corePermissions table)
    expect(isAcceptablePermissionId("collections:read_drafts")).toBe(true);
    // Unknown id
    expect(isAcceptablePermissionId("unknown:never:registered")).toBe(false);

    // Dynamically registered plugin permission becomes acceptable and retrievable
    registerPermission({
      _id: "plugin:deep-test:execute" as DatabaseId,
      name: "Deep Test Execute",
      action: PermissionAction.EXECUTE,
      type: PermissionType.PLUGIN,
      contextId: "deep-test",
    });
    expect(isAcceptablePermissionId("plugin:deep-test:execute")).toBe(true);
    expect(getPermissionById("plugin:deep-test:execute")?.name).toBe("Deep Test Execute");
  });

  it("updates role permissions via setRolePermissions, clears legacy __bitset, and bumps global bitset version", () => {
    const role = makeRole({ _id: "mutable-role" as DatabaseId, permissions: ["collection:read"] });
    const roleWithLegacy = role as Role & { __bitset?: Uint32Array };
    roleWithLegacy.__bitset = new Uint32Array(2);

    // Warm the WeakMap cache before mutation
    const beforeMask = getRolePermMask(role);
    const beforeVersion = getRoleBitsetVersion();

    const updated = setRolePermissions(role, ["collection:read", "collection:delete"]);
    expect(updated).toBe(role);
    expect(updated.permissions).toEqual(["collection:read", "collection:delete"]);
    expect(roleWithLegacy.__bitset).toBeUndefined();
    expect(getRoleBitsetVersion()).toBeGreaterThan(beforeVersion);

    const afterMask = getRolePermMask(role);
    expect(afterMask).not.toBe(beforeMask);
    expect(
      hasPermissionWithRoles(makeUser({ role: "mutable-role" }), "collection:delete", [role]),
    ).toBe(true);
  });

  it("evaluates Field-Level Access Control (field:*) via direct override, role _id, default role name, and admin role", () => {
    const fieldPerm = "field:articles:internalNotes:read";

    // 1. Direct user override
    const directUser = makeUser({ permissions: [fieldPerm] });
    expect(hasPermissionWithRoles(directUser, fieldPerm, [])).toBe(true);

    // 2. Role matched by exact _id
    const idRole = makeRole({
      _id: "reviewer" as DatabaseId,
      name: "Reviewer",
      permissions: [fieldPerm],
    });
    expect(
      hasPermissionWithRoles(makeUser({ _id: "u-f1" as DatabaseId, role: "reviewer" }), fieldPerm, [
        idRole,
      ]),
    ).toBe(true);

    // 3. Role matched by DEFAULT_ROLE_NAMES (user.role = "editor" -> role.name = "Editor")
    const namedRole = makeRole({
      _id: "uuid-role-editor" as DatabaseId,
      name: "Editor",
      permissions: [fieldPerm],
    });
    expect(
      hasPermissionWithRoles(makeUser({ _id: "u-f2" as DatabaseId, role: "editor" }), fieldPerm, [
        namedRole,
      ]),
    ).toBe(true);

    // 4. Matching role has isAdmin=true -> grants field permission automatically
    const adminRole = makeRole({
      _id: "custom-super" as DatabaseId,
      name: "CustomSuper",
      isAdmin: true,
      permissions: [],
    });
    expect(
      hasPermissionWithRoles(
        makeUser({ _id: "u-f3" as DatabaseId, role: "custom-super" }),
        fieldPerm,
        [adminRole],
      ),
    ).toBe(true);

    // 5. Non-matching role and matching role lacking permission -> denied
    const unrelatedRole = makeRole({
      _id: "other" as DatabaseId,
      name: "Other",
      permissions: [fieldPerm],
    });
    const emptyRole = makeRole({
      _id: "author" as DatabaseId,
      name: "Author",
      permissions: undefined as unknown as string[],
    });
    expect(
      hasPermissionWithRoles(makeUser({ _id: "u-f4" as DatabaseId, role: "author" }), fieldPerm, [
        unrelatedRole,
        emptyRole,
      ]),
    ).toBe(false);
  });

  it("handles users without _id, empty roles, tenant-scoped caching, and non-string role _id", () => {
    const role = makeRole({
      _id: { toString: () => "obj-role" } as unknown as DatabaseId,
      name: "Editor",
    });
    const rolesArr = [role];

    // User with empty _id bypasses permissionCache cleanly
    const anonUser = makeUser({ _id: "" as DatabaseId, role: "editor" });
    expect(hasPermissionWithRoles(anonUser, "collection:read", rolesArr)).toBe(true);
    // Repeated call hits _roleIdsArrayCache WeakMap
    const tenantUser = makeUser({
      _id: "u-t1" as DatabaseId,
      role: "editor",
      tenantId: "t-a" as DatabaseId,
    });
    expect(hasPermissionWithRoles(tenantUser, "collection:read", rolesArr)).toBe(true);
    expect(hasPermissionWithRoles(tenantUser, "collection:read", rolesArr)).toBe(true);

    // Empty roles array
    expect(
      hasPermissionWithRoles(makeUser({ _id: "u-empty" as DatabaseId }), "collection:read", []),
    ).toBe(false);
  });

  it("evaluates unmapped permissions (derived workflow ids outside bitmask) via fallback in both hasPermissionWithRoles and hasPermissionByAction", () => {
    // Derived workflow permissions (`workflow:<wf>:<transition>`) are never allocated a bitmask slot,
    // so `getPermissionBit()` returns 0n and exercises `evaluateUnmappedPermission` + `hasPermissionByAction` fallback.
    const overflowPermId = "workflow:wf-deep:approve" as DatabaseId;
    registerPermission({
      _id: overflowPermId,
      name: "Workflow Deep Approve",
      action: PermissionAction.EXECUTE,
      type: PermissionType.PLUGIN,
      contextId: "overflow-unmapped",
    });

    const grantedById = makeRole({
      _id: "overflow-role" as DatabaseId,
      name: "Overflow",
      permissions: [overflowPermId],
    });
    const grantedByName = makeRole({
      _id: "uuid-author" as DatabaseId,
      name: "Author",
      permissions: [overflowPermId],
    });
    const adminOverflow = makeRole({
      _id: "admin-ov" as DatabaseId,
      name: "AdminOv",
      isAdmin: true,
      permissions: [],
    });
    const deniedRole = makeRole({
      _id: "denied-ov" as DatabaseId,
      name: "DeniedOv",
      permissions: [],
    });

    // Admin fast-path & single-user cache invalidation
    expect(hasPermissionWithRoles(makeUser({ isAdmin: true }), overflowPermId, [])).toBe(true);
    invalidatePermissionCache("ov-1");

    // evaluateUnmappedPermission branches
    expect(
      hasPermissionWithRoles(
        makeUser({ _id: "ov-1" as DatabaseId, role: "overflow-role" }),
        overflowPermId,
        [deniedRole, grantedById],
      ),
    ).toBe(true);
    expect(
      hasPermissionWithRoles(
        makeUser({ _id: "ov-2" as DatabaseId, role: "author" }),
        overflowPermId,
        [grantedByName],
      ),
    ).toBe(true);
    expect(
      hasPermissionWithRoles(
        makeUser({ _id: "ov-3" as DatabaseId, role: "admin-ov" }),
        overflowPermId,
        [adminOverflow],
      ),
    ).toBe(true);
    expect(
      hasPermissionWithRoles(
        makeUser({ _id: "ov-4" as DatabaseId, role: "denied-ov" }),
        overflowPermId,
        [deniedRole],
      ),
    ).toBe(false);
    expect(
      hasPermissionWithRoles(makeUser({ _id: "ov-5" as DatabaseId, role: "" }), overflowPermId, [
        deniedRole,
      ]),
    ).toBe(false);

    // hasPermissionByAction fallback line (reqBit === 0n -> userRole.permissions?.includes(...))
    expect(
      hasPermissionByAction(
        makeUser({ role: "overflow-role" }),
        PermissionAction.EXECUTE,
        PermissionType.PLUGIN,
        "overflow-unmapped",
        [grantedById],
      ),
    ).toBe(true);
    expect(
      hasPermissionByAction(
        makeUser({ role: "denied-ov" }),
        PermissionAction.EXECUTE,
        PermissionType.PLUGIN,
        "overflow-unmapped",
        [deniedRole],
      ),
    ).toBe(false);
    const noPermsRole = makeRole({
      _id: "no-perms-ov" as DatabaseId,
      name: "NoPermsOv",
      permissions: undefined as unknown as string[],
    });
    expect(
      hasPermissionByAction(
        makeUser({ role: "no-perms-ov" }),
        PermissionAction.EXECUTE,
        PermissionType.PLUGIN,
        "overflow-unmapped",
        [noPermsRole],
      ),
    ).toBe(false);
  });

  it("covers hasPermissionByAction edge branches: null user, user.isAdmin fast-path, missing role, unknown action", () => {
    const editorRole = makeRole({ permissions: ["media:read"] });

    expect(
      hasPermissionByAction(
        null as unknown as User,
        PermissionAction.READ,
        PermissionType.SYSTEM,
        "media",
        [editorRole],
      ),
    ).toBe(false);

    // user.isAdmin fast-path grants immediately even without userRoles
    expect(
      hasPermissionByAction(
        makeUser({ isAdmin: true }),
        PermissionAction.DELETE,
        PermissionType.SYSTEM,
        "media",
      ),
    ).toBe(true);

    // Missing userRoles defaults to deny for non-admin
    expect(
      hasPermissionByAction(
        makeUser({ role: "editor" }),
        PermissionAction.READ,
        PermissionType.SYSTEM,
        "media",
      ),
    ).toBe(false);

    // Role with isAdmin=true grants action automatically even when user.isAdmin is false
    const roleLevelAdmin = makeRole({
      _id: "role-super" as DatabaseId,
      name: "RoleSuper",
      isAdmin: true,
      permissions: [],
    });
    expect(
      hasPermissionByAction(
        makeUser({ role: "role-super", isAdmin: false }),
        PermissionAction.DELETE,
        PermissionType.SYSTEM,
        "media",
        [roleLevelAdmin],
      ),
    ).toBe(true);

    // User role not in userRoles
    expect(
      hasPermissionByAction(
        makeUser({ role: "ghost-role" }),
        PermissionAction.READ,
        PermissionType.SYSTEM,
        "media",
        [editorRole],
      ),
    ).toBe(false);

    // ContextId lookup matches media:read
    expect(
      hasPermissionByAction(
        makeUser({ role: "editor" }),
        PermissionAction.READ,
        PermissionType.SYSTEM,
        "media",
        [editorRole],
      ),
    ).toBe(true);

    // Action/type/context not indexed -> false
    expect(
      hasPermissionByAction(
        makeUser({ role: "editor" }),
        "nonexistent",
        PermissionType.SYSTEM,
        "nope",
        [editorRole],
      ),
    ).toBe(false);
  });

  it("covers getRolePermissionsWithRoles, isAdminRoleWithRoles, validateUserPermission, checkPermissions, hasCollectionBuilderPermission, and MFA helpers", () => {
    const roles: Role[] = [
      makeRole({
        _id: "admin" as DatabaseId,
        name: "Administrator",
        isAdmin: true,
        permissions: ["system:admin"],
        mfaRequired: true,
      }),
      makeRole({
        _id: "editor" as DatabaseId,
        name: "Editor",
        permissions: ["collection:read", "media:read"],
        mfaRequired: false,
      }),
      makeRole({
        _id: "builder" as DatabaseId,
        name: "Builder",
        permissions: [COLLECTION_BUILDER_PERMISSION_ID],
      }),
    ];

    expect(getRolePermissionsWithRoles("editor", roles)).toEqual(["collection:read", "media:read"]);
    expect(getRolePermissionsWithRoles("missing", roles)).toEqual([]);
    expect(getRolePermissionsWithRoles("editor")).toEqual([]);

    expect(isAdminRoleWithRoles("admin", roles)).toBe(true);
    expect(isAdminRoleWithRoles("editor", roles)).toBe(false);
    expect(isAdminRoleWithRoles("missing")).toBe(false);

    expect(validateUserPermission(undefined, "collection:read")).toBe(false);
    expect(validateUserPermission(["collection:read", "media:write"], "media:write")).toBe(true);
    expect(validateUserPermission(["collection:read"], "media:delete")).toBe(false);

    const editor = makeUser({ _id: "u-chk" as DatabaseId, role: "editor" });
    expect(checkPermissions(editor, ["collection:read", "media:read"], roles)).toBe(true);
    expect(checkPermissions(editor, ["collection:read", "media:delete"], roles)).toBe(false);
    expect(checkPermissions(editor, [], roles)).toBe(true);
    expect(checkPermissions(editor, ["collection:read"])).toBe(false);

    expect(hasCollectionBuilderPermission(undefined, roles)).toBe(false);
    expect(hasCollectionBuilderPermission(makeUser({ isAdmin: true }), [])).toBe(true);
    expect(hasCollectionBuilderPermission(makeUser({ role: "builder" }), roles)).toBe(true);
    expect(hasCollectionBuilderPermission(editor, roles)).toBe(false);

    // MFA requirement & session validation
    expect(isMfaRequiredForUser(null, roles)).toBe(false);
    expect(isMfaRequiredForUser(makeUser({ role: "ADMIN" }), roles)).toBe(true);
    expect(isMfaRequiredForUser(editor, roles)).toBe(false);

    expect(validateSessionMfaRequirement(null, roles, [])).toBe(true);
    expect(validateSessionMfaRequirement(editor, roles, ["pwd"])).toBe(true);
    expect(validateSessionMfaRequirement(makeUser({ role: "admin" }), roles, undefined)).toBe(
      false,
    );
    expect(
      validateSessionMfaRequirement(makeUser({ role: "admin" }), roles, ["pwd", "trusted_device"]),
    ).toBe(false);
    expect(validateSessionMfaRequirement(makeUser({ role: "admin" }), roles, ["pwd", "mfa"])).toBe(
      true,
    );
    expect(validateSessionMfaRequirement(makeUser({ role: "admin" }), roles, ["webauthn"])).toBe(
      true,
    );
  });

  it("narrows tenant role catalogs with getCallerRoles and evaluates multi-role grants with hasAnyRolePermission", () => {
    const editorRole = makeRole({
      _id: "role-editor" as DatabaseId,
      name: "Editor",
      permissions: ["collection:read"],
    });
    const reviewerRole = makeRole({
      _id: "role-reviewer" as DatabaseId,
      name: "Reviewer",
      permissions: ["media:write"],
    });
    const publisherRole = makeRole({
      _id: "role-publisher" as DatabaseId,
      name: "Publisher",
      permissions: ["media:delete"],
    });
    const catalog: Role[] = [editorRole, reviewerRole, publisherRole];

    // Empty/default catalog or caller without any role assignments -> empty
    expect(getCallerRoles(makeUser({ role: "editor" }))).toEqual([]);
    expect(getCallerRoles(makeUser({ role: "editor" }), [])).toEqual([]);
    expect(getCallerRoles(makeUser({ role: "", roleIds: [] }), catalog)).toEqual([]);

    // Primary role matched by name (case-insensitive) and by _id; unheld roles stay excluded
    expect(getCallerRoles(makeUser({ role: "  EDITOR  " }), catalog).map((r) => r._id)).toEqual([
      "role-editor",
    ]);
    expect(getCallerRoles(makeUser({ role: "ROLE-EDITOR" }), catalog).map((r) => r._id)).toEqual([
      "role-editor",
    ]);
    // Unknown primary role on single-role fast path returns empty array
    expect(getCallerRoles(makeUser({ role: "nonexistent-role" }), catalog)).toEqual([]);
    // Non-string user.role without roleIds returns empty array
    expect(
      getCallerRoles(makeUser({ role: undefined as unknown as string, roleIds: [] }), catalog),
    ).toEqual([]);

    // Mixed-case role _id: primary matches case-insensitively, roleIds enforces exact _id match
    const mixedRole = makeRole({
      _id: "Role-Mixed" as DatabaseId,
      name: "MixedCase",
      permissions: ["collection:read"],
    });
    const mixedCatalog: Role[] = [
      { _id: "" as DatabaseId, name: "   ", permissions: [] },
      mixedRole,
      makeRole({ _id: "role-dup-name" as DatabaseId, name: "MixedCase", permissions: [] }),
    ];
    expect(getCallerRoles(makeUser({ role: "role-mixed" }), mixedCatalog)).toEqual([mixedRole]);
    expect(
      getCallerRoles(makeUser({ role: "", roleIds: ["Role-Mixed" as DatabaseId] }), mixedCatalog),
    ).toEqual([mixedRole]);
    // roleIds must not match by role name or wrong-case _id
    expect(
      getCallerRoles(
        makeUser({
          role: "ghost",
          roleIds: ["mixedcase" as DatabaseId, "role-mixed" as DatabaseId],
        }),
        mixedCatalog,
      ),
    ).toEqual([]);

    // Multi-role caller via roleIds + hydrated user.roles entries (with dedup and nameless/unknown entries)
    const multiRoleUser = Object.assign(
      makeUser({
        _id: "u-multi" as DatabaseId,
        role: "role-editor",
        roleIds: [
          "role-editor" as DatabaseId,
          "role-reviewer" as DatabaseId,
          "unknown-id" as DatabaseId,
        ],
      }),
      {
        roles: [
          { _id: "role-reviewer" },
          { _id: "role-publisher" },
          { _id: "editor" },
          { name: "NamelessOnly" },
        ],
      },
    );
    const held = getCallerRoles(multiRoleUser, catalog);
    expect(held.map((r) => r._id)).toEqual(["role-editor", "role-reviewer", "role-publisher"]);

    // resolveCallerRoles: reuses memoized locals.callerRoles, handles missing user, locals.roles, and fallbackCatalog
    const precomputed = [reviewerRole];
    expect(resolveCallerRoles({ callerRoles: precomputed, user: null, roles: catalog })).toBe(
      precomputed,
    );
    expect(resolveCallerRoles({ user: null, roles: catalog })).toEqual([]);
    expect(resolveCallerRoles({ user: makeUser({ role: "editor" }), roles: catalog })).toEqual([
      editorRole,
    ]);
    expect(resolveCallerRoles({ user: makeUser({ role: "publisher" }) }, catalog)).toEqual([
      publisherRole,
    ]);
    expect(resolveCallerRoles({ user: makeUser({ role: "editor" }) })).toEqual([]);

    // Caller with hydrated user.roles ONLY (no primary user.role and no user.roleIds)
    const hydratedOnlyUser = Object.assign(makeUser({ _id: "u-hyd" as DatabaseId, role: "" }), {
      roles: [{ _id: "role-publisher" }],
    });
    expect(getCallerRoles(hydratedOnlyUser, catalog).map((r) => r._id)).toEqual(["role-publisher"]);

    // Caller with roleIds ONLY (no primary user.role)
    const secondaryOnlyUser = makeUser({
      _id: "u-sec" as DatabaseId,
      role: "",
      roleIds: ["role-reviewer" as DatabaseId],
    });
    expect(getCallerRoles(secondaryOnlyUser, catalog).map((r) => r._id)).toEqual(["role-reviewer"]);

    // Handles malformed role entries gracefully
    const malformedCatalog = [{ _id: undefined, name: undefined } as unknown as Role, editorRole];
    expect(
      getCallerRoles(makeUser({ role: "editor" }), malformedCatalog).map((r) => r._id),
    ).toEqual(["role-editor"]);

    // hasAnyRolePermission grants via primary role, secondary role, and denies unheld permissions
    expect(hasAnyRolePermission(multiRoleUser, "collection:read", held)).toBe(true);
    expect(hasAnyRolePermission(multiRoleUser, "media:write", held)).toBe(true);
    expect(hasAnyRolePermission(multiRoleUser, "media:delete", held)).toBe(true);
    expect(hasAnyRolePermission(multiRoleUser, "system:admin", held)).toBe(false);

    // Role without _id is skipped safely during secondary role scan
    const roleWithoutId = makeRole({
      _id: "" as DatabaseId,
      name: "EmptyId",
      permissions: ["media:write"],
    });
    expect(
      hasAnyRolePermission(
        makeUser({ _id: "u-noid" as DatabaseId, role: "role-editor" }),
        "media:write",
        [editorRole, roleWithoutId],
      ),
    ).toBe(false);
  });
});

describe("constants.ts deep coverage", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("generates unbiased CSPRNG alphanumeric tokens of default, zero, and multi-batch lengths", () => {
    const defaultTok = generateRandomToken();
    const secondTok = generateRandomToken();
    expect(defaultTok).toMatch(/^[A-Za-z0-9]{32}$/);
    expect(secondTok).toMatch(/^[A-Za-z0-9]{32}$/);
    expect(defaultTok).not.toBe(secondTok);

    expect(generateRandomToken(0)).toBe("");
    // 512 chars exercises multiple 64-byte batches and naturally hits both rejection-sampling branches
    const longTok = generateRandomToken(512);
    expect(longTok).toMatch(/^[A-Za-z0-9]{512}$/);
  });

  it("fails closed when crypto.getRandomValues is unavailable", () => {
    vi.stubGlobal("crypto", {});
    expect(() => generateRandomToken(32)).toThrow(
      "Cryptographically secure random number generator (crypto.getRandomValues) is not available in this environment",
    );
  });

  it("generates token with deterministic expiry using default and custom expiration minutes", () => {
    vi.useFakeTimers();
    const fixedNow = new Date("2026-11-28T10:00:00.000Z").getTime();
    vi.setSystemTime(fixedNow);

    const defaultResult = generateTokenWithExpiry();
    expect(defaultResult.token).toMatch(/^[A-Za-z0-9]{32}$/);
    expect(defaultResult.expires.getTime()).toBe(fixedNow + 60 * 60_000);

    const customResult = generateTokenWithExpiry(15);
    expect(customResult.token).toMatch(/^[A-Za-z0-9]{32}$/);
    expect(customResult.expires.getTime()).toBe(fixedNow + 15 * 60_000);
  });

  it("computes sessionTtlMs with valid configured hours and falls back to 24h default", () => {
    expect(SESSION_TTL_DEFAULT_HOURS).toBe(24);
    expect(sessionTtlMs(undefined)).toBe(24 * 3_600_000);
    expect(sessionTtlMs(null)).toBe(24 * 3_600_000);
    expect(sessionTtlMs(0)).toBe(24 * 3_600_000);
    expect(sessionTtlMs("not-a-number")).toBe(24 * 3_600_000);
    expect(sessionTtlMs(4)).toBe(4 * 3_600_000);
    expect(sessionTtlMs("0.5")).toBe(1_800_000);
  });

  it("reads only the server-owned flag (boolean, SQLite 1/'1') and never a role name", () => {
    expect(isAdmin(null)).toBe(false);
    expect(isAdmin(undefined)).toBe(false);
    expect(isAdmin({ isAdmin: true })).toBe(true);
    expect(isAdmin({ isAdmin: 1 })).toBe(true);
    expect(isAdmin({ isAdmin: "1" })).toBe(true);
    expect(isAdmin({ isAdmin: false, role: "editor" })).toBe(false);
    expect(isAdmin({ isAdmin: "0", role: "editor" })).toBe(false);
    expect(isAdmin({ isAdmin: "true", role: "editor" })).toBe(false);
    expect(isAdmin({})).toBe(false);
    // `role` is client-writable: a literal name is never authority.
    expect(isAdmin({ isAdmin: false, role: "ADMIN" })).toBe(false);
    expect(isAdmin({ isAdmin: 0, role: "Super-Admin" })).toBe(false);
    expect(isAdmin({ role: "admin" })).toBe(false);
    expect(isAdmin({ role: "super-admin" })).toBe(false);
  });

  it("covers cookie context edge cases, variants, cookie header boundary parsing, and clearAllSessionCookies", () => {
    expect(Object.isFrozen(SESSION_COOKIE_VARIANTS)).toBe(true);
    expect(SESSION_COOKIE_VARIANTS).toEqual([
      { name: HOST_SESSION_COOKIE_NAME, isSecure: true },
      { name: SECURE_SESSION_COOKIE_NAME, isSecure: true },
      { name: SESSION_COOKIE_NAME, isSecure: false },
    ]);
    expect(getSessionCookieName(true)).toBe(HOST_SESSION_COOKIE_NAME);
    expect(getSessionCookieName(false)).toBe(SESSION_COOKIE_NAME);

    // Empty hostname in production http -> treated as non-loopback -> secure: true
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("TEST_MODE", undefined);
    expect(isSecureCookieContext("http:", "")).toBe(true);
    expect(isSecureCookieContext("http:", "SUB.LOCALHOST")).toBe(false);

    // readSessionCookie unspecified mode precedence & WeakMap memoization + null guard
    expect(readSessionCookie(null)).toBeUndefined();
    expect(readSessionCookie({})).toBeUndefined();
    let getCalls = 0;
    const cookieJar = {
      get: (name: string) => {
        getCalls++;
        if (name === SECURE_SESSION_COOKIE_NAME) return "sec-val";
        return undefined;
      },
    };
    expect(readSessionCookie(cookieJar)).toBe("sec-val");
    const callsAfterFirst = getCalls;
    expect(readSessionCookie(cookieJar)).toBe("sec-val");
    expect(getCalls).toBe(callsAfterFirst);

    // explicit isSecure mode: true accepts only __Host-, false reads the plain cookie first
    const precedenceJar = {
      get: (name: string) => {
        if (name === HOST_SESSION_COOKIE_NAME) return "host-token-123";
        if (name === SESSION_COOKIE_NAME) return "plain-token-456";
        return undefined;
      },
    };
    expect(readSessionCookie(precedenceJar, true)).toBe("host-token-123");
    expect(readSessionCookie(precedenceJar, false)).toBe("plain-token-456");

    // readSessionIdFromCookieHeader boundary safety
    expect(readSessionIdFromCookieHeader(null, true)).toBeUndefined();
    expect(
      readSessionIdFromCookieHeader("fake_auth_sessions=spoof; auth_sessions=real-plain", false),
    ).toBe("real-plain");
    expect(
      readSessionIdFromCookieHeader(
        "auth_sessions=plain; __Host-auth_sessions=host-id; __Secure-auth_sessions=sec-id",
        true,
      ),
    ).toBe("host-id");
    expect(readSessionIdFromCookieHeader("auth_sessions=plain-only", true)).toBeUndefined();

    // clearAllSessionCookies with string path vs options object + null/invalid guard
    clearAllSessionCookies(null);
    expect(() => clearAllSessionCookies({})).not.toThrow();
    const deleted: Array<{ name: string; opts: Record<string, unknown> }> = [];
    const deleter = {
      delete: (name: string, opts: Record<string, unknown>) => {
        deleted.push({ name, opts });
      },
    };
    clearAllSessionCookies(deleter, {
      path: "/admin",
      isSecure: false,
      httpOnly: false,
      sameSite: "lax",
    });
    expect(deleted).toEqual([
      {
        name: HOST_SESSION_COOKIE_NAME,
        opts: { path: "/", secure: true, httpOnly: false, sameSite: "lax" },
      },
      {
        name: SECURE_SESSION_COOKIE_NAME,
        opts: { path: "/admin", secure: true, httpOnly: false, sameSite: "lax" },
      },
      {
        name: SESSION_COOKIE_NAME,
        opts: { path: "/admin", secure: false, httpOnly: false, sameSite: "lax" },
      },
    ]);

    deleted.length = 0;
    clearAllSessionCookies(deleter, "/custom");
    expect(deleted[0]).toEqual({
      name: HOST_SESSION_COOKIE_NAME,
      opts: { path: "/", secure: true, httpOnly: true, sameSite: "strict" },
    });
    expect(deleted[2]).toEqual({
      name: SESSION_COOKIE_NAME,
      opts: { path: "/custom", secure: false, httpOnly: true, sameSite: "lax" },
    });
  });
});
