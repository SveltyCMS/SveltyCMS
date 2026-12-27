/**
 * @file tests/unit/databases/mongo-collection-aliases.test.ts
 * @description Regression pins for the MongoDB logical-name → model-name aliases.
 *
 * The generic `crud.*` layer addresses system stores by their SQL table/logical
 * name (`content_drafts`, `roles`, `content_nodes`, …). MongoDB must resolve
 * those onto the registered model/collection (physical names differ:
 * `content_drafts`, `auth_roles`, `system_content_structure`, `Tenant`,
 * `WebsiteToken`). Without the alias `_getRepo` prefixed the name with
 * `collection_` and created a phantom empty collection — every generic CRUD
 * read answered "not found" for rows the domain module had written.
 *
 * ### Features:
 * - pins every logical-name → registered-model alias
 * - keeps pass-through prefixes and custom-collection normalization intact
 * - idempotent resolution (`collection_` prefix never stacks)
 */

import { describe, expect, it } from "vitest";
import { normalizeCollectionName } from "@src/databases/mongodb/mongodb-utils";
import { normalizeCollectionTableName as normalizeTableName } from "@src/databases/core/collection-name";

describe("MongoDB logical collection-name aliases", () => {
  it.each([
    // Content stores
    ["content_drafts", "content_drafts"],
    ["contentDrafts", "content_drafts"],
    ["content_revisions", "content_revisions"],
    ["contentRevisions", "content_revisions"],
    ["content_nodes", "system_content_structure"],
    ["contentNodes", "system_content_structure"],
    ["systemContentStructure", "system_content_structure"],
    ["content_relations", "content_relations"],
    ["contentRelations", "content_relations"],
    // Auth stores (registered under `auth_*`)
    ["roles", "auth_roles"],
    ["system_roles", "auth_roles"],
    ["users", "auth_users"],
    ["sessions", "auth_sessions"],
    ["tokens", "auth_tokens"],
    ["api_keys", "auth_api_keys"],
    // System stores
    ["themes", "system_theme"],
    ["system_themes", "system_theme"],
    ["widgets", "system_widgets"],
    ["tenants", "Tenant"],
    ["system_tenants", "Tenant"],
    ["website_tokens", "WebsiteToken"],
    ["websiteTokens", "WebsiteToken"],
    // Media aliases stay intact
    ["media", "media"],
    ["media_items", "media"],
    ["mediaItems", "media"],
  ])("resolves %s → %s", (input, expected) => {
    expect(normalizeCollectionName(input)).toBe(expected);
  });

  it("passes system-prefixed stores through unchanged", () => {
    for (const name of [
      "system_preferences",
      "system_settings",
      "system_virtual_folders",
      "svelty_jobs",
      "svelty_outbox",
      "plugin_storage",
      "media_folders",
      "auth_users",
      "auth_roles",
    ]) {
      expect(normalizeCollectionName(name)).toBe(name);
    }
  });

  it("still normalizes custom (plugin) collections with the collection_ prefix", () => {
    const expected = normalizeTableName("blog-posts");
    expect(normalizeCollectionName("blog-posts")).toBe(expected);
    expect(expected).toBe("collection_blogposts");
    // Idempotent: a pre-prefixed name does not stack another prefix
    expect(normalizeCollectionName(expected)).toBe(expected);
  });
});
