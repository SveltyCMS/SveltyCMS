/**
 * @file tests/unit/api/ai-builder.test.ts
 * @description Unit tests for the AI Builder API namespace (/api/ai-builder/*).
 *
 * The @src/services/ai-builder service layer is implemented in parallel and is
 * fully mocked here so the dispatcher/handler wiring is tested hermetically.
 *
 * ### Features:
 * - defense-in-depth admin gate (401 unauthenticated / 403 non-admin)
 * - input guards (prompt / previousProposal)
 * - quota enforcement delegated to the service layer (exactly one consumption)
 * - approve-collection Phase 1 persist (proposal required, writes via service)
 * - unknown action (404 NOT_FOUND)
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { AppError } from "@utils/error-handling";
import { createMockUser } from "../utils/mock-factories";
import { invokeApi } from "../utils/mock-event";
import {
  checkEndpointPermission,
  isMappedEndpointNamespace,
} from "@src/databases/auth/endpoint-authorization";

const aiBuilder = vi.hoisted(() => ({
  designCollection: vi.fn(),
  refineCollection: vi.fn(),
  approveCollection: vi.fn(),
  checkQuota: vi.fn(),
}));

// Hermetic mock of the parallel services module — mirrors the collection-designer export set.
vi.mock("@src/services/ai-builder/collection-designer", () => ({
  designCollection: aiBuilder.designCollection,
  refineCollection: aiBuilder.refineCollection,
  approveCollection: aiBuilder.approveCollection,
}));

vi.mock("@utils/tenant", () => ({
  getTenantIdFromHostname: vi.fn().mockReturnValue(null),
}));

vi.mock("@utils/tenant-isolation.server", () => ({
  isMultiTenantEnabled: vi.fn().mockReturnValue(true),
  resetMultiTenantCache: vi.fn(),
}));

const PROPOSAL = {
  proposal: {
    name: "blog",
    fields: [{ name: "title", widget: "Input", required: true, translated: false }],
  },
  diff: null,
  backend: "mock-ai",
};

const admin = createMockUser({ _id: "admin-1", role: "admin", isAdmin: true } as any);
const editor = createMockUser({ _id: "editor-1", role: "editor", isAdmin: false } as any);

describe("AI Builder API (POST /api/ai-builder)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    aiBuilder.designCollection.mockResolvedValue(PROPOSAL);
    aiBuilder.refineCollection.mockResolvedValue(PROPOSAL);
    aiBuilder.approveCollection.mockResolvedValue({
      collectionId: "blog",
      slug: "blog",
      path: "config/collections/blog.ts",
      overwritten: false,
    });
    aiBuilder.checkQuota.mockImplementation(() => {});
  });

  describe("Defense-in-depth gates", () => {
    it("checkEndpointPermission fails closed for an unmapped API namespace", () => {
      // Non-admin user so the admin fast-path does not short-circuit the map
      // lookup: an unmapped namespace must never be pre-authorized.
      expect(isMappedEndpointNamespace("unmapped-canary")).toBe(false);
      expect(
        checkEndpointPermission(editor, [], "GET", "unmapped-canary", ["unmapped-canary"]),
      ).toBe(false);
    });
    it("rejects unauthenticated requests with 401 before touching the service", async () => {
      const response = await invokeApi("POST", {
        path: "ai-builder/design-collection",
        body: { prompt: "Design a blog collection" },
        user: null,
        tenantId: "t1",
      });
      expect(response.status).toBe(401);
      expect(aiBuilder.designCollection).not.toHaveBeenCalled();
    });

    it("rejects non-admin users with 403", async () => {
      const response = await invokeApi("POST", {
        path: "ai-builder/design-collection",
        body: { prompt: "Design a blog collection" },
        user: editor,
        tenantId: "t1",
      });
      expect(response.status).toBe(403);
      expect(aiBuilder.designCollection).not.toHaveBeenCalled();
    });

    it("rejects requests without a tenant when multi-tenancy is enabled", async () => {
      const response = await invokeApi("POST", {
        path: "ai-builder/design-collection",
        body: { prompt: "Design a blog collection" },
        user: admin,
        tenantId: null,
      });
      expect(response.status).toBe(400);
      expect(aiBuilder.designCollection).not.toHaveBeenCalled();
    });
  });

  describe("design-collection", () => {
    it("rejects a missing prompt with 400", async () => {
      const response = await invokeApi("POST", {
        path: "ai-builder/design-collection",
        body: {},
        user: admin,
        tenantId: "t1",
      });
      expect(response.status).toBe(400);
      expect(aiBuilder.designCollection).not.toHaveBeenCalled();
    });

    it("delegates quota enforcement to the service and returns the proposal envelope", async () => {
      const response = await invokeApi("POST", {
        path: "ai-builder/design-collection",
        body: {
          prompt: "Design a blog collection",
          existingSchema: { name: "blog" },
          language: "en",
          availableWidgets: ["Input", "RichText"],
        },
        user: admin,
        tenantId: "t1",
      });
      expect(response.status).toBe(200);
      const payload = await response.json();
      expect(payload).toMatchObject({ success: true });
      expect(payload.data).toMatchObject({ backend: "mock-ai", diff: null });
      expect(payload.data.proposal.name).toBe("blog");
      // Regression: the handler used to pre-consume a quota slot before the
      // service did, halving the effective per-user quota.
      expect(aiBuilder.checkQuota).not.toHaveBeenCalled();
      expect(aiBuilder.designCollection).toHaveBeenCalledWith(
        expect.objectContaining({
          prompt: "Design a blog collection",
          tenantId: "t1",
          existingSchema: { name: "blog" },
          language: "en",
          availableWidgets: ["Input", "RichText"],
        }),
        "admin-1",
      );
    });

    it("returns 429 when the service reports the builder quota is exhausted", async () => {
      aiBuilder.designCollection.mockRejectedValueOnce(
        new AppError("AI builder quota exceeded", 429, "RATE_LIMITED"),
      );
      const response = await invokeApi("POST", {
        path: "ai-builder/design-collection",
        body: { prompt: "Design a blog collection" },
        user: admin,
        tenantId: "t1",
      });
      expect(response.status).toBe(429);
      expect(aiBuilder.checkQuota).not.toHaveBeenCalled();
      expect(aiBuilder.designCollection).toHaveBeenCalledTimes(1);
    });
  });

  describe("refine-collection", () => {
    it("rejects a missing previousProposal with 400", async () => {
      const response = await invokeApi("POST", {
        path: "ai-builder/refine-collection",
        body: { prompt: "Add a publishedDate field" },
        user: admin,
        tenantId: "t1",
      });
      expect(response.status).toBe(400);
      expect(aiBuilder.refineCollection).not.toHaveBeenCalled();
    });

    it("returns the refined proposal envelope on success", async () => {
      const previousProposal = { name: "blog", fields: [{ name: "title", widget: "Input" }] };
      const response = await invokeApi("POST", {
        path: "ai-builder/refine-collection",
        body: {
          prompt: "Add a publishedDate field",
          previousProposal,
          existingSchema: { name: "blog" },
          language: "en",
        },
        user: admin,
        tenantId: "t1",
      });
      expect(response.status).toBe(200);
      const payload = await response.json();
      expect(payload.success).toBe(true);
      expect(payload.data.proposal.name).toBe("blog");
      expect(aiBuilder.checkQuota).not.toHaveBeenCalled();
      expect(aiBuilder.refineCollection).toHaveBeenCalledWith(
        expect.objectContaining({
          prompt: "Add a publishedDate field",
          tenantId: "t1",
          previousProposal,
        }),
        "admin-1",
      );
    });
  });

  describe("approve-collection", () => {
    it("rejects a missing proposal with 400", async () => {
      const response = await invokeApi("POST", {
        path: "ai-builder/approve-collection",
        body: { prompt: "Approve" },
        user: admin,
        tenantId: "t1",
      });
      expect(response.status).toBe(400);
      expect(aiBuilder.approveCollection).not.toHaveBeenCalled();
    });

    it("writes the approved proposal via approveCollection", async () => {
      const proposal = {
        name: "Blog",
        slug: "blog",
        label: "Blog",
        fields: [{ name: "title", widget: "Input", required: true }],
      };
      const response = await invokeApi("POST", {
        path: "ai-builder/approve-collection",
        body: { proposal, overwrite: true },
        user: admin,
        tenantId: "t1",
      });
      expect(response.status).toBe(200);
      const payload = await response.json();
      expect(payload.success).toBe(true);
      expect(payload.data.slug).toBe("blog");
      expect(aiBuilder.approveCollection).toHaveBeenCalledWith(
        expect.objectContaining({
          proposal,
          tenantId: "t1",
          overwrite: true,
          userId: "admin-1",
        }),
      );
    });
  });

  describe("Unknown actions", () => {
    it("returns 404 for unknown ai-builder actions", async () => {
      const response = await invokeApi("POST", {
        path: "ai-builder/not-a-real-action",
        body: { prompt: "x" },
        user: admin,
        tenantId: "t1",
      });
      expect(response.status).toBe(404);
    });
  });
});
