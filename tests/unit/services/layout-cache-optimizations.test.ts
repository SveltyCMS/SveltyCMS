/**
 * @file tests/unit/services/layout-cache-optimizations.test.ts
 * @description Unit tests for L1 in-memory layout DB caches in AdminThemeService
 * (`listThemes`) and messaging (`unreadCount`).
 *
 * Features:
 * - Verifies `adminThemeService.listThemes` caches per-tenant summaries with defensive copies
 * - Verifies tenant isolation and immediate invalidation on `saveAdminTheme`, `createTheme`, `deleteTheme`, `activateTheme`
 * - Verifies `unreadCount` caches per-adapter `(tenantId, userId, roleIds)` via WeakMap
 * - Verifies immediate invalidation on `deliver`, `markRead`, `markAllRead`, `resolvePendingReviewNotifications`, and `pruneMessages`
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IDBAdapter, Theme } from "@src/databases/db-interface";

const dbMock = vi.hoisted(() => ({
  getDb: vi.fn(),
}));

const themeManagerMock = vi.hoisted(() => ({
  getTheme: vi.fn(),
  refresh: vi.fn(async () => undefined),
}));

vi.mock("@src/databases/db", () => dbMock);
vi.mock("@src/databases/theme-manager", () => ({
  ThemeManager: {
    getInstance: () => themeManagerMock,
  },
}));

import { adminThemeService, clearThemeListCache } from "@src/services/core/admin-theme-service";
import {
  clearUnreadCountCache,
  deliver,
  markAllRead,
  markRead,
  pruneMessages,
  resolvePendingReviewNotifications,
  unreadCount,
  type Message,
} from "@src/services/messaging/deliver";

function makeTheme(id: string, overrides: Partial<Theme> = {}): Theme {
  return {
    _id: id as Theme["_id"],
    name: `Theme ${id}`,
    path: `/themes/${id}`,
    isActive: false,
    isDefault: false,
    config: {
      assetsPath: "",
      tailwindConfigPath: "",
      adminTheme: {
        id,
        name: `Theme ${id}`,
        density: "cozy",
        variant: "bordered",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  } as Theme;
}

interface MockMessageRow extends Message {
  _id: Message["_id"];
}

function matchesFilter(row: Record<string, unknown>, filter: Record<string, unknown>): boolean {
  for (const [key, expected] of Object.entries(filter)) {
    if (expected === undefined) continue;
    const value = row[key];
    if (expected && typeof expected === "object" && "$in" in expected) {
      const list = (expected as { $in: unknown[] }).$in.map(String);
      if (!list.includes(String(value))) return false;
      continue;
    }
    if (expected && typeof expected === "object" && "$lt" in expected) {
      const cutoff = (expected as { $lt: Date }).$lt.getTime();
      const rowTime = value instanceof Date ? value.getTime() : Date.parse(String(value ?? ""));
      if (!(rowTime < cutoff)) return false;
      continue;
    }
    if (expected === null) {
      if (value !== null && value !== undefined) return false;
      continue;
    }
    if (String(value) !== String(expected)) return false;
  }
  return true;
}

function createMessagingAdapter(initialRows: MockMessageRow[] = []) {
  const rows: MockMessageRow[] = [...initialRows];

  const count = vi.fn(async (_collection: string, filter: Record<string, unknown>) => ({
    success: true,
    data: rows.filter((row) => matchesFilter(row as unknown as Record<string, unknown>, filter))
      .length,
  }));

  const findMany = vi.fn(
    async (_collection: string, filter: Record<string, unknown>, options?: { limit?: number }) => {
      const matched = rows.filter((row) =>
        matchesFilter(row as unknown as Record<string, unknown>, filter),
      );
      const limit = options?.limit ?? matched.length;
      return { success: true, data: matched.slice(0, limit) };
    },
  );

  const findOne = vi.fn(async (_collection: string, filter: Record<string, unknown>) => ({
    success: true,
    data:
      rows.find((row) => matchesFilter(row as unknown as Record<string, unknown>, filter)) ?? null,
  }));

  const insert = vi.fn(async (_collection: string, row: MockMessageRow) => {
    const stored: MockMessageRow = {
      ...row,
      createdAt: (row.createdAt ?? new Date().toISOString()) as MockMessageRow["createdAt"],
    };
    rows.push(stored);
    return { success: true, data: stored };
  });

  const update = vi.fn(async (_collection: string, id: string, patch: Partial<MockMessageRow>) => {
    const row = rows.find((entry) => String(entry._id) === String(id));
    if (!row) return { success: false, message: "not found" };
    Object.assign(row, patch);
    return { success: true, data: row };
  });

  const deleteMany = vi.fn(async (_collection: string, filter: Record<string, unknown>) => {
    let deletedCount = 0;
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      if (matchesFilter(rows[i] as unknown as Record<string, unknown>, filter)) {
        rows.splice(i, 1);
        deletedCount += 1;
      }
    }
    return { success: true, data: { deletedCount } };
  });

  const adapter = {
    auth: {
      getAllRoles: vi.fn(async () => []),
      getUserById: vi.fn(async () => ({ success: true, data: null })),
    },
    system: {
      preferences: {
        get: vi.fn(async () => ({ success: true, data: false })),
      },
    },
    crud: {
      count,
      findMany,
      findOne,
      insert,
      update,
      deleteMany,
    },
  } as unknown as IDBAdapter;

  return { adapter, rows, spies: { count, findMany, insert, update, deleteMany } };
}

describe("AdminThemeService.listThemes L1 cache", () => {
  const getAllThemes = vi.fn();
  const update = vi.fn(async () => ({ success: true }));
  const install = vi.fn(async (theme: { _id: string }) => ({
    success: true,
    data: { _id: theme._id },
  }));
  const uninstall = vi.fn(async () => ({ success: true }));
  const setDefault = vi.fn(async () => ({ success: true }));

  beforeEach(() => {
    vi.clearAllMocks();
    clearThemeListCache();
    dbMock.getDb.mockReturnValue({
      system: {
        themes: {
          getAllThemes,
          update,
          install,
          uninstall,
          setDefault,
        },
      },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    clearThemeListCache();
  });

  it("caches listThemes per tenant, returns defensive copies, and isolates tenants", async () => {
    getAllThemes.mockImplementation(async ({ tenantId }: { tenantId?: string }) => {
      if (tenantId === "tenant-b") return [makeTheme("b1", { isActive: true })];
      return [makeTheme("a1", { isActive: true })];
    });

    const firstA = await adminThemeService.listThemes("tenant-a");
    firstA[0].name = "Mutated In Caller";
    const secondA = await adminThemeService.listThemes("tenant-a");

    expect(getAllThemes).toHaveBeenCalledTimes(1);
    expect(secondA).toHaveLength(1);
    expect(secondA[0].name).toBe("Theme a1");

    const firstB = await adminThemeService.listThemes("tenant-b");
    expect(getAllThemes).toHaveBeenCalledTimes(2);
    expect(firstB[0].id).toBe("b1");

    // Repeated call for tenant-b hits cache
    await adminThemeService.listThemes("tenant-b");
    expect(getAllThemes).toHaveBeenCalledTimes(2);
  });

  it("shares the L1 cache between listThemes and getThemeById with defensive copies", async () => {
    getAllThemes.mockResolvedValue([makeTheme("a1", { isActive: true })]);

    await adminThemeService.listThemes("tenant-a");
    const theme = await adminThemeService.getThemeById("a1", "tenant-a");
    expect(getAllThemes).toHaveBeenCalledTimes(1);
    expect(theme?.id).toBe("a1");
    expect(theme?.adminTheme.density).toBe("cozy");

    // Mutating returned adminTheme must not poison cache
    if (theme) theme.adminTheme.density = "compact";
    const second = await adminThemeService.getThemeById("a1", "tenant-a");
    expect(second?.adminTheme.density).toBe("cozy");
    expect(getAllThemes).toHaveBeenCalledTimes(1);
  });

  it("throws from listThemes when DB is unavailable and invalidates cache on cloneTheme and resetToDefaults", async () => {
    const activeTheme = makeTheme("t-active", { isActive: true, isDefault: true });
    getAllThemes.mockResolvedValue([activeTheme]);
    themeManagerMock.getTheme.mockResolvedValue(activeTheme);

    await adminThemeService.listThemes("tenant-a");
    expect(getAllThemes).toHaveBeenCalledTimes(1);

    await adminThemeService.cloneTheme("t-active", "Cloned Theme", "tenant-a");
    await adminThemeService.listThemes("tenant-a");
    expect(getAllThemes).toHaveBeenCalledTimes(3);

    await adminThemeService.resetToDefaults("tenant-a");
    await adminThemeService.listThemes("tenant-a");
    expect(getAllThemes).toHaveBeenCalledTimes(4);

    dbMock.getDb.mockReturnValue(null);
    await expect(adminThemeService.listThemes("tenant-a")).rejects.toThrow(
      "ThemeManager DB not available",
    );
  });

  it("invalidates cached listThemes immediately on saveAdminTheme, createTheme, deleteTheme, and activateTheme", async () => {
    const activeTheme = makeTheme("t-active", { isActive: true, isDefault: true });
    const secondaryTheme = makeTheme("t-secondary", { isActive: false, isDefault: false });
    getAllThemes.mockResolvedValue([activeTheme, secondaryTheme]);
    themeManagerMock.getTheme.mockResolvedValue(activeTheme);

    // Prime cache
    await adminThemeService.listThemes("tenant-1");
    await adminThemeService.listThemes("tenant-1");
    expect(getAllThemes).toHaveBeenCalledTimes(1);

    // 1. saveAdminTheme invalidates
    await adminThemeService.saveAdminTheme({ density: "compact" }, "tenant-1");
    await adminThemeService.listThemes("tenant-1");
    expect(getAllThemes).toHaveBeenCalledTimes(2);

    // 2. createTheme invalidates
    await adminThemeService.createTheme("Brand New", { density: "spacious" }, "tenant-1");
    await adminThemeService.listThemes("tenant-1");
    expect(getAllThemes).toHaveBeenCalledTimes(3);

    // 3. deleteTheme invalidates (calls getAllThemes internally once, then listThemes re-fetches)
    getAllThemes.mockClear();
    await adminThemeService.listThemes("tenant-1");
    expect(getAllThemes).toHaveBeenCalledTimes(0); // still warm from previous call
    await adminThemeService.deleteTheme("t-secondary", "tenant-1");
    expect(getAllThemes).toHaveBeenCalledTimes(1); // inside deleteTheme
    await adminThemeService.listThemes("tenant-1");
    expect(getAllThemes).toHaveBeenCalledTimes(2); // cache miss after deleteTheme

    // 4. activateTheme invalidates
    getAllThemes.mockClear();
    await adminThemeService.activateTheme("t-secondary", "tenant-1");
    expect(getAllThemes).toHaveBeenCalledTimes(1); // inside activateTheme
    await adminThemeService.listThemes("tenant-1");
    expect(getAllThemes).toHaveBeenCalledTimes(2); // cache miss after activateTheme
  });

  it("expires cached theme summaries after the 60s TTL", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    getAllThemes.mockResolvedValue([makeTheme("t1")]);

    await adminThemeService.listThemes("tenant-ttl");
    await adminThemeService.listThemes("tenant-ttl");
    expect(getAllThemes).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(60_001);
    await adminThemeService.listThemes("tenant-ttl");
    expect(getAllThemes).toHaveBeenCalledTimes(2);
  });
});

describe("messaging unreadCount L1 cache", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearUnreadCountCache();
  });

  afterEach(() => {
    vi.useRealTimers();
    clearUnreadCountCache();
  });

  it("caches unreadCount per adapter and normalizes roleIds order", async () => {
    const first = createMessagingAdapter();
    const second = createMessagingAdapter();

    await deliver(
      {
        tenantId: "tenant-1",
        recipientUserId: "u-1",
        subject: "Hello",
        body: "Body",
      },
      first.adapter,
    );

    const scopeA = { tenantId: "tenant-1", userId: "u-1", roleIds: ["reviewer", "editor"] };
    const scopeB = { tenantId: "tenant-1", userId: "u-1", roleIds: ["editor", "reviewer"] };

    expect(await unreadCount(scopeA, first.adapter)).toBe(1);
    expect(await unreadCount(scopeB, first.adapter)).toBe(1);
    expect(first.spies.count).toHaveBeenCalledTimes(1);

    // Separate adapter instance has its own isolated WeakMap bucket
    expect(await unreadCount(scopeA, second.adapter)).toBe(0);
    expect(second.spies.count).toHaveBeenCalledTimes(1);
  });

  it("invalidates unreadCount immediately on deliver, markRead, and markAllRead", async () => {
    const { adapter, spies } = createMessagingAdapter();
    const scope = { tenantId: "tenant-1", userId: "u-1", roleIds: [] as string[] };

    // Initial prime (0 unread)
    expect(await unreadCount(scope, adapter)).toBe(0);
    expect(await unreadCount(scope, adapter)).toBe(0);
    expect(spies.count).toHaveBeenCalledTimes(1);

    // deliver() invalidates
    const firstMsg = await deliver(
      { tenantId: "tenant-1", recipientUserId: "u-1", subject: "Msg 1", body: "One" },
      adapter,
    );
    expect(await unreadCount(scope, adapter)).toBe(1);
    expect(spies.count).toHaveBeenCalledTimes(2);

    // Deliver a second message
    await deliver(
      { tenantId: "tenant-1", recipientUserId: "u-1", subject: "Msg 2", body: "Two" },
      adapter,
    );
    expect(await unreadCount(scope, adapter)).toBe(2);
    expect(spies.count).toHaveBeenCalledTimes(3);

    // markRead() invalidates
    expect(await markRead([String(firstMsg.message?._id)], scope, adapter)).toBe(1);
    expect(await unreadCount(scope, adapter)).toBe(1);
    expect(spies.count).toHaveBeenCalledTimes(4);

    // markAllRead() invalidates
    expect(await markAllRead(scope, adapter)).toBe(1);
    expect(await unreadCount(scope, adapter)).toBe(0);
    expect(spies.count).toHaveBeenCalledTimes(5);
  });

  it("invalidates unreadCount on resolvePendingReviewNotifications and pruneMessages, and expires after 15s TTL", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T12:00:00.000Z"));
    const { adapter, rows, spies } = createMessagingAdapter();
    const reviewer = { tenantId: "tenant-1", userId: "u-rev", roleIds: ["reviewer"] };

    await deliver(
      {
        tenantId: "tenant-1",
        recipientRoleId: "reviewer",
        kind: "notification",
        subject: "Review required: Draft",
        body: "Please review",
        threadId: "entry-9",
      },
      adapter,
    );

    expect(await unreadCount(reviewer, adapter)).toBe(1);
    expect(await unreadCount(reviewer, adapter)).toBe(1);
    expect(spies.count).toHaveBeenCalledTimes(1);

    // resolvePendingReviewNotifications invalidates
    expect(
      await resolvePendingReviewNotifications(
        { tenantId: "tenant-1", entryId: "entry-9", resolvedToState: "published" },
        adapter,
      ),
    ).toBe(1);
    expect(await unreadCount(reviewer, adapter)).toBe(0);
    expect(spies.count).toHaveBeenCalledTimes(2);

    // Add an ancient unread message and prune it
    rows.push({
      _id: "old-unread" as Message["_id"],
      tenantId: "tenant-1" as Message["tenantId"],
      recipientUserId: "u-rev",
      recipientRoleId: null,
      kind: "notification",
      subject: "Ancient",
      body: "Old",
      readAt: null,
      createdAt: "2020-01-01T00:00:00.000Z" as Message["createdAt"],
      updatedAt: "2020-01-01T00:00:00.000Z" as Message["updatedAt"],
    });
    clearUnreadCountCache(adapter);
    expect(await unreadCount(reviewer, adapter)).toBe(1);
    expect(spies.count).toHaveBeenCalledTimes(3);

    const pruned = await pruneMessages(
      { tenantId: "tenant-1", unreadRetentionDays: 30, now: Date.now() },
      adapter,
    );
    expect(pruned.deleted).toBe(1);
    expect(await unreadCount(reviewer, adapter)).toBe(0);
    expect(spies.count).toHaveBeenCalledTimes(4);

    // 15s TTL expiry triggers fresh query
    vi.advanceTimersByTime(15_001);
    expect(await unreadCount(reviewer, adapter)).toBe(0);
    expect(spies.count).toHaveBeenCalledTimes(5);
  });
});
