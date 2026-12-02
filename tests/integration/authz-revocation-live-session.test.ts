/**
 * @file tests/integration/authz-revocation-live-session.test.ts
 * @description A permission revoked after login must reach the live session.
 *
 * Regression guard: `permMask` was resolved once at login and persisted with a
 * freshly stamped epoch, so revoking a grant never changed anything for an open
 * session — the stale mask stayed valid for the whole session lifetime (up to
 * 24 h) because the staleness check could never fire.
 *
 * This test uses REAL adapter role rows and the REAL session store:
 * 1. a session is minted with the mask resolved from the role row;
 * 2. an admin removes a grant from that role (adapter write -> epoch bump);
 * 3. the next session read re-resolves the mask, the grant is gone (the request
 *    the old mask allowed now 403s as a `hasPermissionBitmask` deny);
 * 4. the fresh mask + epoch are persisted on the session, so the following read
 *    is cheap and correct;
 * 5. a second revocation reaches the session again (no one-shot fix).
 *
 * Run: DB_TYPE=sqlite bun run test:integration -- tests/integration/authz-revocation-live-session.test.ts
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DatabaseAdapter, DatabaseId, ISODateString } from "@src/databases/db-interface";
import { ensureFullInitialization, getDb } from "@src/databases/db";
import { assertRealAdapter } from "@tests/helpers/assert-real-adapter";
import { generateUUID } from "@utils/native-utils";
import {
  computeUserPermMask,
  getRoleBitsetVersion,
  hasPermissionBitmask,
} from "@src/databases/auth/permission-bitmask";
import { publishPermissionEpoch } from "@src/databases/auth/permission-epoch.server";
import { getDefaultSessionStore } from "@src/databases/auth/session-manager";
import { resolveSessionPermissions } from "@src/databases/auth/session-permissions";
import type { Role, User } from "@src/databases/auth/types";

const GRANTED = ["collections:read", "collections:update"];

let db: DatabaseAdapter;
let roleId: DatabaseId;
let sessionId: DatabaseId;

const suffix = (): string => `${Date.now().toString(36)}-${generateUUID().slice(0, 8)}`;
const futureIso = (): ISODateString =>
  new Date(Date.now() + 3_600_000).toISOString() as ISODateString;

function unwrap<T>(res: { success: boolean; data?: T; message?: string }): T {
  expect(res.success, res.message ?? "adapter call failed").toBe(true);
  return res.data as T;
}

/** Shape the session store actually holds (narrower `User` type hides the extras). */
interface StoredSession {
  user: User;
  permMask?: bigint;
  permRev?: number;
}

const store = () => getDefaultSessionStore();

/** The mask lives in the session record, not on the `user` object `get()` returns. */
async function readStored(): Promise<StoredSession | null> {
  const raw = await store().getSessionData?.(sessionId);
  return (raw as unknown as StoredSession | null) ?? null;
}

const probeUser = (): User =>
  ({
    _id: "revocation-probe-user" as DatabaseId,
    email: "revocation-probe@example.test",
    role: String(roleId),
    permissions: [],
    isAdmin: false,
  }) as unknown as User;

describe("permission revocation reaches a live session", () => {
  beforeAll(async () => {
    await ensureFullInitialization();
    db = (await getDb()) as DatabaseAdapter;
    assertRealAdapter(db);

    roleId = `revoke-probe-${suffix()}` as DatabaseId;
    unwrap(
      await db.auth.createRole({
        _id: roleId,
        name: `Revocation Probe ${suffix()}`,
        description: "integration fixture",
        permissions: [...GRANTED],
        isAdmin: false,
      } as Role),
    );

    sessionId = `revoke-session-${suffix()}` as DatabaseId;
  });

  afterAll(async () => {
    try {
      await store().delete(sessionId);
    } catch {
      /* the store may already be closed */
    }
    if (db && roleId) await db.auth.deleteRole(roleId).catch(() => undefined);
  });

  it("mints a session whose mask carries the granted permission", async () => {
    const roles = await db.auth.getAllRoles();
    const permMask = computeUserPermMask(probeUser(), roles);
    expect(hasPermissionBitmask(permMask, "collections:read")).toBe(true);

    const permRev = getRoleBitsetVersion();
    await store().set(sessionId, probeUser(), futureIso(), {
      permMask: `0x${permMask.toString(16)}`,
      permRev,
    } as never);

    const stored = await readStored();
    expect(stored?.permMask).toBe(permMask);
    expect(stored?.permRev).toBe(permRev);
  });

  it("revoking the grant advances the epoch and refreshes the live session", async () => {
    const before = await readStored();
    expect(before).toBeTruthy();

    // Admin removes collections:read from the role — a real adapter write.
    unwrap(
      await db.auth.updateRole(roleId, { permissions: ["collections:update"] } as Partial<Role>),
    );
    expect(getRoleBitsetVersion()).toBeGreaterThan(before?.permRev as number);

    const resolution = await resolveSessionPermissions({
      user: probeUser(),
      permMask: before?.permMask,
      permRev: before?.permRev,
      loadRoles: () => db.auth.getAllRoles(),
    });

    expect(resolution.refreshed).toBe(true);
    // The request the stale mask allowed is now a deny (= 403 on any route
    // guarded by collections:read).
    expect(hasPermissionBitmask(resolution.permMask as bigint, "collections:read")).toBe(false);
    expect(hasPermissionBitmask(resolution.permMask as bigint, "collections:update")).toBe(true);

    await store().updateSessionPermissions?.(sessionId, resolution.permMask, resolution.permRev);

    const persisted = await readStored();
    expect(persisted?.permRev).toBe(resolution.permRev);
    expect(hasPermissionBitmask(persisted?.permMask as bigint, "collections:read")).toBe(false);
  });

  it("does not re-resolve on the next read (no per-request role query)", async () => {
    const stored = await readStored();
    let reads = 0;

    const resolution = await resolveSessionPermissions({
      user: probeUser(),
      permMask: stored?.permMask,
      permRev: stored?.permRev,
      loadRoles: async () => {
        reads += 1;
        return db.auth.getAllRoles();
      },
    });

    expect(resolution.refreshed).toBe(false);
    expect(reads).toBe(0);
  });

  it("reaches the session again on a second revocation", async () => {
    const before = await readStored();
    unwrap(await db.auth.updateRole(roleId, { permissions: [] } as Partial<Role>));
    await publishPermissionEpoch();

    const resolution = await resolveSessionPermissions({
      user: probeUser(),
      permMask: before?.permMask,
      permRev: before?.permRev,
      loadRoles: () => db.auth.getAllRoles(),
    });

    expect(resolution.refreshed).toBe(true);
    expect(hasPermissionBitmask(resolution.permMask as bigint, "collections:update")).toBe(false);
  });
});
