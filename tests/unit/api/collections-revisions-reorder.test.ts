/**
 * @file tests/unit/api/collections-revisions-reorder.test.ts
 * @description Collection revision-list access and reorder payload hardening:
 * revision lookups forward the caller roles and map "Entry not found" to 404,
 * and reorder enforcement covers RBAC, payload shape, forbidden prototype keys,
 * and non-finite values.
 *
 * Features:
 * - Revision listing forwards `{ tenantId, user, roles }` and returns 404 on missing entries
 * - Reorder requires an admin or `config:collectionbuilder`
 * - Reorder rejects arrays, forbidden keys, own prototype keys, and non-finite values
 * - Valid reorder sanitizes the payload before persistence
 *
 * Boundaries mocked: collection-order persistence.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMockRequestEvent } from "../utils/mock-event";
import type { LocalCMS } from "@src/services/sdk";

const mocks = vi.hoisted(() => ({
  setCollectionOrder: vi.fn(async () => undefined),
}));

vi.mock("@src/databases/db", () => ({
  dbAdapter: {
    crud: {
      findMany: vi.fn().mockResolvedValue({ success: true, data: [] }),
      findOne: vi.fn().mockResolvedValue({ success: true, data: null }),
    },
    auth: {
      getUserById: vi.fn().mockResolvedValue({ success: true, data: null }),
      validateSession: vi.fn().mockResolvedValue({ success: true, user: null }),
    },
    collection: { getModel: vi.fn().mockResolvedValue({}) },
  },
  getDbInitPromise: vi.fn().mockResolvedValue(undefined),
  getDb: vi.fn(),
  isDbConnected: vi.fn().mockReturnValue(true),
  getAuth: vi.fn().mockReturnValue({}),
  getPrivateEnv: vi.fn().mockReturnValue({}),
  loadPrivateConfig: vi.fn().mockReturnValue({}),
  getBootPhase: vi.fn().mockReturnValue("READY"),
}));

vi.mock("@src/content/index.server", () => ({
  contentSystem: {
    getCollections: vi.fn().mockResolvedValue([]),
    getCollection: vi.fn().mockResolvedValue(null),
  },
}));

vi.mock("@src/services/sdk/namespaces/collections/lazy-services", () => ({
  getWorkflowServiceLazy: vi.fn().mockResolvedValue({
    initializeWorkflow: vi.fn().mockResolvedValue(undefined),
    assertPublishAllowed: vi.fn().mockResolvedValue(undefined),
    getWorkflowForCollection: vi.fn().mockResolvedValue(null),
  }),
}));

vi.mock("@src/services/core/settings-service", () => ({
  getPrivateSettingSync: vi.fn().mockReturnValue(false),
  getPublicSettingSync: vi.fn().mockReturnValue(false),
  getUntypedSetting: vi.fn().mockResolvedValue(undefined),
  loadSettingsCache: vi.fn(async () => ({ public: {}, private: {} })),
  invalidateSettingsCache: vi.fn(),
}));

vi.mock("@utils/collection-order.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@utils/collection-order.server")>();
  return { ...actual, setCollectionOrder: mocks.setCollectionOrder };
});

import { handleCollectionsRoutes } from "@src/routes/api/[...path]/handlers/collections";

const TENANT = "t1" as never;
const ADMIN = { _id: "admin-1", email: "admin@test.dev", role: "admin", isAdmin: true };
const EDITOR = {
  _id: "editor-no-builder",
  email: "editor@test.dev",
  role: "editor",
  isAdmin: false,
};
const BUILDER = {
  _id: "builder-1",
  email: "builder@test.dev",
  role: "editor",
  isAdmin: false,
  permissions: ["config:collectionbuilder"],
};

function makeCms(getRevisions: ReturnType<typeof vi.fn>) {
  return { collections: { getRevisions } } as unknown as LocalCMS;
}

function reorderEvent(body: unknown, user: Record<string, unknown> = ADMIN, roles: unknown[] = []) {
  return createMockRequestEvent({
    method: "POST",
    path: "collections/reorder",
    body,
    user,
    roles: roles as Array<Record<string, unknown>>,
    tenantId: "t1",
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.setCollectionOrder.mockResolvedValue(undefined);
});

describe("collection revision listing", () => {
  it("forwards roles to the SDK and returns revision rows", async () => {
    const getRevisions = vi.fn().mockResolvedValue({
      success: true,
      data: [{ version: 2 }],
    });
    const roles = [{ _id: "editor", name: "Editor", permissions: ["collections:read"] }];
    const event = createMockRequestEvent({
      method: "GET",
      path: "collections/posts/entry-1/revisions",
      user: ADMIN,
      roles,
      tenantId: "t1",
    });

    const response = await handleCollectionsRoutes(event, makeCms(getRevisions), TENANT, [
      "collections",
      "posts",
      "entry-1",
      "revisions",
    ]);

    expect(response.status).toBe(200);
    expect(getRevisions).toHaveBeenCalledWith("posts", "entry-1", {
      tenantId: TENANT,
      user: ADMIN,
      roles,
    });
    expect(await response.json()).toMatchObject({ success: true, data: [{ version: 2 }] });
  });

  it("maps a missing entry revision result to 404 NOT_FOUND", async () => {
    const getRevisions = vi.fn().mockResolvedValue({
      success: false,
      error: { message: "Entry not found" },
    });
    const event = createMockRequestEvent({
      method: "GET",
      path: "collections/posts/revisions",
      user: ADMIN,
      tenantId: "t1",
    });

    await expect(
      handleCollectionsRoutes(event, makeCms(getRevisions), TENANT, [
        "collections",
        "posts",
        "revisions",
      ]),
    ).rejects.toMatchObject({ status: 404, code: "NOT_FOUND", message: "Entry not found" });
  });
});

describe("collection reorder hardening", () => {
  it("rejects callers without admin or collection-builder permission", async () => {
    await expect(
      handleCollectionsRoutes(
        reorderEvent({ order: { posts: 0 } }, EDITOR, [{ _id: "editor", permissions: [] }]),
        makeCms(vi.fn()),
        TENANT,
        ["collections", "reorder"],
      ),
    ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
    expect(mocks.setCollectionOrder).not.toHaveBeenCalled();
  });

  it("rejects a missing or array order payload", async () => {
    await expect(
      handleCollectionsRoutes(reorderEvent({ order: [] }), makeCms(vi.fn()), TENANT, [
        "collections",
        "reorder",
      ]),
    ).rejects.toMatchObject({ status: 400, code: "BAD_REQUEST" });

    await expect(
      handleCollectionsRoutes(reorderEvent({}), makeCms(vi.fn()), TENANT, [
        "collections",
        "reorder",
      ]),
    ).rejects.toMatchObject({ status: 400, code: "BAD_REQUEST" });
  });

  it("rejects forbidden prototype-pollution keys", async () => {
    await expect(
      handleCollectionsRoutes(
        reorderEvent({ order: { constructor: 0 } }),
        makeCms(vi.fn()),
        TENANT,
        ["collections", "reorder"],
      ),
    ).rejects.toMatchObject({ status: 400, code: "BAD_REQUEST" });

    const parsed = JSON.parse('{"__proto__": 1}') as Record<string, unknown>;
    await expect(
      handleCollectionsRoutes(reorderEvent({ order: parsed }), makeCms(vi.fn()), TENANT, [
        "collections",
        "reorder",
      ]),
    ).rejects.toMatchObject({ status: 400, code: "BAD_REQUEST" });
  });

  it("rejects own prototype keys hidden from Object.keys", async () => {
    const hidden = {};
    Object.defineProperty(hidden, "__proto__", { value: 1, enumerable: false });

    await expect(
      handleCollectionsRoutes(reorderEvent({ order: hidden }), makeCms(vi.fn()), TENANT, [
        "collections",
        "reorder",
      ]),
    ).rejects.toMatchObject({ status: 400, code: "BAD_REQUEST" });
    expect(mocks.setCollectionOrder).not.toHaveBeenCalled();
  });

  it("rejects non-finite or non-numeric order values", async () => {
    await expect(
      handleCollectionsRoutes(reorderEvent({ order: { posts: "1" } }), makeCms(vi.fn()), TENANT, [
        "collections",
        "reorder",
      ]),
    ).rejects.toMatchObject({ status: 400, code: "BAD_REQUEST" });

    await expect(
      handleCollectionsRoutes(
        reorderEvent({ order: { posts: Number.POSITIVE_INFINITY } }),
        makeCms(vi.fn()),
        TENANT,
        ["collections", "reorder"],
      ),
    ).rejects.toMatchObject({ status: 400, code: "BAD_REQUEST" });
  });

  it("persists a sanitized finite order for admins and builder-permitted users", async () => {
    const adminResponse = await handleCollectionsRoutes(
      reorderEvent({ order: { posts: 0, authors: 1 } }),
      makeCms(vi.fn()),
      TENANT,
      ["collections", "reorder"],
    );
    expect(adminResponse.status).toBe(200);
    expect(await adminResponse.json()).toMatchObject({
      success: true,
      data: { success: true, order: { posts: 0, authors: 1 } },
    });
    expect(mocks.setCollectionOrder).toHaveBeenLastCalledWith({ posts: 0, authors: 1 }, "t1");

    const builderResponse = await handleCollectionsRoutes(
      reorderEvent({ order: { posts: 2 } }, BUILDER, []),
      makeCms(vi.fn()),
      TENANT,
      ["collections", "reorder"],
    );
    expect(builderResponse.status).toBe(200);
    expect(mocks.setCollectionOrder).toHaveBeenLastCalledWith({ posts: 2 }, "t1");
  });
});
