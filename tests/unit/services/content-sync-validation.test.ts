/**
 * @file tests/unit/services/content-sync-validation.test.ts
 * @description Unit tests for ContentSyncService collection validation parity and HTTP error mapping.
 *
 * Features:
 * - Verifies createChannel() rejects forbidden/system collections before inserting
 * - Verifies case-insensitive matching on forbidden collection names
 * - Verifies updateChannel() enforces the same validation rule before updating
 * - Verifies safe content collections are accepted by both createChannel() and updateChannel()
 * - Verifies POST /api/content-sync/channels returns 400 INVALID_COLLECTION instead of 500
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestEvent } from "@sveltejs/kit";
import type { DatabaseId } from "@src/content/types";
import type { LocalCMS } from "@src/services/sdk";

const mockCrud = vi.hoisted(() => ({
  insert: vi.fn(),
  update: vi.fn(),
  findOne: vi.fn(),
}));

vi.mock("@src/databases/db", () => ({
  dbAdapter: {
    crud: mockCrud,
  },
}));

vi.mock("@src/services/background/jobs/job-queue-service", () => ({
  jobQueue: {
    registerHandler: vi.fn(),
  },
}));

vi.mock("@src/databases/auth/system-admin", () => ({
  evaluateSystemAdmin: vi.fn(() => ({ isSystemAdmin: true })),
}));

import { contentSyncService } from "@src/services/core/content-sync-service";
import { handleContentSyncRoutes } from "@src/routes/api/[...path]/handlers/content-sync";

const BASE_CHANNEL_OPTIONS = {
  label: "Staging to Prod",
  source: { tenantId: "tenant-a", label: "staging" },
  target: { tenantId: "tenant-a", label: "production" },
};

const FORBIDDEN_COLLECTION_CASES = [
  "users",
  "sessions",
  "auth_users",
  "auth_sessions",
  "auth_api_keys",
  "system_settings",
  "system_preferences",
  "audit_logs",
  "AUTH_USERS",
] as const;

describe("ContentSyncService collection validation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCrud.insert.mockResolvedValue({ success: true, data: { _id: "row-1" } });
    mockCrud.update.mockResolvedValue({ success: true, data: { _id: "row-1" } });
    mockCrud.findOne.mockResolvedValue({
      success: true,
      data: {
        _id: "row-1",
        channelId: "sync_existing",
        ...BASE_CHANNEL_OPTIONS,
        collections: ["articles"],
        direction: "push",
        enabled: false,
        anonymizeOnPull: true,
        conflictStrategy: "skip",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    });
  });

  it.each(FORBIDDEN_COLLECTION_CASES)(
    "createChannel() rejects forbidden collection %s without inserting",
    async (forbiddenCollection) => {
      await expect(
        contentSyncService.createChannel({
          ...BASE_CHANNEL_OPTIONS,
          collections: ["articles", forbiddenCollection],
        }),
      ).rejects.toThrow(/sensitive system collection/i);

      expect(mockCrud.insert).not.toHaveBeenCalled();
    },
  );

  it("createChannel() accepts safe content collections", async () => {
    const channel = await contentSyncService.createChannel({
      ...BASE_CHANNEL_OPTIONS,
      collections: ["articles", "collection_pages"],
    });

    expect(channel.channelId).toMatch(/^sync_/);
    expect(channel.collections).toEqual(["articles", "collection_pages"]);
    expect(channel.enabled).toBe(false);
    expect(mockCrud.insert).toHaveBeenCalledOnce();
  });

  it.each(FORBIDDEN_COLLECTION_CASES)(
    "updateChannel() matches createChannel() parity and rejects %s without updating",
    async (forbiddenCollection) => {
      await expect(
        contentSyncService.updateChannel("sync_existing", {
          collections: [forbiddenCollection],
        }),
      ).rejects.toThrow(/sensitive system collection/i);

      expect(mockCrud.update).not.toHaveBeenCalled();
    },
  );

  it("updateChannel() accepts safe content collections", async () => {
    const updated = await contentSyncService.updateChannel("sync_existing", {
      collections: ["blog_posts"],
    });

    expect(updated.collections).toEqual(["blog_posts"]);
    expect(mockCrud.update).toHaveBeenCalledOnce();
  });

  it("POST /api/content-sync/channels returns 400 INVALID_COLLECTION for forbidden collections", async () => {
    const event = {
      request: new Request("https://cms.example.com/api/content-sync/channels", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...BASE_CHANNEL_OPTIONS,
          collections: ["auth_users"],
        }),
      }),
      locals: {
        user: { _id: "admin-1", isAdmin: true },
        roles: [{ _id: "admin", isAdmin: true }],
      },
      url: new URL("https://cms.example.com/api/content-sync/channels"),
    } as unknown as RequestEvent;

    const response = await handleContentSyncRoutes(
      event,
      {} as LocalCMS,
      "tenant-a" as DatabaseId,
      ["content-sync", "channels"],
    );

    expect(response.status).toBe(400);
    const payload = (await response.json()) as {
      success: boolean;
      message?: string;
      error?: { code?: string; status?: number };
    };
    expect(payload.success).toBe(false);
    expect(payload.error?.code).toBe("INVALID_COLLECTION");
    expect(payload.error?.status).toBe(400);
    expect(payload.message).toMatch(/sensitive system collection/i);
    expect(mockCrud.insert).not.toHaveBeenCalled();
  });
});
