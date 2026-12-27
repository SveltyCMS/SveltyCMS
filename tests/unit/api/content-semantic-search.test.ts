/**
 * @file tests/unit/api/content-semantic-search.test.ts
 * @description Server-side semantic search route: caller-admin type filtering,
 * tenant forwarding, and error-envelope mapping.
 *
 * Features:
 * - Non-admin callers are restricted to collection/entry/media result types
 * - Admin callers may include user and admin-page results
 * - Semantic index failures map to `{ success: false, error }` envelopes
 *
 * Boundaries mocked: semantic-index search (lazy import).
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMockRequestEvent } from "../utils/mock-event";

const mocks = vi.hoisted(() => ({
  semanticSearch: vi.fn(),
}));

vi.mock("@src/services/intelligence/semantic-index", () => ({
  semanticSearch: mocks.semanticSearch,
}));

import { handleContentRoutes } from "@src/routes/api/[...path]/handlers/content";

const TENANT = "tenant-semantic";

function searchEvent(user: Record<string, unknown> | null) {
  return createMockRequestEvent({
    method: "GET",
    url: "http://localhost/api/search?mode=semantic&q=quarterly+report",
    user,
    tenantId: TENANT,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("content semantic search handler", () => {
  it("restricts non-admin callers to public result types and forwards the tenant", async () => {
    mocks.semanticSearch.mockResolvedValueOnce([{ id: "entry-1", score: 0.9 }]);
    const editor = { _id: "editor-1", email: "e@test.dev", role: "editor", isAdmin: false };

    const response = await handleContentRoutes(searchEvent(editor), {} as never, TENANT as never, [
      "search",
    ]);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      success: true,
      data: [{ id: "entry-1", score: 0.9 }],
    });
    expect(mocks.semanticSearch).toHaveBeenCalledWith("quarterly report", {
      limit: 10,
      minScore: 0.15,
      tenantId: TENANT,
      types: ["collection", "entry", "media"],
    });
  });

  it("allows admin callers to search user and admin-page records", async () => {
    mocks.semanticSearch.mockResolvedValueOnce([]);
    const admin = { _id: "admin-1", email: "a@test.dev", role: "admin", isAdmin: true };

    const response = await handleContentRoutes(searchEvent(admin), {} as never, TENANT as never, [
      "search",
    ]);

    expect(response.status).toBe(200);
    expect(mocks.semanticSearch).toHaveBeenCalledWith("quarterly report", {
      limit: 10,
      minScore: 0.15,
      tenantId: TENANT,
      types: ["collection", "entry", "media", "user", "admin-page"],
    });
  });

  it("maps semantic index failures to a success:false envelope", async () => {
    mocks.semanticSearch.mockRejectedValueOnce(new Error("index offline"));
    const editor = { _id: "editor-2", email: "e2@test.dev", role: "editor", isAdmin: false };

    const response = await handleContentRoutes(searchEvent(editor), {} as never, TENANT as never, [
      "search",
    ]);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: false, error: "index offline" });
  });

  it("stringifies non-Error rejections in the error envelope", async () => {
    mocks.semanticSearch.mockRejectedValueOnce("raw failure");
    const editor = { _id: "editor-3", email: "e3@test.dev", role: "editor", isAdmin: false };

    const response = await handleContentRoutes(searchEvent(editor), {} as never, TENANT as never, [
      "search",
    ]);

    expect(await response.json()).toEqual({ success: false, error: "raw failure" });
  });
});
