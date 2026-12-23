/**
 * @file tests/unit/routes/collectionbuilder-remote.test.ts
 * @description Runtime delegation tests for collection builder remote functions.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const event = vi.hoisted(() => ({
  url: new URL("http://localhost/config/collectionbuilder"),
  locals: { user: { _id: "u-admin", role: "admin" } },
}));

vi.mock("$app/server", () => ({
  command: (a: unknown, b?: unknown) => (typeof a === "function" ? a : b),
  query: (a: unknown, b?: unknown) => (typeof a === "function" ? a : b),
  getRequestEvent: () => event,
}));

const serverMocks = vi.hoisted(() => ({
  saveContentStructure: vi.fn().mockResolvedValue({ success: true, saved: true }),
  installTemplateCollections: vi.fn().mockResolvedValue({ success: true, installed: "blog" }),
  duplicateCollection: vi.fn().mockResolvedValue({ success: true, name: "copy" }),
  parseSchemaIngestion: vi.fn().mockResolvedValue({ success: true, schema: [] }),
}));

vi.mock("@src/routes/(app)/config/collectionbuilder/collectionbuilder.server", () => serverMocks);

import {
  saveContentStructure,
  installTemplateCollections,
  duplicateCollection,
  ingestSchema,
} from "@src/routes/(app)/config/collectionbuilder/collectionbuilder.remote";

describe("collectionbuilder remote functions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("forwards content-structure saves to the server function with the request event", async () => {
    const operations = [{ type: "collection", name: "posts" }];
    const result = await saveContentStructure(operations as never);

    expect(serverMocks.saveContentStructure).toHaveBeenCalledWith(event, operations);
    expect(result).toEqual({ success: true, saved: true });
  });

  it("forwards template installation and collection duplication", async () => {
    await installTemplateCollections("blog");
    expect(serverMocks.installTemplateCollections).toHaveBeenCalledWith(event, "blog");

    const input = { originalName: "posts", newName: "posts_copy" };
    await duplicateCollection(input);
    expect(serverMocks.duplicateCollection).toHaveBeenCalledWith(event, input);
  });

  it("forwards schema ingestion queries to the parser", async () => {
    const input = { ddl: "CREATE TABLE posts (id INT)" };
    const result = await ingestSchema(input as never);

    expect(serverMocks.parseSchemaIngestion).toHaveBeenCalledWith(event, input);
    expect(result).toEqual({ success: true, schema: [] });
  });
});
