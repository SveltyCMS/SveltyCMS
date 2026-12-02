/**
 * @file tests/unit/auth/permission-epoch-revocation.test.ts
 * @description Permission-epoch revocation contract: a role change must be able
 * to reach a live session.
 *
 * Features:
 * - Epoch monotonicity (local bump, peer adoption, distributed adoption)
 * - `isPermissionBitsetStale` decides from the session's stamped rev
 * - `resolveSessionPermissions` re-resolves on mismatch, never on a match
 * - Fail-closed on a failed role read, admin short-circuit, no zero-mask writes
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ADMIN_PERM_MASK,
  FIELD_PERMISSION_OVERFLOW_BIT,
  computeUserPermMask,
  getPermissionBit,
  getRolePermMask,
  getRoleBitsetVersion,
  hasPermissionBitmask,
  invalidateRoleBitsetsGlobally,
  isPermissionBitsetStale,
  primePermissionEpoch,
} from "@src/databases/auth/permission-bitmask";
import {
  getPermissionEpoch,
  getPermissionEpochSync,
  publishPermissionEpoch,
  resetPermissionEpochMemoForTests,
} from "@src/databases/auth/permission-epoch.server";
import { resolveSessionPermissions } from "@src/databases/auth/session-permissions";
import { cacheService } from "@src/databases/cache/cache-service";
import type { Role, User } from "@src/databases/auth/types";

const editorRole = (permissions: string[]): Role =>
  ({
    _id: "editor" as Role["_id"],
    name: "Editor",
    isAdmin: false,
    permissions,
  }) as Role;

const userWithRole = (role: string, permissions: string[] = []): User =>
  ({
    _id: "user-1",
    email: "u@example.test",
    role,
    permissions,
  }) as unknown as User;

describe("permission epoch", () => {
  beforeEach(() => {
    resetPermissionEpochMemoForTests();
    vi.mocked(cacheService.get).mockResolvedValue(null as never);
    vi.mocked(cacheService.set).mockResolvedValue(undefined as never);
  });

  it("advances on every local invalidation and never repeats a value", () => {
    const first = invalidateRoleBitsetsGlobally();
    const second = invalidateRoleBitsetsGlobally();

    expect(first).toBeGreaterThan(0);
    expect(second).toBeGreaterThan(first);
    expect(getRoleBitsetVersion()).toBeGreaterThanOrEqual(second);
  });

  it("adopts a peer epoch but never moves backwards", () => {
    const peer = getRoleBitsetVersion() + 5_000;
    primePermissionEpoch(peer);
    expect(getRoleBitsetVersion()).toBe(peer);

    primePermissionEpoch(peer - 4_000);
    expect(getRoleBitsetVersion()).toBe(peer);
  });

  it("publishes the epoch and adopts it back when the local counter is behind", async () => {
    const published = await publishPermissionEpoch();

    expect(published).toBeGreaterThan(0);
    expect(cacheService.set).toHaveBeenCalled();
    expect(await getPermissionEpoch()).toBeGreaterThanOrEqual(published);
  });

  it("reads a larger epoch published by another worker from the shared cache", async () => {
    const remote = getRoleBitsetVersion() + 60_000;
    vi.mocked(cacheService.get).mockResolvedValue(remote as never);

    expect(await getPermissionEpoch()).toBe(remote);
    expect(getRoleBitsetVersion()).toBe(remote);
  });

  it("fails open to the local epoch when the cache is unavailable", async () => {
    vi.mocked(cacheService.get).mockRejectedValue(new Error("cache down"));
    const local = invalidateRoleBitsetsGlobally();

    expect(await getPermissionEpoch()).toBeGreaterThanOrEqual(local);
  });
});

describe("isPermissionBitsetStale", () => {
  it("treats a session without a stamped rev as not stale (legacy sessions)", () => {
    expect(isPermissionBitsetStale(undefined)).toBe(false);
  });

  it("flags a session stamped before the last role change", () => {
    const stamped = getRoleBitsetVersion();
    expect(isPermissionBitsetStale(stamped)).toBe(false);

    invalidateRoleBitsetsGlobally();
    expect(isPermissionBitsetStale(stamped)).toBe(true);
  });
});

describe("resolveSessionPermissions", () => {
  const grants = ["collections:read", "collections:update"];

  it("does not read roles when the stamped epoch is current", async () => {
    const loadRoles = vi.fn();
    const permMask = computeUserPermMask(userWithRole("editor"), [editorRole(grants)]);

    const result = await resolveSessionPermissions({
      user: userWithRole("editor"),
      permMask,
      permRev: getRoleBitsetVersion(),
      loadRoles,
    });

    expect(result.refreshed).toBe(false);
    expect(result.permMask).toBe(permMask);
    expect(loadRoles).not.toHaveBeenCalled();
  });

  it("re-resolves a stale session and drops the revoked grant", async () => {
    const permMask = computeUserPermMask(userWithRole("editor"), [editorRole(grants)]);
    const permRev = getRoleBitsetVersion();
    expect(hasPermissionBitmask(permMask, "collections:read")).toBe(true);

    // Admin revokes collections:read — adapter publishes a new epoch.
    await publishPermissionEpoch();
    const loadRoles = vi.fn().mockResolvedValue([editorRole(["collections:update"])]);

    const result = await resolveSessionPermissions({
      user: userWithRole("editor"),
      permMask,
      permRev,
      loadRoles,
    });

    expect(result.refreshed).toBe(true);
    expect(loadRoles).toHaveBeenCalledTimes(1);
    expect(hasPermissionBitmask(result.permMask as bigint, "collections:read")).toBe(false);
    expect(hasPermissionBitmask(result.permMask as bigint, "collections:update")).toBe(true);
    expect(result.permRev).toBeGreaterThan(permRev);
  });

  it("re-resolves a session that carries no epoch at all", async () => {
    const loadRoles = vi.fn().mockResolvedValue([editorRole(grants)]);

    const result = await resolveSessionPermissions({
      user: userWithRole("editor"),
      permMask: undefined,
      permRev: undefined,
      loadRoles,
    });

    expect(result.refreshed).toBe(true);
    expect(loadRoles).toHaveBeenCalledTimes(1);
    expect(hasPermissionBitmask(result.permMask as bigint, "collections:read")).toBe(true);
  });

  it("never downgrades a grant below the stamped epoch", async () => {
    const future = getRoleBitsetVersion() + 10_000;
    const loadRoles = vi.fn().mockResolvedValue([editorRole(grants)]);

    const result = await resolveSessionPermissions({
      user: userWithRole("editor"),
      permMask: undefined,
      permRev: future,
      loadRoles,
    });

    expect(result.permRev).toBeGreaterThanOrEqual(future);
  });

  it("short-circuits admins to the admin mask without reading roles", async () => {
    const loadRoles = vi.fn();
    const admin = { ...userWithRole("admin"), isAdmin: true } as unknown as User;

    const result = await resolveSessionPermissions({
      user: admin,
      permMask: 0n,
      permRev: 0,
      loadRoles,
    });

    expect(result.permMask).toBe(ADMIN_PERM_MASK);
    expect(loadRoles).not.toHaveBeenCalled();
  });

  it("fails closed when the role read throws", async () => {
    const loadRoles = vi.fn().mockRejectedValue(new Error("db down"));

    const result = await resolveSessionPermissions({
      user: userWithRole("editor"),
      permMask: getPermissionBit("collections:read"),
      permRev: 1,
      loadRoles,
    });

    expect(result.refreshed).toBe(false);
    // Fail closed: no mask (the fast lanes deny), old epoch kept so the next
    // request retries rather than caching a grant we could not verify.
    expect(result.permMask).toBeUndefined();
    expect(result.permRev).toBe(1);
  });

  it("returns no mask rather than a zero grant when no role matches", async () => {
    const loadRoles = vi.fn().mockResolvedValue([editorRole(grants)]);

    const result = await resolveSessionPermissions({
      user: userWithRole("role-that-does-not-exist"),
      permMask: undefined,
      permRev: 1,
      loadRoles,
    });

    expect(result.refreshed).toBe(false);
    expect(result.permMask).toBeUndefined();
  });
});

/**
 * The branches below decide what a fast lane can grant: an admin must never be
 * masked by a permission string the catalog does not know, and an unrecognised
 * `field:` grant must not silently disappear from the mask.
 */
describe("bitmask branches", () => {
  it("gives an admin role the ADMIN mask without walking its permission list", () => {
    const adminRole = { ...editorRole([]), isAdmin: true } as Role;

    expect(getRolePermMask(adminRole)).toBe(ADMIN_PERM_MASK);
  });

  it("folds an unknown field-level grant into the overflow bit", () => {
    const role = editorRole(["field:seo_title", "not-a-real-permission"]);

    const mask = getRolePermMask(role);

    expect(mask & FIELD_PERMISSION_OVERFLOW_BIT).toBe(FIELD_PERMISSION_OVERFLOW_BIT);
    expect(mask & getPermissionBit("collections:read")).toBe(0n);
  });

  it("gives an admin user the ADMIN mask and lets admins pass an unknown permission", () => {
    const admin = { ...userWithRole("editor"), isAdmin: true } as unknown as User;

    const mask = computeUserPermMask(admin, []);

    expect(mask).toBe(ADMIN_PERM_MASK);
    expect(hasPermissionBitmask(mask, "permission-that-does-not-exist")).toBe(true);
  });

  it("folds a user-level field grant into the overflow bit", () => {
    const user = userWithRole("editor", ["field:seo_title"]);

    expect(computeUserPermMask(user, [])).toBe(FIELD_PERMISSION_OVERFLOW_BIT);
  });

  it("matches a role by its display name when the tenant uses a generated id", () => {
    const tenantRole = {
      _id: "f1d2c3b4-0000-4000-8000-000000000003",
      name: "Editor",
      isAdmin: false,
      permissions: ["collections:read"],
    } as unknown as Role;

    const mask = computeUserPermMask(userWithRole("editor"), [tenantRole]);

    expect(mask).toBe(getPermissionBit("collections:read"));
  });

  it("returns the ADMIN mask when the matched role is an admin role", () => {
    const promoted = {
      _id: "f1d2c3b4-0000-4000-8000-000000000003",
      name: "Editor",
      isAdmin: true,
      permissions: [],
    } as unknown as Role;

    expect(computeUserPermMask(userWithRole("editor"), [promoted])).toBe(ADMIN_PERM_MASK);
  });

  it("denies a permission string outside the catalog for a non-admin mask", () => {
    expect(hasPermissionBitmask(getPermissionBit("collections:read"), "not-a-permission")).toBe(
      false,
    );
  });
});

describe("epoch publication and sync view", () => {
  it("returns the bumped epoch even when the shared cache rejects the publish", async () => {
    vi.mocked(cacheService.set).mockRejectedValueOnce(new Error("cache down"));

    const epoch = await publishPermissionEpoch();

    expect(epoch).toBeGreaterThan(0);
    expect(epoch).toBe(getRoleBitsetVersion());
    expect(cacheService.set).toHaveBeenCalled();
  });

  it("exposes the synchronously resolved epoch for later calls in the same request", () => {
    expect(getPermissionEpochSync()).toBe(getRoleBitsetVersion());
  });

  it("falls open to the local epoch when the shared cache cannot be read", async () => {
    vi.mocked(cacheService.get).mockRejectedValueOnce(new Error("cache down"));
    resetPermissionEpochMemoForTests();

    await expect(getPermissionEpoch()).resolves.toBe(getRoleBitsetVersion());
  });
});
