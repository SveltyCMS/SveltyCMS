/**
 * @file tests/unit/plugins/smart-importer-migration-detect.test.ts
 * @description Smart Importer wizard detect/import actions map WordPress
 * content types to installed collections (pages → existing `pages`).
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getMigrationLicenseTier: vi.fn(async () => ({ valid: true, tier: "free" })),
  runMigrationImport: vi.fn(),
  hasCollectionBuilderPermission: vi.fn(() => true),
  getCollections: vi.fn(),
  isInitializedForTenant: vi.fn(() => false),
  initialize: vi.fn(async () => {}),
}));

vi.mock("@src/databases/auth/permissions", () => ({
  hasCollectionBuilderPermission: mocks.hasCollectionBuilderPermission,
}));

vi.mock("@plugins/smart-importer/import-runner", () => ({
  PRO_PLATFORMS: new Set<string>(),
  MigrationLicenseError: class MigrationLicenseError extends Error {},
  MigrationDeltaError: class MigrationDeltaError extends Error {},
  MigrationPiiError: class MigrationPiiError extends Error {},
  getMigrationLicenseTier: mocks.getMigrationLicenseTier,
  prepareMigrationEnvelope: vi.fn(),
  runMigrationImport: mocks.runMigrationImport,
}));

vi.mock("@src/content/index.server", () => ({
  contentSystem: {
    isInitializedForTenant: mocks.isInitializedForTenant,
    initialize: mocks.initialize,
    getCollections: mocks.getCollections,
  },
}));

import { actions } from "@plugins/smart-importer/migration-page.server";

const WXR = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:wp="http://wordpress.org/export/1.2/" xmlns:content="http://purl.org/rss/1.0/modules/content/">
<channel>
  <item>
    <title>Hello Post</title>
    <wp:post_id>1</wp:post_id>
    <wp:post_name>hello-post</wp:post_name>
    <wp:post_type>post</wp:post_type>
    <wp:status>publish</wp:status>
  </item>
  <item>
    <title>About Page</title>
    <wp:post_id>2</wp:post_id>
    <wp:post_name>about</wp:post_name>
    <wp:post_type>page</wp:post_type>
    <wp:status>publish</wp:status>
  </item>
</channel>
</rss>`;

function makeForm(values: Record<string, string | null>, file?: unknown) {
  return {
    get: (key: string) => (key === "file" ? (file ?? null) : (values[key] ?? null)),
  };
}

const FAKE_FILE = {
  name: "export.xml",
  size: WXR.length,
  text: async () => WXR,
};

const locals = {
  user: { _id: "u-1", email: "admin@example.com", role: "admin" },
  roles: [],
  isAdmin: true,
  tenantId: "t1",
};

describe("Smart Importer detect/import actions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.hasCollectionBuilderPermission.mockReturnValue(true);
    mocks.getCollections.mockResolvedValue([
      { _id: "pages", name: "Pages", path: "pages", slug: "pages" },
    ]);
    mocks.runMigrationImport.mockResolvedValue({ success: true });
  });

  it("maps WordPress pages to the installed pages collection", async () => {
    const event = {
      request: { formData: async () => makeForm({}, FAKE_FILE) },
      locals,
    };

    const result = (await actions.detect(event as never)) as Record<string, unknown>;

    expect(result.success).toBe(true);
    expect(result.format).toBe("wordpress");
    expect(result.contentTypes).toEqual(["page", "post"]);
    expect(result.contentTypeTargets).toEqual({ page: "pages", post: "post" });
    expect(result.suggestedTargetCollection).toBe("pages");
    expect(mocks.initialize).toHaveBeenCalledWith("t1");
  });

  it("forwards contentTypeTargets to the import runner", async () => {
    const event = {
      request: {
        formData: async () =>
          makeForm(
            {
              format: "wordpress",
              contentTypes: JSON.stringify(["post"]),
              contentTypeTargets: JSON.stringify({ post: "posts" }),
              importOptions: null,
              mappings: null,
              importMedia: "false",
            },
            FAKE_FILE,
          ),
      },
      locals,
    };

    const result = await actions.import(event as never);

    expect(result).toEqual({ success: true });
    expect(mocks.runMigrationImport).toHaveBeenCalledWith(
      expect.objectContaining({
        format: "wordpress",
        contentTypeTargetsRaw: JSON.stringify({ post: "posts" }),
      }),
    );
  });
});
