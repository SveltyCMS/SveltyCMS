/**
 * @file tests/unit/sdk/collections-admin-publish-workflow.test.ts
 * @description Unit test for F-019: Admin direct publish syncs workflow instance via assertPublishAllowed
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const assertPublishAllowedMock = vi.fn().mockResolvedValue(undefined);

vi.mock("@src/services/sdk/namespaces/collections/lazy-services", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@src/services/sdk/namespaces/collections/lazy-services")>();
  return {
    ...actual,
    getWorkflowServiceLazy: vi.fn().mockResolvedValue({
      assertPublishAllowed: assertPublishAllowedMock,
      getWorkflowForCollection: vi.fn().mockResolvedValue(null),
    }),
  };
});

vi.mock("@src/services/background/workflow-presence", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@src/services/background/workflow-presence")>();
  return {
    ...actual,
    workflowKnownAbsent: vi.fn().mockReturnValue(false),
  };
});

import { LocalCMS } from "@src/services/sdk";
import { WorkflowService } from "@src/services/background/workflow-service";

describe("CollectionsNamespace Admin direct publish workflow sync (F-019)", () => {
  const adminUser = {
    _id: "admin-1",
    email: "admin@example.com",
    role: "admin",
    isAdmin: true,
    permissions: [],
  } as any;

  const mockContentSystem = {
    getCollection: vi.fn().mockResolvedValue({
      _id: "col-1",
      name: "posts",
      fields: [{ name: "title", type: "text" }],
    }),
    getCollections: vi.fn().mockResolvedValue([]),
  };

  const mockAdapter = {
    crud: {
      findOne: vi.fn().mockResolvedValue({
        success: true,
        data: { _id: "entry-1", title: "Hello", status: "draft" },
      }),
      update: vi.fn().mockResolvedValue({
        success: true,
        data: { _id: "entry-1", title: "Hello", status: "publish" },
      }),
      insert: vi.fn().mockResolvedValue({
        success: true,
        data: { _id: "entry-2", title: "New", status: "publish" },
      }),
    },
    auth: { user: {}, session: {}, token: {} },
    media: {},
    settings: {},
    collection: { getModel: vi.fn().mockResolvedValue({}) },
    system: { preferences: {} },
    content: { nodes: {} },
    isConnected: vi.fn(() => true),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(WorkflowService.prototype, "assertPublishAllowed").mockImplementation(
      assertPublishAllowedMock,
    );
  });

  it("calls assertPublishAllowed on admin update with status=publish", async () => {
    const cms = new LocalCMS(mockAdapter as any, mockContentSystem as any);
    await cms.collections.update(
      "col-1",
      "entry-1",
      { status: "publish" },
      { user: adminUser, tenantId: "default" as any },
    );

    expect(assertPublishAllowedMock).toHaveBeenCalledTimes(1);
    expect(assertPublishAllowedMock).toHaveBeenCalledWith(
      "col-1",
      "default",
      adminUser,
      "entry-1",
    );
  });

  it("calls assertPublishAllowed on admin create with status=publish", async () => {
    const cms = new LocalCMS(mockAdapter as any, mockContentSystem as any);
    await cms.collections.create(
      "col-1",
      { title: "New", status: "publish" },
      { user: adminUser, tenantId: "default" as any },
    );

    expect(assertPublishAllowedMock).toHaveBeenCalledTimes(1);
    expect(assertPublishAllowedMock).toHaveBeenCalledWith("col-1", "default", adminUser);
  });
});
