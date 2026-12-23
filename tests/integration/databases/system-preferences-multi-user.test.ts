/**
 * @file tests/integration/databases/system-preferences-multi-user.test.ts
 * @description Multi-user isolation regression for user-scoped system preferences.
 *
 * A user-scoped preference is keyed by (key, userId), never by (key, tenantId):
 * every user-scope row stores `tenantId: null`, so a bare unique `(key, tenantId)`
 * index (MongoDB treats null as an equal value) would make the second user's save
 * collide with the first. SQL adapters avoided the index collision (NULLs are
 * distinct) but their `set` exists-check ignored `userId`, so the second user's
 * save overwrote the first instead.
 *
 * These tests therefore run on all four adapters and pin that:
 * - two users can persist the same key independently;
 * - one user's delete never removes the other user's row.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { ensureFullInitialization, getDb } from "@src/databases/db";
import type { DatabaseId } from "@src/databases/db-interface";

const USER_A = "multi-user-a" as DatabaseId;
const USER_B = "multi-user-b" as DatabaseId;
const KEY = `dashboard.layout.${Date.now()}`;

let db: any = null;

beforeAll(async () => {
  await ensureFullInitialization();
  db = getDb();
  if (!db) throw new Error("Database not initialized");
});

afterAll(async () => {
  // Clean up both users' rows regardless of the outcome so a failing assertion
  // cannot poison sibling test files that exercise the same preference key space.
  if (db?.system?.preferences) {
    await db.system.preferences.delete(KEY, { scope: "user", userId: USER_A }).catch(() => {});
    await db.system.preferences.delete(KEY, { scope: "user", userId: USER_B }).catch(() => {});
  }
});

describe("system preferences — multi-user isolation", () => {
  it("persists the same key for two users independently", async () => {
    const saveA = await db.system.preferences.set(KEY, "layout-a", {
      scope: "user",
      userId: USER_A,
    });
    expect(saveA.success).toBe(true);

    const saveB = await db.system.preferences.set(KEY, "layout-b", {
      scope: "user",
      userId: USER_B,
    });
    expect(saveB.success).toBe(true);

    const readA = await db.system.preferences.get(KEY, {
      scope: "user",
      userId: USER_A,
    });
    expect(readA.success).toBe(true);
    expect(readA.data).toBe("layout-a");

    const readB = await db.system.preferences.get(KEY, {
      scope: "user",
      userId: USER_B,
    });
    expect(readB.success).toBe(true);
    expect(readB.data).toBe("layout-b");
  });

  it("does not remove another user's preference on delete", async () => {
    await db.system.preferences.set(KEY, "layout-a", { scope: "user", userId: USER_A });
    await db.system.preferences.set(KEY, "layout-b", { scope: "user", userId: USER_B });

    const deleted = await db.system.preferences.delete(KEY, { scope: "user", userId: USER_A });
    expect(deleted.success).toBe(true);

    const gone = await db.system.preferences.get(KEY, { scope: "user", userId: USER_A });
    expect(gone.success).toBe(true);
    expect(gone.data).toBeNull();

    const intact = await db.system.preferences.get(KEY, { scope: "user", userId: USER_B });
    expect(intact.success).toBe(true);
    expect(intact.data).toBe("layout-b");
  });
});
