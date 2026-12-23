/**
 * @file tests/unit/collectionbuilder/collection-duplicate.test.ts
 * @description Unit tests for the collection-duplicate source rewrite (C1 file-materialization path).
 */

import { describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

vi.mock("@sveltejs/kit", () => ({
  error: vi.fn(),
  fail: vi.fn((status: number, data: Record<string, unknown>) => ({
    type: "failure" as const,
    status,
    data,
  })),
  redirect: vi.fn(),
  json: vi.fn(),
}));

vi.mock("@src/databases/auth/permissions", () => ({
  hasCollectionBuilderPermission: vi.fn(() => true),
}));

vi.mock("@utils/page-guards.server", () => ({
  getAuthenticatedUser: vi.fn(() => ({ _id: "admin" })),
}));

vi.mock("@src/routes/(app)/config/collectionbuilder/collectionbuilder-local.server", () => ({
  executeGuiStructureSave: vi.fn(),
  getCollectionBuilderCms: vi.fn(async () => ({
    contentStructure: { getFlatStructure: vi.fn(async () => []) },
  })),
  serializeStructureNodes: vi.fn((nodes: unknown[]) => nodes),
}));

vi.mock("@src/content/sync-content-state.server", () => ({
  syncContentState: vi.fn(async () => undefined),
}));

import {
  duplicateCollectionSource,
  rewriteCollectionIdentity,
} from "@src/routes/(app)/config/collectionbuilder/collectionbuilder.server";
import { syncContentState } from "@src/content/sync-content-state.server";

describe("rewriteCollectionIdentity", () => {
  it("rewrites preset-style `export default` identity fields, leaving nested field labels intact", async () => {
    const source = `export default {
  _id: "posts",
  name: "posts",
  label: "Posts",
  description: "Blog posts",
  icon: "mdi:post",
  fields: [
    { db_fieldName: "title", label: "Title", widget: { Name: "Input" } },
  ],
};`;

    const out = await rewriteCollectionIdentity(source, "posts_copy");

    expect(out).toMatch(/_id:\s*"posts_copy"/);
    expect(out).toMatch(/name:\s*"posts_copy"/);
    expect(out).toMatch(/label:\s*"posts_copy"/);
    // Nested widget-field label must NOT be rewritten.
    expect(out).toContain('"Title"');
  });

  it("rewrites editor-style `export const schema` identity fields and slug", async () => {
    const source = `export const schema: Schema = {
  _id: "posts",
  name: "posts",
  icon: "",
  status: "",
  description: "",
  slug: "posts",
  fields: [{ label: "Title", db_fieldName: "title", widget: { Name: "Input" } }],
};`;

    const out = await rewriteCollectionIdentity(source, "posts_copy");

    expect(out).toMatch(/_id:\s*"posts_copy"/);
    expect(out).toMatch(/name:\s*"posts_copy"/);
    expect(out).toMatch(/slug:\s*"posts-copy"/);
    // Nested widget-field label must NOT be rewritten.
    expect(out).toContain('"Title"');
  });

  it("rewrites identity fields written as string-literal keys", async () => {
    const source = `export default {
  "_id": "posts",
  "name": "posts",
  "label": "Posts",
  "description": "Blog posts",
};`;

    const out = await rewriteCollectionIdentity(source, "posts_copy");

    expect(out).toMatch(/"_id":\s*"posts_copy"/);
    expect(out).toMatch(/"name":\s*"posts_copy"/);
    expect(out).toMatch(/"label":\s*"posts_copy"/);
    expect(out).toContain('"Blog posts"');
  });

  it("throws when no root schema object can be located", async () => {
    await expect(rewriteCollectionIdentity("const x = 1;", "nope")).rejects.toThrow(
      /schema object/i,
    );
  });
});

describe("duplicateCollectionSource", () => {
  it("materializes a rewritten copy and triggers the collection-save refresh", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "svelty-collection-duplicate-"));
    const previousCollectionsDir = process.env.COLLECTIONS_DIR;
    process.env.COLLECTIONS_DIR = dir;
    try {
      await fs.writeFile(
        path.join(dir, "posts.ts"),
        `export default { _id: "posts", name: "posts", label: "Posts", fields: [] };`,
        "utf8",
      );

      const result = await duplicateCollectionSource(null, "posts", "posts_copy");

      expect(result).toMatchObject({ success: true });
      const written = await fs.readFile(path.join(dir, "posts_copy.ts"), "utf8");
      expect(written).toMatch(/_id:\s*"posts_copy"/);
      expect(written).toMatch(/name:\s*"posts_copy"/);
      expect(syncContentState).toHaveBeenCalledWith(
        expect.objectContaining({ reason: "collection-save", targetFile: "posts_copy.ts" }),
      );
    } finally {
      if (previousCollectionsDir === undefined) delete process.env.COLLECTIONS_DIR;
      else process.env.COLLECTIONS_DIR = previousCollectionsDir;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
