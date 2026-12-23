/**
 * @file tests/unit/api/dispatcher-security-matrix.test.ts
 * @description Real catch-all dispatcher security matrix:
 * - fail-closed unmapped namespaces
 * - RBAC on hot namespaces (collections write, media delete-ish via write)
 * - multi-tenant isolation gates
 *
 * Uses invokeApi / createMockRequestEvent — keeps apiHandler real so AppError → Response.
 */

import { describe, it, vi, beforeEach } from "vitest";
import { expectApi } from "../utils/mock-event";
import { runRbacMatrix } from "../utils/rbac-matrix";
import { createMockUser, createDbAdapterStub } from "../utils/mock-factories";
import { aiService } from "@src/services/core/ai-service";

vi.mock("@src/databases/db", () => ({
  dbAdapter: {
    crud: {
      findMany: vi.fn().mockResolvedValue({ success: true, data: [] }),
      findOne: vi.fn().mockResolvedValue({ success: true, data: null }),
      insert: vi.fn().mockResolvedValue({ success: true, data: {} }),
      update: vi.fn().mockResolvedValue({ success: true, data: {} }),
      delete: vi.fn().mockResolvedValue({ success: true }),
    },
    auth: {
      getUserById: vi.fn().mockResolvedValue({ success: true, data: null }),
      validateSession: vi.fn().mockResolvedValue({ success: true, user: null }),
      getAllUsers: vi.fn().mockResolvedValue({ success: true, data: [] }),
      createUser: createUserMock,
    },
    media: {
      files: {
        getByFolder: vi.fn().mockResolvedValue({ success: true, data: { items: [] } }),
        getByHash: vi.fn().mockResolvedValue({ success: true, data: null }),
      },
      deleteMedia: vi.fn().mockResolvedValue({ success: true }),
    },
    system: {
      preferences: { getMany: vi.fn().mockResolvedValue({ success: true, data: {} }) },
      widgets: { getActiveWidgets: vi.fn().mockResolvedValue({ success: true, data: [] }) },
    },
    collection: { getModel: vi.fn().mockResolvedValue({}) },
  },
  getDbInitPromise: vi.fn().mockResolvedValue(undefined),
  getDb: vi.fn(),
  isDbConnected: vi.fn().mockReturnValue(true),
  getAuth: vi.fn().mockReturnValue({}),
  // media.ts imports getPrivateEnv at module load — must exist on the mock
  getPrivateEnv: vi.fn().mockReturnValue({ CONCURRENT_UPLOAD_SIZE: 2 }),
  loadPrivateConfig: vi.fn().mockReturnValue({}),
  getBootPhase: vi.fn().mockReturnValue("READY"),
}));

vi.mock("@src/content/index.server", () => ({
  contentSystem: {
    getCollections: vi.fn().mockResolvedValue([]),
    getCollection: vi.fn().mockResolvedValue(null),
  },
}));

vi.mock("@utils/tenant", () => ({
  getTenantIdFromHostname: vi.fn().mockReturnValue(null),
}));

vi.mock("@utils/tenant-isolation.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@utils/tenant-isolation.server")>();
  return {
    ...actual,
    isMultiTenantEnabled: vi.fn().mockReturnValue(true),
    resetMultiTenantCache: vi.fn(),
  };
});

vi.mock("@src/services/core/settings-service", () => ({
  getPrivateSettingSync: vi.fn().mockReturnValue(true),
  getPublicSettingSync: vi.fn().mockReturnValue(false),
  getUntypedSetting: vi.fn().mockResolvedValue(undefined),
  loadSettingsCache: vi.fn(),
  invalidateSettingsCache: vi.fn(),
}));

// AI gate tests (moved from ai-chat.test.ts) need the AI stack mocked so the
// real dispatcher can route /api/ai/* and /api/system/ai/chat to handleAiRoutes.
const { processMock, createUserMock } = vi.hoisted(() => ({
  processMock: vi.fn().mockResolvedValue({ text: "AI answer" }),
  createUserMock: vi.fn().mockResolvedValue({ success: true, data: { _id: "created-1" } }),
}));

vi.mock("@src/services/ai/chat-memory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@src/services/ai/chat-memory")>();
  return {
    ...actual,
    chatMemory: {
      get: vi.fn().mockResolvedValue([]),
      append: vi.fn().mockResolvedValue([]),
      reset: vi.fn().mockResolvedValue(undefined),
    },
  };
});

vi.mock("@src/services/ai/chat-processor", () => ({
  getChatProcessor: vi.fn(() => ({ id: "test-processor", process: processMock })),
  DEFAULT_CHAT_PROCESSOR_ID: "default",
}));

vi.mock("@src/services/ai/moderation", () => ({
  moderateAiText: vi.fn().mockResolvedValue({ allowed: true }),
}));

vi.mock("@src/services/core/ai-service", () => ({
  aiService: {
    chat: vi.fn().mockResolvedValue("AI Response"),
    enrichText: vi.fn().mockResolvedValue("Enriched Text"),
    generateLayoutSpec: vi.fn().mockResolvedValue({ root: "layout", elements: {} }),
  },
}));

vi.mock("@src/services/background/automation/event-bus", () => ({
  eventBus: { emit: vi.fn(), on: vi.fn(), off: vi.fn() },
}));

// Keep apiHandler real → status codes on Response, not throws.

const editor = createMockUser({
  _id: "editor-1",
  role: "editor",
  isAdmin: false,
} as any);

const admin = createMockUser({
  _id: "admin-1",
  role: "admin",
  isAdmin: true,
} as any);

// hasPermissionWithRoles matches role._id === user.role OR role.name === "Editor"
const editorNoPerms = [
  {
    _id: "editor",
    name: "Editor",
    isAdmin: false,
    permissions: [] as string[],
  },
];

const editorWithCollectionWrite = [
  {
    _id: "editor",
    name: "Editor",
    isAdmin: false,
    permissions: ["collections:write", "collections:read"],
  },
];

describe("Dispatcher security matrix (real +server)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("Fail-closed namespaces", () => {
    it("returns 403 for unknown API namespace (admin, fail-closed)", async () => {
      await expectApi(
        "GET",
        { path: "this-namespace-does-not-exist", user: admin, tenantId: "t1", bypass: true },
        403,
      );
    });

    it("returns 403 for SCIM as non-admin (bypass off)", async () => {
      await runRbacMatrix([
        {
          name: "scim denied",
          method: "GET",
          path: "scim/Users",
          user: editor,
          roles: editorNoPerms,
          expectedStatus: 403,
          bypass: false,
        },
      ]);
    });

    it("returns 403 for editor POST /user/update-roles (RBAC matrix is admin-only)", async () => {
      await runRbacMatrix([
        {
          name: "update-roles denied",
          method: "POST",
          path: "user/update-roles",
          user: editor,
          roles: [
            {
              _id: "editor",
              name: "Editor",
              isAdmin: false,
              permissions: ["user:write", "user:read"],
            },
          ],
          expectedStatus: 403,
          bypass: false,
        },
      ]);
    });

    it("returns 401 when unauthenticated on protected route (bypass off)", async () => {
      await expectApi(
        "GET",
        { path: "collections", user: null, tenantId: "t1", bypass: false },
        401,
      );
    });
  });

  describe("User namespace gates (real dispatcher)", () => {
    it("returns 401 for unauthenticated GET /user (bypass off)", async () => {
      await expectApi("GET", { path: "user", user: null, tenantId: "t1", bypass: false }, 401);
    });

    it("denies non-admin POST /user and never reaches the adapter", async () => {
      await expectApi(
        "POST",
        {
          path: "user",
          body: {
            email: "escalate@test.com",
            password: "ValidPass1!",
            username: "escalate",
            role: "admin",
            isAdmin: true,
          },
          user: editor,
          roles: editorNoPerms,
          tenantId: "t1",
          bypass: false,
        },
        403,
      );
      expect(createUserMock).not.toHaveBeenCalled();
    });
  });

  describe("Multi-tenant isolation", () => {
    it("rejects collections list without tenantId when multi-tenant is on", async () => {
      await expectApi(
        "GET",
        { path: "collections", user: admin, tenantId: null, bypass: true },
        [400, 403],
      );
    });

    it("rejects media list without tenantId when multi-tenant is on", async () => {
      await expectApi("GET", { path: "media", user: admin, tenantId: null, bypass: true }, 400);
    });

    it("allows collections list without tenantId when multi-tenant is OFF", async () => {
      // Pin MT off for the whole case: `mockReturnValueOnce` only covered the first
      // flag read, so the request-boundary tenant gate (tenant-required.server) and
      // the handler-level guard would disagree inside one request.
      const tenant = await import("@utils/tenant-isolation.server");
      const mocked = vi.mocked(tenant.isMultiTenantEnabled);
      mocked.mockReturnValue(false);
      try {
        await expectApi(
          "GET",
          { path: "collections", user: admin, tenantId: null, bypass: true },
          [200, 404],
        );
      } finally {
        mocked.mockReturnValue(true);
      }
    });

    it("adopts the authenticated user's own tenant when the request tenant is unresolved", async () => {
      // The warm turbo-auth fast-path (and demo mode) can leave locals.tenantId null
      // for a legitimately authenticated request. The dispatcher must fall back to
      // user.tenantId so fail-closed namespaces are not rejected as TENANT_REQUIRED.
      const base = createDbAdapterStub();
      const adapter = {
        ...base,
        auth: {
          ...base.auth,
          getAllTokens: vi.fn().mockResolvedValue({ success: true, data: [] }),
        },
      };
      const owner = createMockUser({
        _id: "owner-admin",
        role: "admin",
        isAdmin: true,
        tenantId: "t-owner",
      } as any);

      await expectApi(
        "GET",
        { path: "token", user: owner, tenantId: null, bypass: true, dbAdapter: adapter },
        200,
      );
      expect(adapter.auth.getAllTokens).toHaveBeenCalledWith({ tenantId: "t-owner" });
    });
  });

  describe("RBAC on hot namespaces (bypass off)", () => {
    it("table-driven permission checks", async () => {
      await runRbacMatrix([
        {
          name: "editor denied collections write",
          method: "POST",
          path: "collections/posts",
          body: { title: "Nope" },
          user: editor,
          roles: editorNoPerms,
          expectedStatus: 403,
        },
        {
          name: "editor with collections:write passes authz",
          method: "POST",
          path: "collections/posts",
          body: { title: "Maybe" },
          user: editor,
          roles: editorWithCollectionWrite,
          expectedNotStatus: [401, 403],
        },
        {
          name: "editor denied media delete",
          method: "DELETE",
          path: "media/some-id",
          user: editor,
          roles: editorNoPerms,
          expectedStatus: 403,
        },
        {
          name: "editor denied settings write",
          method: "POST",
          path: "settings",
          body: { key: "x", value: "y" },
          user: editor,
          roles: editorNoPerms,
          expectedStatus: 403,
        },
        {
          name: "editor denied webhooks write",
          method: "POST",
          path: "webhooks",
          body: { name: "test" },
          user: editor,
          roles: editorNoPerms,
          expectedStatus: 403,
        },
        {
          name: "editor denied automations write",
          method: "POST",
          path: "automations",
          body: { name: "test" },
          user: editor,
          roles: editorNoPerms,
          expectedStatus: 403,
        },
        {
          name: "editor denied system config",
          method: "GET",
          path: "system/config",
          user: editor,
          roles: editorNoPerms,
          expectedStatus: 403,
        },
        {
          name: "admin allowed system config",
          method: "GET",
          path: "system/config",
          user: admin,
          roles: editorNoPerms,
          expectedNotStatus: [401, 403],
        },
        {
          name: "editor denied seo suggestions without permission",
          method: "POST",
          path: "seo/link-suggestions",
          body: { content: "test" },
          user: editor,
          roles: editorNoPerms,
          expectedStatus: 403,
        },
      ]);
    });
  });

  describe("Testing API fail-closed (never in production)", () => {
    it("returns 401 without test secret on testing endpoint", async () => {
      await expectApi(
        "POST",
        { path: "testing", user: admin, tenantId: "t1", bypass: true },
        [401, 403],
      );
    });

    it("returns 403 for testing namespace when not in test mode (bypass off)", async () => {
      await runRbacMatrix([
        {
          name: "testing denied without test headers",
          method: "POST",
          path: "testing",
          body: { action: "seed" },
          user: editor,
          roles: editorNoPerms,
          expectedStatus: 403,
          bypass: false,
        },
      ]);
    });
  });

  describe("Admin bypass flows", () => {
    it("admin can read collections through bypass flag", async () => {
      await expectApi(
        "GET",
        { path: "collections", user: admin, tenantId: "t1", bypass: true },
        [200, 404],
      );
    });
  });

  describe("AI namespace gates (real dispatcher)", () => {
    const aiUser = createMockUser({
      _id: "ai-admin",
      role: "admin",
      isAdmin: true,
      email: "ai@test.com",
    } as any);

    it("routes the /api/system/ai/chat alias to the AI chat handler", async () => {
      await expectApi(
        "POST",
        {
          path: "system/ai/chat",
          user: aiUser,
          tenantId: "tenant-1",
          body: { userMessage: "hello", conversationId: "conv-1" },
        },
        200,
      );
      await vi.waitFor(() => expect(processMock).toHaveBeenCalledTimes(1), {
        timeout: 1000,
        interval: 5,
      });
    });

    it("rejects unauthenticated AI chat", async () => {
      await expectApi(
        "POST",
        { path: "ai/chat", body: { userMessage: "Hello" }, user: null, tenantId: "tenant-1" },
        401,
      );
      expect(processMock).not.toHaveBeenCalled();
    });

    it("rejects unauthenticated AI enrich", async () => {
      await expectApi(
        "POST",
        {
          path: "ai/enrich",
          body: { text: "Some text", action: "summarize" },
          user: null,
          tenantId: "tenant-1",
        },
        401,
      );
      expect(aiService.enrichText).not.toHaveBeenCalled();
    });

    it("allows authenticated AI enrich", async () => {
      await expectApi(
        "POST",
        {
          path: "ai/enrich",
          body: { text: "Some text", action: "summarize", language: "en" },
          user: aiUser,
          tenantId: "tenant-1",
        },
        200,
      );
      expect(aiService.enrichText).toHaveBeenCalled();
    });

    it("rejects unauthenticated AI generate-layout", async () => {
      await expectApi(
        "POST",
        {
          path: "ai/generate-layout",
          body: { prompt: "Design a form" },
          user: null,
          tenantId: "tenant-1",
        },
        401,
      );
      expect(aiService.generateLayoutSpec).not.toHaveBeenCalled();
    });

    it("allows authenticated AI generate-layout", async () => {
      await expectApi(
        "POST",
        {
          path: "ai/generate-layout",
          body: { prompt: "Design a form" },
          user: aiUser,
          tenantId: "tenant-1",
        },
        200,
      );
      expect(aiService.generateLayoutSpec).toHaveBeenCalled();
    });
  });
});
