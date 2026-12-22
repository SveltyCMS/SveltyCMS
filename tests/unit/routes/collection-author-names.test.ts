/**
 * @file tests/unit/routes/collection-author-names.test.ts
 * @description The collection route load resolves entry author ids to display
 * names server-side (tenant-scoped, bounded to distinct ids, display fields only).
 *
 * Regression: the editor header/footer/sidebar showed `User <id8>…` for another
 * user's entry whenever the viewer lacked `user:read`, because the only name
 * lookup was the `user:read`-gated client fetch.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMockRequestEvent } from "../utils/mock-event";

const h = vi.hoisted(() => ({
  find: vi.fn(),
  getUserById: vi.fn(),
  getCollection: vi.fn(),
}));

vi.mock("@src/content/index.server", () => ({
  contentSystem: {
    initialize: vi.fn(async () => {}),
    getCollection: h.getCollection,
    refresh: vi.fn(async () => {}),
    getCollections: vi.fn(async () => []),
  },
}));

vi.mock("@src/services/core/settings-service", () => ({
  getPublicSettingSync: vi.fn((key: string) =>
    key === "AVAILABLE_CONTENT_LANGUAGES" ? ["en"] : "SveltyCMS",
  ),
}));

vi.mock("@utils/entry-drafts.server", () => ({
  loadDraftResume: vi.fn(async () => null),
}));

vi.mock("@src/services/background/workflow-service", () => ({
  workflowService: {
    getWorkflowForCollection: vi.fn(async () => null),
    getWorkflowInstance: vi.fn(async () => null),
  },
}));

vi.mock("@src/services/security/field-permission-service", () => ({
  explainFieldPermissions: vi.fn(() => []),
}));

import { load } from "../../../src/routes/(app)/[language=language]/[...collection]/+page.server";

const SCHEMA = {
  _id: "col-posts",
  name: "Posts",
  path: "/collection/posts",
  fields: [],
  permissions: {},
};

function makeEvent(tenantId = "tenant-1") {
  return {
    ...createMockRequestEvent({
      url: "http://localhost/en/collection/posts",
      locals: {
        user: {
          _id: "viewer-1",
          username: "ada-editor",
          email: "ada@example.com",
          role: "editor",
        },
        isAdmin: true,
        roles: [],
        tenantId,
        cms: {
          collections: { find: h.find },
          auth: { getUserById: h.getUserById },
        },
      },
      bypass: false,
    }),
    params: { language: "en", collection: "collection/posts" },
  } as never;
}

describe("collection page server load — author display names", () => {
  beforeEach(() => {
    h.find.mockReset();
    h.getUserById.mockReset();
    h.getCollection.mockReset();
    h.getCollection.mockReturnValue(SCHEMA);
    h.find.mockResolvedValue({
      entries: [],
      pagination: { totalItems: 0, pagesCount: 1, currentPage: 1, pageSize: 10 },
      revisions: [],
      contentLanguage: "en",
      collectionSchema: SCHEMA,
      facets: {},
    });
  });

  it("resolves distinct authors tenant-scoped and returns display fields only", async () => {
    h.find.mockResolvedValue({
      entries: [
        { _id: "e1", createdBy: "admin-1", updatedBy: "viewer-1" },
        { _id: "e2", createdBy: "admin-1", updatedBy: "missing-user" },
        { _id: "e3", createdBy: "system", updatedBy: undefined },
      ],
      pagination: { totalItems: 3, pagesCount: 1, currentPage: 1, pageSize: 10 },
      revisions: [],
      contentLanguage: "en",
      collectionSchema: SCHEMA,
      facets: {},
    });
    h.getUserById.mockImplementation(async (id: string) =>
      id === "admin-1"
        ? {
            success: true,
            data: {
              _id: "admin-1",
              username: "grace-admin",
              email: "grace@example.com",
              password: "argon2id-hash",
              totpSecret: "totp-secret",
            },
          }
        : { success: false, message: "User not found" },
    );

    const data = (await load(makeEvent())) as { authorNames: Record<string, string> };

    expect(data.authorNames).toEqual({
      "viewer-1": "ada-editor",
      "admin-1": "grace-admin",
    });
    // Unknown and system actors stay unresolved (the UI shortens the id).
    expect(data.authorNames).not.toHaveProperty("missing-user");
    expect(data.authorNames).not.toHaveProperty("system");
    // One lookup per distinct external id, never for the signed-in user or system.
    expect(h.getUserById).toHaveBeenCalledTimes(2);
    expect(h.getUserById).toHaveBeenCalledWith("admin-1", { tenantId: "tenant-1" });
    expect(h.getUserById).toHaveBeenCalledWith("missing-user", { tenantId: "tenant-1" });
    expect(h.getUserById).not.toHaveBeenCalledWith("viewer-1", expect.anything());
    expect(h.getUserById).not.toHaveBeenCalledWith("system", expect.anything());
    // Sensitive user fields never leave the loader.
    const serialized = JSON.stringify(data);
    expect(serialized).not.toContain("argon2id-hash");
    expect(serialized).not.toContain("totp-secret");
    expect(serialized).not.toContain("grace@example.com");
  });

  it("falls back to full name then email when username is unusable", async () => {
    h.find.mockResolvedValue({
      entries: [
        { _id: "e1", createdBy: "legacy-uuid", updatedBy: "email-only" },
        { _id: "e2", createdBy: "no-fields", updatedBy: undefined },
      ],
      pagination: { totalItems: 2, pagesCount: 1, currentPage: 1, pageSize: 10 },
      revisions: [],
      contentLanguage: "en",
      collectionSchema: SCHEMA,
      facets: {},
    });
    h.getUserById.mockImplementation(async (id: string) => {
      if (id === "legacy-uuid") {
        return {
          success: true,
          data: {
            _id: id,
            username: "11111111-2222-4333-8444-555555555555",
            firstName: "Grace",
            lastName: "Hopper",
            email: "grace@example.com",
          },
        };
      }
      if (id === "email-only") {
        return { success: true, data: { _id: id, email: "only@example.com" } };
      }
      return { success: true, data: { _id: id, username: "   ", email: "" } };
    });

    const data = (await load(makeEvent())) as { authorNames: Record<string, string> };

    // The UUID-shaped username is skipped; the full name wins over the email.
    expect(data.authorNames["legacy-uuid"]).toBe("Grace Hopper");
    expect(data.authorNames["email-only"]).toBe("only@example.com");
    expect(data.authorNames).not.toHaveProperty("no-fields");
  });

  it("degrades to the signed-in label when a lookup throws", async () => {
    h.find.mockResolvedValue({
      entries: [{ _id: "e1", createdBy: "failing-user", updatedBy: undefined }],
      pagination: { totalItems: 1, pagesCount: 1, currentPage: 1, pageSize: 10 },
      revisions: [],
      contentLanguage: "en",
      collectionSchema: SCHEMA,
      facets: {},
    });
    h.getUserById.mockRejectedValue(new Error("db down"));

    const data = (await load(makeEvent())) as { authorNames: Record<string, string> };

    expect(data.authorNames).toEqual({ "viewer-1": "ada-editor" });
  });
});
