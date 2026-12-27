/**
 * @file tests/unit/plugins/webmcp-content-server-bridge.test.ts
 * @description LocalCMS content-system bridge built by the WebMCP content server tools.
 *
 * Features:
 * - captures the bridge passed to LocalCMS at the SDK boundary
 * - returns an empty list when the adapter has no listSchemas capability
 * - unwraps success envelopes and rejects malformed or failed listings
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { IDBAdapter } from "@src/databases/db-interface";

const h = vi.hoisted(() => {
  const state: {
    bridge: {
      getCollection: (id: string, tenantId?: unknown) => Promise<unknown>;
      getCollections: (tenantId?: unknown) => Promise<unknown>;
    } | null;
    find: Mock<(...args: unknown[]) => unknown>;
    create: Mock<(...args: unknown[]) => unknown>;
    instances: number;
  } = {
    bridge: null,
    find: vi.fn<(...args: unknown[]) => unknown>(),
    create: vi.fn<(...args: unknown[]) => unknown>(),
    instances: 0,
  };
  return state;
});

vi.mock("@utils/logger", () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
  },
}));

vi.mock("@src/services/sdk", () => {
  class LocalCMS {
    collections = {
      find: (...args: unknown[]) => h.find(...args),
      create: (...args: unknown[]) => h.create(...args),
    };

    constructor(_db: unknown, bridge: typeof h.bridge) {
      h.instances += 1;
      h.bridge = bridge;
    }
  }

  return { LocalCMS };
});

import { registerServerTools } from "@src/plugins/webmcp/tools/content.server";
import { getServerTool } from "@src/plugins/webmcp/tool-registry";

describe("WebMCP content server LocalCMS bridge", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.find.mockResolvedValue({ success: true, data: [] });
    h.create.mockResolvedValue({ success: true, data: { _id: "e1" } });
  });

  it("lists schemas through the bridge for adapters with and without listSchemas", async () => {
    const schema = { _id: "articles", name: "articles", fields: [] };
    const collection: Record<string, unknown> = {
      getSchema: vi.fn().mockResolvedValue({ success: true, data: schema }),
    };
    const db = { collection } as unknown as IDBAdapter;
    registerServerTools(db);

    const listTool = getServerTool("list_entries")!;
    const result = await (listTool.handler as (...a: unknown[]) => Promise<{ success: boolean }>)(
      "articles",
      {},
      "t1",
    );
    expect(result.success).toBe(true);
    expect(h.instances).toBe(1);
    expect(h.bridge).not.toBeNull();

    await expect(h.bridge!.getCollections("t1")).resolves.toEqual([]);

    collection.listSchemas = vi.fn().mockResolvedValue({ success: true, data: [schema] });
    await expect(h.bridge!.getCollections("t1")).resolves.toEqual([schema]);

    collection.listSchemas = vi.fn().mockResolvedValue({ success: true, data: "not-an-array" });
    await expect(h.bridge!.getCollections("t1")).resolves.toEqual([]);

    collection.listSchemas = vi.fn().mockResolvedValue({ success: false, data: [schema] });
    await expect(h.bridge!.getCollections("t1")).resolves.toEqual([]);
  });
});
