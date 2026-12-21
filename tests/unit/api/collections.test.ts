/**
 * @file tests/unit/api/collections.test.ts
 * @description Whitebox unit tests for Collections API endpoints
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { createMockUser } from "../utils/mock-factories";

// Mock all dependencies
vi.mock("@src/databases/db", () => {
  const adapter = {
    crud: {
      findOne: vi.fn().mockResolvedValue({ success: true, data: null }),
      findMany: vi.fn().mockResolvedValue({ success: true, data: [] }),
      find: vi.fn().mockResolvedValue({ success: true, data: [] }),
      insert: vi.fn().mockResolvedValue({ success: true, data: {} }),
      insertMany: vi.fn().mockResolvedValue({ success: true, data: [] }),
      update: vi.fn().mockResolvedValue({ success: true, data: {} }),
      delete: vi.fn().mockResolvedValue({ success: true }),
      deleteMany: vi.fn().mockResolvedValue({ success: true, deletedCount: 0 }),
      updateMany: vi.fn().mockResolvedValue({ success: true, data: { modifiedCount: 0 } }),
      findByIds: vi.fn().mockResolvedValue({ success: true, data: [] }),
      count: vi.fn().mockResolvedValue({ success: true, data: 0 }),
      exists: vi.fn().mockResolvedValue({ success: true, data: false }),
    },
    auth: {
      getUserById: vi.fn().mockResolvedValue({ success: true, data: null }),
      getUserByEmail: vi.fn().mockResolvedValue({ success: true, data: null }),
      createUser: vi.fn().mockResolvedValue({ success: true, data: {} }),
      updateUser: vi.fn().mockResolvedValue({ success: true, data: {} }),
      updateUserAttributes: vi.fn().mockResolvedValue({ success: true, data: {} }),
      deleteUser: vi.fn().mockResolvedValue({ success: true }),
      getAllUsers: vi.fn().mockResolvedValue({ success: true, data: [] }),
      getUserCount: vi.fn().mockResolvedValue({ success: true, data: 0 }),
      validateSession: vi.fn().mockResolvedValue({ success: true, user: null }),
      createSession: vi.fn().mockResolvedValue({ success: true, data: {} }),
      deleteSession: vi.fn().mockResolvedValue({ success: true }),
      batchAction: vi.fn().mockResolvedValue({ success: true, data: { modifiedCount: 0 } }),
      getRoles: vi.fn().mockResolvedValue([]),
    },
    system: {
      tenants: {
        getById: () => Promise.resolve({ success: true, data: {} }),
        list: () => Promise.resolve({ success: true, data: [] }),
        create: () => Promise.resolve({ success: true, data: {} }),
        update: () => Promise.resolve({ success: true, data: {} }),
        delete: () => Promise.resolve({ success: true }),
      },
      preferences: {
        get: () => Promise.resolve({ success: true, data: null }),
        set: () => Promise.resolve({ success: true }),
        getAll: () => Promise.resolve({ success: true, data: {} }),
        getMany: () => Promise.resolve({ success: true, data: {} }),
      },
      widgets: {
        getActiveWidgets: () => Promise.resolve({ success: true, data: [] }),
        activate: () => Promise.resolve({ success: true }),
        deactivate: () => Promise.resolve({ success: true }),
        findAll: () => Promise.resolve({ success: true, data: [] }),
      },
    },
    collection: {
      getModel: () => Promise.resolve({ name: "collection_test" }),
      createModel: () => Promise.resolve({ success: true }),
      listSchemas: () => Promise.resolve({ success: true, data: [] }),
    },
    batch: {
      bulkDelete: vi.fn().mockResolvedValue({ success: true, deletedCount: 2 }),
      bulkUpdate: vi.fn().mockResolvedValue({ success: true, data: [] }),
      bulkInsert: vi.fn().mockResolvedValue({ success: true, data: [{ _id: "clone-1" }] }),
    },
    media: {},
    widgets: {},
    content: {
      nodes: {
        bulkUpdate: () => Promise.resolve({ success: true, data: [] }),
      },
    },
    type: "sqlite",
    isConnected: () => true,
    ping: () => Promise.resolve(true),
    transaction: async (fn: any) => fn({}),
    connected: true,
  };

  adapter.crud.findMany = vi.fn().mockResolvedValue({ success: true, data: [] });
  adapter.crud.findOne = vi.fn().mockResolvedValue({ success: true, data: {} });
  adapter.crud.insert = vi.fn().mockResolvedValue({ success: true, data: { _id: "new-id" } });
  adapter.crud.update = vi.fn().mockResolvedValue({ success: true, data: { _id: "updated-id" } });
  adapter.crud.delete = vi.fn().mockResolvedValue({ success: true });

  return {
    dbAdapter: adapter,
    getDbInitPromise: vi.fn().mockResolvedValue(undefined),
    isDbConnected: vi.fn().mockReturnValue(true),
    getDb: vi.fn().mockReturnValue(adapter),
  };
});

import { _handler as dispatcher } from "../../../src/routes/api/[...path]/+server";
import { dbAdapter as mockDbAdapter } from "@src/databases/db";
import { LocalCMS } from "@src/services/sdk";
import { MAX_PAGE_SIZE } from "@utils/api-params";
// ... in beforeEach, ensure event.locals.dbAdapter = mockDbAdapter;

vi.mock("@src/content/index.server", () => ({
  contentSystem: {
    getCollections: vi.fn(),
    getCollection: vi.fn(),
  },
}));

vi.mock("@utils/tenant", () => ({
  getTenantIdFromHostname: vi.fn().mockReturnValue(null),
}));

vi.mock("@utils/tenant-isolation.server", () => ({
  isMultiTenantEnabled: vi.fn().mockReturnValue(false),
  resetMultiTenantCache: vi.fn(),
}));

vi.mock("@src/services/token/engine", () => ({
  replaceTokens: vi.fn().mockImplementation((text) => Promise.resolve(text)),
}));

vi.mock("@src/services/background/pub-sub", () => ({
  pubSub: {
    publish: vi.fn(),
  },
}));

vi.mock("@utils/api-handler", () => ({
  apiHandler: (fn: any) => fn,
}));

vi.mock("@src/routes/api/collections/modify-request", () => ({
  modifyRequest: vi.fn().mockResolvedValue(undefined),
}));

import { createMockRequestEvent } from "../utils/mock-event";

// apiHandler is mocked to unwrap — AppError throws instead of becoming Response.
const dispatch = (event: any) => dispatcher(event);

describe("Collections API Unit Tests", () => {
  let mockContentSystem: any;
  let mockIsMultiTenantEnabled: any;

  beforeEach(async () => {
    vi.resetAllMocks();
    vi.clearAllMocks();

    const contentModule = await import("@src/content/index.server");
    mockContentSystem = contentModule.contentSystem;

    // Manually inject mocks into the hoist
    (mockDbAdapter as any).crud.insert = vi
      .fn()
      .mockResolvedValue({ success: true, data: { _id: "new-id" } });
    (mockDbAdapter as any).crud.update = vi
      .fn()
      .mockResolvedValue({ success: true, data: { _id: "updated-id" } });
    (mockDbAdapter as any).crud.delete = vi.fn().mockResolvedValue({ success: true });

    const tenantModule = await import("@utils/tenant-isolation.server");
    mockIsMultiTenantEnabled = tenantModule.isMultiTenantEnabled;
  });

  function event(
    method: string,
    path: string,
    body: any = {},
    user: any = createMockUser({ _id: "user-123", email: "test@example.com" }),
    tenantId: string | null = "t1",
    headers?: Record<string, string>,
  ) {
    return createMockRequestEvent({
      method,
      path,
      body,
      user: user === null ? null : { ...user, isAdmin: user?.isAdmin ?? true },
      tenantId,
      headers,
      roles:
        user === null
          ? []
          : [
              {
                _id: "admin",
                name: "Administrator",
                isAdmin: true,
                permissions: [],
              },
            ],
      dbAdapter: mockDbAdapter,
    });
  }

  describe("GET /api/collections - List Collections", () => {
    it("should return list of collections", async () => {
      mockContentSystem.getCollections.mockResolvedValue([{ _id: "col-1", name: "posts" }]);
      const response = await dispatch(event("GET", "collections"));
      const data = await response!.json();
      expect(data.success).toBe(true);
      expect(Array.isArray(data.data)).toBe(true);
      expect(data.data[0].name).toBe("posts");
    });

    it("should throw TENANT_MISSING in multi-tenant mode without tenantId", async () => {
      mockIsMultiTenantEnabled.mockReturnValue(true);
      await expect(dispatch(event("GET", "collections", {}, { _id: "u1" }, null))).rejects.toThrow(
        "Tenant ID required",
      );
    });
  });

  describe("POST /api/collections/[collectionId] - Create Entry", () => {
    it("should reject if user is not authenticated", async () => {
      await expect(dispatch(event("POST", "collections/col-1", {}, null))).rejects.toThrow(
        "Authentication required",
      );
    });

    it("rejects a non-object JSON body with 400 (API-01)", async () => {
      mockContentSystem.getCollection.mockResolvedValue({
        _id: "col-1",
        name: "posts",
        fields: [],
      });

      for (const body of ["QA", [], 42]) {
        await expect(dispatch(event("POST", "collections/col-1", body))).rejects.toMatchObject({
          status: 400,
          code: "BAD_REQUEST",
        });
      }

      // `null` is normalized to `{}` by the mock-event helper, so force it here.
      const nullEvent = event("POST", "collections/col-1", { title: "x" });
      (nullEvent.request as unknown as { json: () => Promise<null> }).json = async () => null;
      await expect(dispatch(nullEvent)).rejects.toMatchObject({ status: 400 });
    });

    it("answers 400 (not 500) for a body that is not valid JSON (API-01)", async () => {
      mockContentSystem.getCollection.mockResolvedValue({
        _id: "col-1",
        name: "posts",
        fields: [],
      });
      const invalidJsonEvent = event("POST", "collections/col-1", { title: "x" });
      (invalidJsonEvent.request as unknown as { json: () => Promise<unknown> }).json = async () => {
        throw new SyntaxError("Unexpected token b in JSON at position 0");
      };

      await expect(dispatch(invalidJsonEvent)).rejects.toMatchObject({
        status: 400,
        code: "BAD_REQUEST",
      });
    });

    it("rejects a create missing a required field (API-03)", async () => {
      mockContentSystem.getCollection.mockResolvedValue({
        _id: "col-required",
        name: "required",
        fields: [{ db_fieldName: "title", widget: { Name: "Input" }, required: true }],
      });

      await expect(dispatch(event("POST", "collections/col-required", {}))).rejects.toMatchObject({
        status: 400,
        code: "FIELD_VALIDATION_ERROR",
      });
    });

    it("answers 409 for a duplicate-key insert instead of 201 (API-02)", async () => {
      mockContentSystem.getCollection.mockResolvedValue({
        _id: "col-1",
        name: "posts",
        fields: [],
      });
      (mockDbAdapter as any).crud.insert.mockResolvedValue({
        success: false,
        message: "UNIQUE constraint failed: posts._id",
        error: { code: "INSERT_FAILED", message: "UNIQUE constraint failed: posts._id" },
      });
      await expect(
        dispatch(event("POST", "collections/col-1", { _id: "dup-id", title: "x" })),
      ).rejects.toMatchObject({ status: 409 });
    });

    it("answers 422 for a value-too-long insert instead of 201 (API-02)", async () => {
      mockContentSystem.getCollection.mockResolvedValue({
        _id: "col-1",
        name: "posts",
        fields: [],
      });
      (mockDbAdapter as any).crud.insert.mockResolvedValue({
        success: false,
        message: "value too long for type character varying(255)",
        error: {
          code: "VALUE_TOO_LONG",
          message: "value too long for type character varying(255)",
        },
      });
      await expect(
        dispatch(event("POST", "collections/col-1", { slug: "x".repeat(300) })),
      ).rejects.toMatchObject({ status: 422 });
    });
  });

  describe("PATCH /api/collections/[collectionId]/[entryId] - Update Entry", () => {
    it("should update an entry successfully (minimal ack is the default)", async () => {
      mockContentSystem.getCollection.mockResolvedValue({
        _id: "col-1",
        name: "posts",
        fields: [],
      });
      (mockDbAdapter as any).crud.update.mockResolvedValue({
        success: true,
        data: { _id: "updated-id" },
      });
      const response = await dispatch(
        event("PATCH", "collections/col-1/entry-1", { title: "Updated" }),
      );
      const data = await response!.json();
      expect(data.success).toBe(true);
      // Minimal is the API default: a status-only ack echoing the entry id.
      expect(data.data._id).toBe("entry-1");
    });

    it("returns the full representation when the caller opts in", async () => {
      mockContentSystem.getCollection.mockResolvedValue({
        _id: "col-1",
        name: "posts",
        fields: [],
      });
      (mockDbAdapter as any).crud.update.mockResolvedValue({
        success: true,
        data: { _id: "updated-id", title: "Updated" },
      });
      const response = await dispatch(
        event("PATCH", "collections/col-1/entry-1", { title: "Updated" }, undefined, "t1", {
          prefer: "return=representation",
        }),
      );
      const data = await response!.json();
      expect(data.success).toBe(true);
      expect(data.data._id).toBe("updated-id");
      expect(data.data.title).toBe("Updated");
    });

    it("rejects a non-object (array/string) body with 400 (API-01)", async () => {
      mockContentSystem.getCollection.mockResolvedValue({
        _id: "col-1",
        name: "posts",
        fields: [],
      });

      for (const body of [[1, 2], "QA", 42]) {
        await expect(
          dispatch(event("PATCH", "collections/col-1/entry-1", body)),
        ).rejects.toMatchObject({ status: 400, code: "BAD_REQUEST" });
      }
    });
  });

  describe("DELETE /api/collections/[collectionId]/[entryId] - Delete Entry", () => {
    it("should delete an entry successfully", async () => {
      mockContentSystem.getCollection.mockResolvedValue({
        _id: "col-1",
        name: "posts",
        fields: [],
      });
      const response = await dispatch(event("DELETE", "collections/col-1/entry-1"));
      const data = await response!.json();
      expect(data.success).toBe(true);
    });
  });

  describe("POST /api/collections/[collectionId]/batch", () => {
    const postsSchema = {
      _id: "col-1",
      name: "posts",
      fields: [{ name: "title", type: "text" }],
    };

    beforeEach(() => {
      mockContentSystem.getCollection.mockResolvedValue(postsSchema);
      (mockDbAdapter as any).batch.bulkDelete = vi
        .fn()
        .mockResolvedValue({ success: true, deletedCount: 2 });
      (mockDbAdapter as any).batch.bulkUpdate = vi
        .fn()
        .mockResolvedValue({ success: true, data: [] });
      (mockDbAdapter as any).batch.bulkInsert = vi
        .fn()
        .mockResolvedValue({ success: true, data: [{ _id: "clone-1" }] });
      (mockDbAdapter as any).crud.insert = vi
        .fn()
        .mockResolvedValue({ success: true, data: { _id: "should-not-create" } });
      (mockDbAdapter as any).crud.deleteMany = vi
        .fn()
        .mockResolvedValue({ success: true, data: { deletedCount: 2 } });
      (mockDbAdapter as any).crud.updateMany = vi
        .fn()
        .mockResolvedValue({ success: true, data: { modifiedCount: 2 } });
      (mockDbAdapter as any).crud.findByIds = vi
        .fn()
        .mockResolvedValue({ success: true, data: [] });
    });

    it("moves selected ids to the Trash instead of creating a new entry", async () => {
      const response = await dispatch(
        event("POST", "collections/col-1/batch", {
          action: "delete",
          entryIds: ["e1", "e2"],
        }),
      );
      const data = await response!.json();
      expect(data.success).toBe(true);
      expect((mockDbAdapter as any).crud.deleteMany).toHaveBeenCalledTimes(1);
      // BUG M5: a plain delete soft-deletes (isDeleted) so /config/trash receives the rows.
      expect((mockDbAdapter as any).crud.deleteMany).toHaveBeenCalledWith(
        expect.any(String),
        { _id: { $in: ["e1", "e2"] } },
        expect.objectContaining({ permanent: false }),
      );
      expect((mockDbAdapter as any).crud.insert).not.toHaveBeenCalled();
    });

    it("deletes permanently only when the batch request asks for it", async () => {
      const response = await dispatch(
        event("POST", "collections/col-1/batch", {
          action: "delete",
          entryIds: ["e1", "e2"],
          permanent: true,
        }),
      );
      const data = await response!.json();
      expect(data.success).toBe(true);
      expect((mockDbAdapter as any).crud.deleteMany).toHaveBeenCalledWith(
        expect.any(String),
        { _id: { $in: ["e1", "e2"] } },
        expect.objectContaining({ permanent: true }),
      );
    });

    it("refuses a permanent delete for a non-admin even with content:delete (API-04)", async () => {
      const editor = {
        _id: "editor-1",
        email: "editor@example.com",
        role: "editor",
        isAdmin: false,
        permissions: ["content:delete", "collections:write"],
      };
      await expect(
        dispatch(
          event(
            "POST",
            "collections/col-1/batch",
            { action: "delete", entryIds: ["e1"], permanent: true },
            editor,
          ),
        ),
      ).rejects.toMatchObject({ status: 403 });
      expect((mockDbAdapter as any).crud.deleteMany).not.toHaveBeenCalled();
    });

    it("bulk-updates status for all entryIds in a single query", async () => {
      const response = await dispatch(
        event("POST", "collections/col-1/batch", {
          action: "status",
          entryIds: ["e1", "e2"],
          status: "publish",
        }),
      );
      const data = await response!.json();
      expect(data.success).toBe(true);
      expect((mockDbAdapter as any).crud.updateMany).toHaveBeenCalledTimes(1);
      expect((mockDbAdapter as any).crud.updateMany).toHaveBeenCalledWith(
        expect.any(String),
        { _id: { $in: ["e1", "e2"] } },
        expect.objectContaining({ status: "publish" }),
        expect.anything(),
      );
      expect((mockDbAdapter as any).batch.bulkUpdate).not.toHaveBeenCalled();
      expect((mockDbAdapter as any).crud.insert).not.toHaveBeenCalled();
    });

    it("rejects unknown batch actions without creating", async () => {
      await expect(
        dispatch(event("POST", "collections/col-1/batch", { action: "explode", entryIds: ["e1"] })),
      ).rejects.toThrow(/Unsupported batch action/);
      expect((mockDbAdapter as any).crud.insert).not.toHaveBeenCalled();
    });

    it("schedules by writing status + _scheduled in one updateMany", async () => {
      const when = Date.now() + 86_400_000;
      const response = await dispatch(
        event("POST", "collections/col-1/batch", {
          action: "status",
          entryIds: ["e1", "e2"],
          status: "draft",
          _scheduled: when,
        }),
      );
      const data = await response!.json();
      expect(data.success).toBe(true);
      expect((mockDbAdapter as any).crud.updateMany).toHaveBeenCalledWith(
        expect.any(String),
        { _id: { $in: ["e1", "e2"] } },
        expect.objectContaining({ status: "draft", _scheduled: when }),
        expect.anything(),
      );
      expect((mockDbAdapter as any).crud.insert).not.toHaveBeenCalled();
    });

    it("clones by ids via findByIds + bulkInsert, never create", async () => {
      (mockDbAdapter as any).crud.findByIds = vi.fn().mockResolvedValue({
        success: true,
        data: [{ _id: "e1", title: "Home", status: "publish" }],
      });
      const response = await dispatch(
        event("POST", "collections/col-1/batch", {
          action: "clone",
          entryIds: ["e1"],
        }),
      );
      const data = await response!.json();
      expect(data.success).toBe(true);
      expect((mockDbAdapter as any).crud.findByIds).toHaveBeenCalled();
      expect((mockDbAdapter as any).batch.bulkInsert).toHaveBeenCalled();
      expect((mockDbAdapter as any).crud.insert).not.toHaveBeenCalled();
    });
  });

  describe("PUT /api/collections/[collectionId]/[entryId] - Update alias", () => {
    it("accepts PUT as an alias for PATCH", async () => {
      mockContentSystem.getCollection.mockResolvedValue({
        _id: "col-1",
        name: "posts",
        fields: [{ name: "title", type: "text" }],
      });
      (mockDbAdapter as any).crud.update.mockResolvedValue({
        success: true,
        data: { _id: "updated-id" },
      });
      const response = await dispatch(
        event("PUT", "collections/col-1/entry-1", { title: "Updated via PUT" }),
      );
      const data = await response!.json();
      expect(data.success).toBe(true);
    });
  });

  // The SDK funnel both REST (handleCollectionFind) and GraphQL (resolvers +
  // fast path) go through: a client-supplied `limit` is clamped, never rejected.
  describe("Page-size ceiling (MAX_PAGE_SIZE)", () => {
    const capContentSystem = {
      getCollection: vi.fn((id: string) => ({
        _id: id,
        name: id,
        fields: [{ name: "title", type: "text" }],
      })),
      getCollections: vi.fn(() => []),
    };

    function capAdapter() {
      return {
        crud: { findMany: vi.fn().mockResolvedValue({ success: true, data: [] }) },
        auth: { user: {}, session: {}, token: {} },
        media: {},
        settings: {},
        collection: { getModel: vi.fn().mockResolvedValue({}) },
        system: { preferences: {} },
        content: { nodes: {} },
        isConnected: vi.fn(() => true),
      };
    }

    async function findWithLimit(limit?: number) {
      const adapter = capAdapter();
      const cms = new LocalCMS(adapter as any, capContentSystem);
      await cms.collections.find("cap-col", {
        tenantId: "cap-tenant",
        user: { _id: "u1", role: "admin", isAdmin: true },
        bypassCache: true,
        ...(limit === undefined ? {} : { limit }),
      });
      return adapter.crud.findMany;
    }

    it("caps an over-cap limit instead of rejecting it", async () => {
      const findMany = await findWithLimit(100_000_000);
      expect(findMany).toHaveBeenCalledTimes(1);
      expect(findMany.mock.calls[0][2]).toMatchObject({ limit: MAX_PAGE_SIZE });
    });

    it("leaves a normal limit untouched", async () => {
      const findMany = await findWithLimit(25);
      expect(findMany.mock.calls[0][2]).toMatchObject({ limit: 25 });
    });

    it("keeps the default page size when no limit is supplied", async () => {
      const findMany = await findWithLimit();
      expect(findMany.mock.calls[0][2]).toMatchObject({ limit: 50 });
    });

    it("falls back to the default for a non-positive limit", async () => {
      const findMany = await findWithLimit(0);
      expect(findMany.mock.calls[0][2]).toMatchObject({ limit: 50 });
    });
  });

  describe("PATCH /api/collections/[collectionId]/[entryId]/status - Unpublish permission (API-04)", () => {
    it("rejects unpublish when user lacks content:publish permission", async () => {
      const { handleCollectionStatusUpdate } =
        await import("@src/routes/api/[...path]/handlers/collections");
      const editorEvent = {
        ...event("PATCH", "collections/col-1/entry-1/status", { status: "unpublish" }),
        locals: {
          user: {
            _id: "editor-1",
            role: "editor",
            isAdmin: false,
            permissions: ["collections:write"],
          },
          isAdmin: false,
          roles: [{ _id: "editor", name: "Editor", permissions: ["collections:write"] }],
          tenantId: "default",
        },
      };
      await expect(
        handleCollectionStatusUpdate(
          editorEvent as any,
          {} as any,
          "default" as unknown as Parameters<typeof handleCollectionStatusUpdate>[2],
          editorEvent.locals.user as any,
          "col-1",
          "entry-1",
        ),
      ).rejects.toMatchObject({ status: 403 });
    });

    it("rejects unpublished when user lacks content:publish permission", async () => {
      const { handleCollectionStatusUpdate } =
        await import("@src/routes/api/[...path]/handlers/collections");
      const editorEvent = {
        ...event("PATCH", "collections/col-1/entry-1/status", { status: "unpublished" }),
        locals: {
          user: {
            _id: "editor-1",
            role: "editor",
            isAdmin: false,
            permissions: ["collections:write"],
          },
          isAdmin: false,
          roles: [{ _id: "editor", name: "Editor", permissions: ["collections:write"] }],
          tenantId: "default",
        },
      };
      await expect(
        handleCollectionStatusUpdate(
          editorEvent as any,
          {} as any,
          "default" as unknown as Parameters<typeof handleCollectionStatusUpdate>[2],
          editorEvent.locals.user as any,
          "col-1",
          "entry-1",
        ),
      ).rejects.toMatchObject({ status: 403 });
    });

    it("rejects draft when the target entry is live and the user lacks content:publish", async () => {
      const { handleCollectionStatusUpdate } =
        await import("@src/routes/api/[...path]/handlers/collections");
      const findByIds = vi
        .fn()
        .mockResolvedValue({ success: true, data: [{ _id: "entry-1", status: "publish" }] });
      const update = vi.fn();
      const editorEvent = {
        ...event("PATCH", "collections/col-1/entry-1/status", { status: "draft" }),
        locals: {
          user: {
            _id: "editor-1",
            role: "editor",
            isAdmin: false,
            permissions: ["collections:write"],
          },
          isAdmin: false,
          roles: [{ _id: "editor", name: "Editor", permissions: ["collections:write"] }],
          tenantId: "default",
        },
      };

      await expect(
        handleCollectionStatusUpdate(
          editorEvent as any,
          { collections: { findByIds, update } } as any,
          "default" as unknown as Parameters<typeof handleCollectionStatusUpdate>[2],
          editorEvent.locals.user as any,
          "col-1",
          "entry-1",
        ),
      ).rejects.toMatchObject({ status: 403 });
      expect(findByIds).toHaveBeenCalledWith("col-1", ["entry-1"], { tenantId: "default" });
      expect(update).not.toHaveBeenCalled();
    });

    it("allows draft for a non-live entry without content:publish", async () => {
      const { handleCollectionStatusUpdate } =
        await import("@src/routes/api/[...path]/handlers/collections");
      const findByIds = vi
        .fn()
        .mockResolvedValue({ success: true, data: [{ _id: "entry-1", status: "draft" }] });
      const update = vi
        .fn()
        .mockResolvedValue({ success: true, data: { _id: "entry-1", status: "draft" } });
      const editorEvent = {
        ...event("PATCH", "collections/col-1/entry-1/status", { status: "draft" }),
        locals: {
          user: {
            _id: "editor-1",
            role: "editor",
            isAdmin: false,
            permissions: ["collections:write"],
          },
          isAdmin: false,
          roles: [{ _id: "editor", name: "Editor", permissions: ["collections:write"] }],
          tenantId: "default",
        },
      };

      await expect(
        handleCollectionStatusUpdate(
          editorEvent as any,
          { collections: { findByIds, update } } as any,
          "default" as unknown as Parameters<typeof handleCollectionStatusUpdate>[2],
          editorEvent.locals.user as any,
          "col-1",
          "entry-1",
        ),
      ).resolves.toBeDefined();
      expect(update).toHaveBeenCalledOnce();
    });
  });

  describe("Missing entry answers 404 (API-11)", () => {
    it("GET returns 404 when the entry does not exist", async () => {
      const { handleCollectionEntry } =
        await import("@src/routes/api/[...path]/handlers/collections");
      const cms = {
        collections: { findById: vi.fn().mockResolvedValue({ success: true, data: null }) },
      };
      await expect(
        handleCollectionEntry(
          event("GET", "collections/col-1/entry-1") as any,
          cms as any,
          "t1" as any,
          createMockUser({ _id: "user-123" }) as any,
          "col-1",
          "entry-1",
        ),
      ).rejects.toMatchObject({ status: 404, code: "NOT_FOUND" });
    });

    it("PATCH returns 404 when no row was updated", async () => {
      const { handleCollectionUpdate } =
        await import("@src/routes/api/[...path]/handlers/collections");
      const cms = {
        collections: {
          update: vi.fn().mockResolvedValue({
            success: false,
            message: "Record entry-1 not found in posts",
            error: { code: "UPDATE_FAILED", message: "Record entry-1 not found in posts" },
          }),
        },
      };
      await expect(
        handleCollectionUpdate(
          event("PATCH", "collections/col-1/entry-1", { title: "x" }) as any,
          cms as any,
          "t1" as any,
          createMockUser({ _id: "user-123" }) as any,
          "col-1",
          "entry-1",
        ),
      ).rejects.toMatchObject({ status: 404 });
    });

    it("DELETE returns 404 when no row was deleted", async () => {
      const { handleCollectionDelete } =
        await import("@src/routes/api/[...path]/handlers/collections");
      const cms = {
        collections: {
          delete: vi.fn().mockResolvedValue({
            success: false,
            message: "Record entry-1 not found",
            error: { code: "DELETE_FAILED", message: "Record entry-1 not found" },
          }),
        },
      };
      await expect(
        handleCollectionDelete(
          event("DELETE", "collections/col-1/entry-1") as any,
          cms as any,
          "t1" as any,
          createMockUser({ _id: "user-123" }) as any,
          new URL("http://localhost/api/collections/col-1/entry-1"),
          "col-1",
          "entry-1",
        ),
      ).rejects.toMatchObject({ status: 404 });
    });
  });

  describe("List pagination forwards page + includeCount (API-10)", () => {
    it("passes page, includeCount and the derived offset to the SDK find", async () => {
      const { handleCollectionFind } =
        await import("@src/routes/api/[...path]/handlers/collections");
      const find = vi.fn().mockResolvedValue({
        success: true,
        data: [],
        pagination: { totalItems: 42, pagesCount: 5, currentPage: 2, pageSize: 10 },
      });
      const cms = { collections: { find, count: vi.fn(), findStreaming: vi.fn() } };
      const ev = createMockRequestEvent({
        method: "GET",
        path: "collections/posts?page=2&limit=10&includeCount=true",
        user: createMockUser({ _id: "user-123", email: "test@example.com" }),
        tenantId: "t1",
      });
      await handleCollectionFind(
        ev as any,
        cms as any,
        "t1" as any,
        createMockUser({ _id: "user-123" }) as any,
        "posts",
        ev.url,
      );
      expect(find).toHaveBeenCalledWith(
        "posts",
        expect.objectContaining({ page: 2, includeCount: true, offset: 10 }),
      );
    });
  });

  describe("Read locale selector (optional ?locale=)", () => {
    it("forwards a valid locale as the SDK language option instead of the stream lane", async () => {
      const { handleCollectionFind } =
        await import("@src/routes/api/[...path]/handlers/collections");
      const find = vi.fn().mockResolvedValue({ success: true, data: [] });
      const findStreaming = vi.fn();
      const cms = { collections: { find, count: vi.fn(), findStreaming } };
      const user = createMockUser({ _id: "user-123", email: "test@example.com" });
      const ev = createMockRequestEvent({
        method: "GET",
        path: "collections/posts?limit=3&stream=true&locale=de",
        user,
        tenantId: "t1",
      });

      await handleCollectionFind(ev as any, cms as any, "t1" as any, user as any, "posts", ev.url);

      expect(find).toHaveBeenCalledWith(
        "posts",
        expect.objectContaining({ limit: 3, language: "de" }),
      );
      expect(findStreaming).not.toHaveBeenCalled();
    });

    it("normalizes a regional locale tag", async () => {
      const { handleCollectionFind } =
        await import("@src/routes/api/[...path]/handlers/collections");
      const find = vi.fn().mockResolvedValue({ success: true, data: [] });
      const cms = { collections: { find, count: vi.fn(), findStreaming: vi.fn() } };
      const user = createMockUser({ _id: "user-123" });
      const ev = createMockRequestEvent({
        method: "GET",
        path: "collections/posts?locale=de-DE",
        user,
        tenantId: "t1",
      });

      await handleCollectionFind(ev as any, cms as any, "t1" as any, user as any, "posts", ev.url);

      expect(find).toHaveBeenCalledWith("posts", expect.objectContaining({ language: "de-de" }));
    });

    it("rejects malformed locale values with a 400 before touching the SDK", async () => {
      const { handleCollectionFind } =
        await import("@src/routes/api/[...path]/handlers/collections");
      const find = vi.fn();
      const cms = { collections: { find, count: vi.fn(), findStreaming: vi.fn() } };
      const user = createMockUser({ _id: "user-123" });
      const ev = createMockRequestEvent({
        method: "GET",
        path: "collections/posts?locale=de_DE!",
        user,
        tenantId: "t1",
      });

      await expect(
        handleCollectionFind(ev as any, cms as any, "t1" as any, user as any, "posts", ev.url),
      ).rejects.toMatchObject({ status: 400, code: "INVALID_LOCALE" });
      expect(find).not.toHaveBeenCalled();
    });
  });
});
