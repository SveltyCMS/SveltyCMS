/**
 * @file tests/unit/cache/cache-service-pg-bus.test.ts
 * @description Unit tests for cross-node L1 cache & epoch invalidation via fallback transport (PostgreSQL LISTEN/NOTIFY).
 *
 * Features:
 * - Epoch bumps propagate monotonically and ignore out-of-order / duplicate payloads
 * - Tag clears, pattern deletes, key deletes and full flushes propagate to peers
 * - Tenant isolation: a tenant-scoped clear leaves other tenants' L1 entries intact
 * - Local operations and manual payload delivery work without a registered transport
 * - Malformed payloads are ignored and destroy closes the transport once
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CacheService } from "@src/databases/cache/cache-service";
import { CacheCategory } from "@src/databases/cache/types";

/**
 * Simulate PostgreSQL `pg_notify` → `LISTEN`: deliver every published payload to
 * every node (the sender's own echo is ignored by the `nodeId` guard).
 */
function wireInvalidationTransport(nodes: CacheService[]): string[] {
  const published: string[] = [];
  for (const publisher of nodes) {
    publisher.registerFallbackInvalidationTransport({
      publish: async (payload: string) => {
        published.push(payload);
        for (const node of nodes) node.handleInvalidationPayload(payload);
      },
    });
  }
  return published;
}

describe("Cross-node L1 invalidation PG LISTEN/NOTIFY fallback", () => {
  let nodeA: CacheService;
  let nodeB: CacheService;

  beforeEach(() => {
    nodeA = new CacheService();
    nodeB = new CacheService();
  });

  afterEach(async () => {
    await nodeA.destroy();
    await nodeB.destroy();
  });

  it("propagates collection epoch bumps monotonically and ignores out-of-order payloads", async () => {
    wireInvalidationTransport([nodeA, nodeB]);

    await nodeA.publishCollectionEpoch("posts", "tenant-1", 5);
    expect(nodeB.getCollectionEpoch("posts", "tenant-1")).toBe(5);
    // Self-echo is ignored — nodeA keeps its own local epoch (unbumped here).
    expect(nodeA.getCollectionEpoch("posts", "tenant-1")).toBe(0);

    // An out-of-order / duplicate payload never regresses the peer's epoch.
    await nodeA.publishCollectionEpoch("posts", "tenant-1", 2);
    await nodeA.publishCollectionEpoch("posts", "tenant-1", 5);
    expect(nodeB.getCollectionEpoch("posts", "tenant-1")).toBe(5);
  });

  it("propagates a collection invalidation: epoch bump, tag clear and local L1 eviction", async () => {
    const published = wireInvalidationTransport([nodeA, nodeB]);

    await nodeB.set("posts:list", [{ _id: "1" }], 60, "tenant-1", CacheCategory.COLLECTION, [
      "collection:posts",
    ]);
    await nodeB.set("item:42", { _id: "42" }, 60, "tenant-1", CacheCategory.ENTRY);
    expect(nodeB.getSync("posts:list", "tenant-1")).toEqual([{ _id: "1" }]);

    // Bump epoch + invalidate collection on nodeA -> nodeB syncs epoch & evicts local L1
    await nodeA.invalidateCollection("posts", "tenant-1");

    expect(published.length).toBeGreaterThanOrEqual(2);
    expect(nodeB.getCollectionEpoch("posts", "tenant-1")).toBeGreaterThanOrEqual(1);
    expect(nodeB.getSync("posts:list", "tenant-1")).toBeNull();
    // Self-echo must not regress or break nodeA
    expect(nodeA.getCollectionEpoch("posts", "tenant-1")).toBe(1);
    // An unrelated key in the same tenant survives the collection clear.
    expect(nodeB.getSync("item:42", "tenant-1")).toEqual({ _id: "42" });
  });

  it("propagates key deletes across nodes without touching sibling keys", async () => {
    wireInvalidationTransport([nodeA, nodeB]);

    await nodeB.set("item:42", { _id: "42" }, 60, "tenant-1");
    await nodeB.set("item:43", { _id: "43" }, 60, "tenant-1");

    await nodeA.delete("item:42", "tenant-1");

    expect(nodeB.getSync("item:42", "tenant-1")).toBeNull();
    expect(nodeB.getSync("item:43", "tenant-1")).toEqual({ _id: "43" });
  });

  it("propagates tag clears to one tenant only", async () => {
    wireInvalidationTransport([nodeA, nodeB]);

    await nodeB.set("posts:list", ["posts"], 60, "tenant-1", CacheCategory.COLLECTION, [
      "collection:posts",
    ]);
    await nodeB.set("pages:list", ["pages"], 60, "tenant-1", CacheCategory.COLLECTION, [
      "collection:pages",
    ]);
    await nodeB.set("posts:list", ["other"], 60, "tenant-2", CacheCategory.COLLECTION, [
      "collection:posts",
    ]);

    await nodeA.clearByTags(["collection:posts"], "tenant-1");

    expect(nodeB.getSync("posts:list", "tenant-1")).toBeNull();
    expect(nodeB.getSync("pages:list", "tenant-1")).toEqual(["pages"]);
    expect(nodeB.getSync("posts:list", "tenant-2")).toEqual(["other"]);
  });

  it("propagates pattern deletes to one tenant only", async () => {
    wireInvalidationTransport([nodeA, nodeB]);

    await nodeB.set("collection:posts:list", ["a"], 60, "tenant-1");
    await nodeB.set("collection:pages:list", ["b"], 60, "tenant-1");
    await nodeB.set("collection:posts:list", ["c"], 60, "tenant-2");

    await nodeA.clearByPattern("collection:posts:*", "tenant-1");

    expect(nodeB.getSync("collection:posts:list", "tenant-1")).toBeNull();
    expect(nodeB.getSync("collection:pages:list", "tenant-1")).toEqual(["b"]);
    expect(nodeB.getSync("collection:posts:list", "tenant-2")).toEqual(["c"]);
  });

  it("propagates a scoped full flush to one tenant and a global flush to all tenants", async () => {
    wireInvalidationTransport([nodeA, nodeB]);

    await nodeB.set("a", 1, 60, "tenant-1");
    await nodeB.set("b", 2, 60, "tenant-2");

    await nodeA.invalidateAll("tenant-1");
    expect(nodeB.getSync("a", "tenant-1")).toBeNull();
    expect(nodeB.getSync("b", "tenant-2")).toBe(2);

    await nodeB.set("c", 3, 60, "tenant-2");
    await nodeA.invalidateAll();
    expect(nodeB.getSync("b", "tenant-2")).toBeNull();
    expect(nodeB.getSync("c", "tenant-2")).toBeNull();
  });

  it("applies a duplicate notification idempotently without regressing the epoch", async () => {
    wireInvalidationTransport([nodeA, nodeB]);

    await nodeB.set("posts:list", ["stale"], 60, "tenant-1", CacheCategory.COLLECTION, [
      "collection:posts",
    ]);
    const payload = JSON.stringify({
      pattern: null,
      tags: ["collection:posts"],
      tenantId: "tenant-1",
      nodeId: "peer-node",
      timestamp: 1,
      collectionEpoch: { collection: "posts", tenantId: "tenant-1", value: 4 },
    });

    expect(() => nodeB.handleInvalidationPayload(payload)).not.toThrow();
    expect(() => nodeB.handleInvalidationPayload(payload)).not.toThrow();

    expect(nodeB.getSync("posts:list", "tenant-1")).toBeNull();
    expect(nodeB.getCollectionEpoch("posts", "tenant-1")).toBe(4);

    nodeB.handleInvalidationPayload(
      JSON.stringify({
        pattern: null,
        tags: [],
        tenantId: "tenant-1",
        nodeId: "peer-node",
        timestamp: 2,
        collectionEpoch: { collection: "posts", tenantId: "tenant-1", value: 2 },
      }),
    );
    expect(nodeB.getCollectionEpoch("posts", "tenant-1")).toBe(4);
  });

  it("handles local operations and manual payload delivery without a registered transport", async () => {
    await nodeA.set("posts:list", ["local"], 60, "tenant-1");
    await expect(nodeA.delete("posts:list", "tenant-1")).resolves.toBe(true);
    expect(nodeA.getSync("posts:list", "tenant-1")).toBeNull();

    await nodeA.set("pages:list", ["p"], 60, "tenant-1");
    expect(() => nodeA.handleInvalidationPayload("{not valid json")).not.toThrow();
    expect(() =>
      nodeA.handleInvalidationPayload(
        JSON.stringify({
          pattern: "pages:*",
          tags: undefined,
          tenantId: "tenant-1",
          nodeId: "peer-node",
          timestamp: 1,
        }),
      ),
    ).not.toThrow();
    expect(nodeA.getSync("pages:list", "tenant-1")).toBeNull();
  });

  it("destroying a peer while the other still publishes does not throw", async () => {
    wireInvalidationTransport([nodeA, nodeB]);
    await nodeA.set("item:1", "v", 60, "tenant-1");

    await nodeB.destroy();

    await expect(nodeA.clearByPattern("item:*", "tenant-1")).resolves.toBeUndefined();
    expect(nodeA.getSync("item:1", "tenant-1")).toBeNull();
  });

  it("ignores malformed notification payloads cleanly and cleans up transport on destroy", async () => {
    const closeSpy = vi.fn().mockResolvedValue(undefined);
    nodeA.registerFallbackInvalidationTransport({
      publish: async () => {},
      close: closeSpy,
    });

    expect(() => nodeA.handleInvalidationPayload("{not valid json")).not.toThrow();

    await nodeA.destroy();
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });
});
