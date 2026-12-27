/**
 * @file tests/unit/databases/replica-router.test.ts
 * @description Unit tests for the Read-Replica splitting and Read-Your-Writes (RYW)
 * consistency engine, plus the PostgreSQL 19 WAIT FOR LSN standby synchronization path.
 *
 * Features:
 * - Factory & zero-overhead mode and read/write routing
 * - ReadYourWritesTracker and client-scoped primary pinning
 * - Round-robin / least-connections load balancing and failover fallback
 * - PostgreSQL 19 WAIT FOR LSN execution on the replica's own connection
 * - Transaction affinity to primary and replica failure fallback
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  createReplicaRouterAdapter,
  ReadYourWritesTracker,
  ReplicaNode,
  ReplicaPool,
  ReplicaRouterAdapter,
} from "@src/databases/core/replica-router";
import type { IDBAdapter } from "@src/databases/db-interface";
import { PostgreSQLAdapter } from "@src/databases/postgresql/postgres-adapter";

describe("replica-router", () => {
  describe("Read-Replica Router & Consistency Engine", () => {
    let mockPrimary: any;
    let mockReplica1: any;
    let mockReplica2: any;

    beforeEach(() => {
      mockPrimary = {
        type: "postgresql",
        isConnected: vi.fn().mockReturnValue(true),
        connect: vi.fn().mockResolvedValue({ success: true, data: undefined }),
        disconnect: vi.fn().mockResolvedValue({ success: true, data: undefined }),
        getVersion: vi.fn().mockResolvedValue({ success: true, data: "16.2" }),
        getCapabilities: vi.fn().mockReturnValue({}),
        crud: {
          insert: vi.fn().mockResolvedValue({ success: true, data: { _id: "1" } }),
          update: vi.fn().mockResolvedValue({ success: true, data: { _id: "1" } }),
          delete: vi.fn().mockResolvedValue({ success: true, data: undefined }),
          findById: vi
            .fn()
            .mockResolvedValue({ success: true, data: { _id: "1", source: "primary" } }),
          findOne: vi
            .fn()
            .mockResolvedValue({ success: true, data: { _id: "1", source: "primary" } }),
          findMany: vi
            .fn()
            .mockResolvedValue({ success: true, data: [{ _id: "1", source: "primary" }] }),
          count: vi.fn().mockResolvedValue({ success: true, data: 1 }),
        },
        batch: {
          bulkInsert: vi.fn().mockResolvedValue({ success: true, data: [] }),
          bulkUpdate: vi.fn().mockResolvedValue({ success: true, data: [] }),
          bulkDelete: vi.fn().mockResolvedValue({ success: true, data: [] }),
        },
        auth: {
          getUserById: vi.fn().mockResolvedValue({ success: true, data: { _id: "u1" } }),
          createUser: vi.fn().mockResolvedValue({ success: true, data: { _id: "u1" } }),
        },
        content: {
          getNodeBySlug: vi.fn().mockResolvedValue({ success: true, data: { _id: "n1" } }),
          createNode: vi.fn().mockResolvedValue({ success: true, data: { _id: "n1" } }),
        },
        media: {},
        collection: {},
        system: {},
        monitoring: {},
        transaction: vi.fn().mockImplementation(async (cb: any) => cb({})),
      };

      mockReplica1 = {
        type: "postgresql",
        isConnected: vi.fn().mockReturnValue(true),
        connect: vi.fn().mockResolvedValue({ success: true, data: undefined }),
        disconnect: vi.fn().mockResolvedValue({ success: true, data: undefined }),
        crud: {
          findById: vi
            .fn()
            .mockResolvedValue({ success: true, data: { _id: "1", source: "replica1" } }),
          findOne: vi
            .fn()
            .mockResolvedValue({ success: true, data: { _id: "1", source: "replica1" } }),
          findMany: vi
            .fn()
            .mockResolvedValue({ success: true, data: [{ _id: "1", source: "replica1" }] }),
          count: vi.fn().mockResolvedValue({ success: true, data: 1 }),
        },
        auth: {
          getUserById: vi
            .fn()
            .mockResolvedValue({ success: true, data: { _id: "u1", source: "replica1" } }),
        },
        content: {
          getNodeBySlug: vi
            .fn()
            .mockResolvedValue({ success: true, data: { _id: "n1", source: "replica1" } }),
        },
      };

      mockReplica2 = {
        type: "postgresql",
        isConnected: vi.fn().mockReturnValue(true),
        connect: vi.fn().mockResolvedValue({ success: true, data: undefined }),
        disconnect: vi.fn().mockResolvedValue({ success: true, data: undefined }),
        crud: {
          findById: vi
            .fn()
            .mockResolvedValue({ success: true, data: { _id: "1", source: "replica2" } }),
          findOne: vi
            .fn()
            .mockResolvedValue({ success: true, data: { _id: "1", source: "replica2" } }),
          findMany: vi
            .fn()
            .mockResolvedValue({ success: true, data: [{ _id: "1", source: "replica2" }] }),
          count: vi.fn().mockResolvedValue({ success: true, data: 1 }),
        },
        auth: {
          getUserById: vi
            .fn()
            .mockResolvedValue({ success: true, data: { _id: "u1", source: "replica2" } }),
        },
        content: {
          getNodeBySlug: vi
            .fn()
            .mockResolvedValue({ success: true, data: { _id: "n1", source: "replica2" } }),
        },
      };
    });

    describe("Factory & Zero-Overhead Mode", () => {
      it("returns primary adapter unchanged when replicas array is empty or undefined", () => {
        const adapter1 = createReplicaRouterAdapter(mockPrimary as unknown as IDBAdapter);
        expect(adapter1).toBe(mockPrimary);

        const adapter2 = createReplicaRouterAdapter(mockPrimary as unknown as IDBAdapter, []);
        expect(adapter2).toBe(mockPrimary);
      });

      it("creates a ReplicaRouterAdapter when replicas are supplied", () => {
        const routed = createReplicaRouterAdapter(mockPrimary as unknown as IDBAdapter, [
          mockReplica1 as unknown as IDBAdapter,
        ]);
        expect(routed).toBeInstanceOf(ReplicaRouterAdapter);
      });
    });

    describe("ReadYourWritesTracker", () => {
      it("tracks writes per client and honors expiration window", async () => {
        const tracker = new ReadYourWritesTracker();
        expect(tracker.hasRecentWrite("t1", "user-1", 1000)).toBe(false);

        tracker.recordWrite("t1", "user-1");
        expect(tracker.hasRecentWrite("t1", "user-1", 1000)).toBe(true);
        expect(tracker.hasRecentWrite("t1", "other-user", 1000)).toBe(false);

        // Window expiration
        expect(tracker.hasRecentWrite("t1", "user-1", -1)).toBe(false);
      });

      it("ignores writes without client identifier", () => {
        const tracker = new ReadYourWritesTracker();
        tracker.recordWrite("t1", undefined);
        expect(tracker.hasRecentWrite("t1", undefined, 1000)).toBe(false);
      });
    });

    describe("Load Balancing & Routing", () => {
      it("routes mutations strictly to primary and reads to replicas round-robin", async () => {
        const routed = createReplicaRouterAdapter(
          mockPrimary as unknown as IDBAdapter,
          [mockReplica1 as unknown as IDBAdapter, mockReplica2 as unknown as IDBAdapter],
          { loadBalancing: "round-robin" },
        );

        // 1. Write -> Primary
        await routed.crud.insert("posts", { title: "New" } as any, { tenantId: "t1" as any });
        expect(mockPrimary.crud.insert).toHaveBeenCalledTimes(1);

        // 2. Read 1 -> Replica 1
        const res1 = await routed.crud.findOne(
          "posts",
          { _id: "1" as any },
          { tenantId: "t1" as any },
        );
        expect((res1 as any).data).toMatchObject({ source: "replica1" });
        expect(mockReplica1.crud.findOne).toHaveBeenCalledTimes(1);

        // 3. Read 2 -> Replica 2
        const res2 = await routed.crud.findOne(
          "posts",
          { _id: "1" as any },
          { tenantId: "t1" as any },
        );
        expect((res2 as any).data).toMatchObject({ source: "replica2" });
        expect(mockReplica2.crud.findOne).toHaveBeenCalledTimes(1);

        // 4. Read 3 -> Replica 1 (wrap around)
        const res3 = await routed.crud.findOne(
          "posts",
          { _id: "1" as any },
          { tenantId: "t1" as any },
        );
        expect((res3 as any).data).toMatchObject({ source: "replica1" });
      });

      it("honors least-connections load balancing", async () => {
        const node1 = new ReplicaNode("r1", mockReplica1 as unknown as IDBAdapter, {});
        const node2 = new ReplicaNode("r2", mockReplica2 as unknown as IDBAdapter, {});
        node1.activeQueries = 5;
        node2.activeQueries = 1;

        const pool = new ReplicaPool([node1, node2], "least-connections");
        const selected = pool.selectReplica();
        expect(selected?.id).toBe("r2");
      });
    });

    describe("Read-Your-Writes (RYW) Consistency", () => {
      it("routes subsequent reads from same client to primary after a mutation", async () => {
        const routed = createReplicaRouterAdapter(
          mockPrimary as unknown as IDBAdapter,
          [mockReplica1 as unknown as IDBAdapter],
          { readYourWritesWindowMs: 2000 },
        );

        const clientId = "client-editor-99";

        // Write with client ID
        await routed.crud.update(
          "posts",
          "1" as any,
          { title: "Updated" } as any,
          {
            tenantId: "t1" as any,
            clientId,
          } as any,
        );

        // Immediate read from same client -> must hit primary!
        const readRes = await routed.crud.findOne("posts", { _id: "1" as any }, {
          tenantId: "t1" as any,
          clientId,
        } as any);

        expect((readRes as any).data).toMatchObject({ source: "primary" });
        expect(mockPrimary.crud.findOne).toHaveBeenCalledTimes(1);
        expect(mockReplica1.crud.findOne).not.toHaveBeenCalled();

        // Read from a different client -> hits replica!
        const otherRead = await routed.crud.findOne("posts", { _id: "1" as any }, {
          tenantId: "t1" as any,
          clientId: "client-other",
        } as any);
        expect((otherRead as any).data).toMatchObject({ source: "replica1" });
        expect(mockReplica1.crud.findOne).toHaveBeenCalledTimes(1);
      });

      it("synchronizes PG 19 standby replica via waitForReplicaLsn instead of pinning to primary", async () => {
        mockPrimary.supportsPg19Features = true;
        mockPrimary.getCurrentWalLsn = vi.fn().mockResolvedValue("0/16B3748");
        mockReplica1.waitForReplicaLsn = vi.fn().mockResolvedValue(true);

        const routed = createReplicaRouterAdapter(
          mockPrimary as unknown as IDBAdapter,
          [mockReplica1 as unknown as IDBAdapter],
          { readYourWritesWindowMs: 1500 },
        );

        const clientId = "client-pg19-lsn";
        await routed.crud.update(
          "posts",
          "1" as any,
          { title: "PG19 RYW" } as any,
          { tenantId: "t1" as any, clientId } as any,
        );
        expect(mockPrimary.getCurrentWalLsn).toHaveBeenCalledTimes(1);

        const readRes = await routed.crud.findOne("posts", { _id: "1" as any }, {
          tenantId: "t1" as any,
          clientId,
        } as any);

        expect(mockReplica1.waitForReplicaLsn).toHaveBeenCalledWith("0/16B3748", 1500);
        expect((readRes as any).data).toMatchObject({ source: "replica1" });
        expect(mockPrimary.crud.findOne).not.toHaveBeenCalled();
      });
    });

    describe("Transaction Affinity & Fallback", () => {
      it("pins all operations inside transaction to primary", async () => {
        const routed = createReplicaRouterAdapter(mockPrimary as unknown as IDBAdapter, [
          mockReplica1 as unknown as IDBAdapter,
        ]);

        await routed.transaction(async () => {
          // Query inside transaction
          await routed.crud.findOne("posts", { _id: "1" as any }, { tenantId: "t1" as any });
          return { success: true, data: undefined };
        });

        expect(mockPrimary.crud.findOne).toHaveBeenCalledTimes(1);
        expect(mockReplica1.crud.findOne).not.toHaveBeenCalled();
      });

      it("falls back to primary when replica encounters an unexpected failure", async () => {
        mockReplica1.crud.findOne.mockRejectedValueOnce(new Error("Replica DB timeout"));

        const routed = createReplicaRouterAdapter(mockPrimary as unknown as IDBAdapter, [
          mockReplica1 as unknown as IDBAdapter,
        ]);

        const res = await routed.crud.findOne(
          "posts",
          { _id: "1" as any },
          { tenantId: "t1" as any },
        );
        expect(res.success).toBe(true);
        expect((res as any).data).toMatchObject({ source: "primary" });

        const stats = (routed as ReplicaRouterAdapter).getReplicaStats();
        expect(stats.failoverHits).toBe(1);
      });
    });
  });
});

describe("replica-router-pg19-wait", () => {
  interface StubPrimary {
    type: string;
    isConnected: () => boolean;
    connect: () => Promise<{ success: true; data: undefined }>;
    disconnect: () => Promise<{ success: true; data: undefined }>;
    getVersion: () => Promise<{ success: true; data: string }>;
    getCapabilities: () => Record<string, never>;
    crud: Record<string, never>;
    batch: Record<string, never>;
    auth: Record<string, never>;
    content: Record<string, never>;
    media: Record<string, never>;
    collection: Record<string, never>;
    system: Record<string, never>;
    monitoring: Record<string, never>;
    supportsPg19Features: boolean;
    getCurrentWalLsn: ReturnType<typeof vi.fn>;
  }

  function makePrimary(lsn: string | null = "0/16B3748"): StubPrimary {
    return {
      type: "postgresql",
      isConnected: () => true,
      connect: async () => ({ success: true, data: undefined }),
      disconnect: async () => ({ success: true, data: undefined }),
      getVersion: async () => ({ success: true, data: "PostgreSQL 19.0" }),
      getCapabilities: () => ({}),
      crud: {},
      batch: {},
      auth: {},
      content: {},
      media: {},
      collection: {},
      system: {},
      monitoring: {},
      supportsPg19Features: true,
      getCurrentWalLsn: vi.fn(async () => lsn),
    };
  }

  function makeReplica(unsafeResult: unknown): {
    replica: PostgreSQLAdapter;
    unsafe: ReturnType<typeof vi.fn>;
  } {
    const unsafe = vi.fn(async () => unsafeResult);
    const replica = new PostgreSQLAdapter();
    const internals = replica as unknown as {
      sql: { unsafe: ReturnType<typeof vi.fn> };
      connected: boolean;
      _serverVersionNum: number;
    };
    internals.sql = { unsafe };
    internals.connected = true;
    internals._serverVersionNum = 190000;
    return { replica, unsafe };
  }

  describe("ReplicaRouterAdapter + PostgreSQL 19 WAIT FOR LSN", () => {
    it("waits on the replica's own connection and serves the read from the standby", async () => {
      const primary = makePrimary();
      const { replica, unsafe } = makeReplica([{ status: "success" }]);
      const routed = createReplicaRouterAdapter(
        primary as unknown as IDBAdapter,
        [replica as unknown as IDBAdapter],
        { readYourWritesWindowMs: 1500 },
      ) as ReplicaRouterAdapter;

      await routed.executeWrite(async () => ({ success: true, data: { ok: true } }), {
        clientId: "editor-pg19",
      });
      expect(primary.getCurrentWalLsn).toHaveBeenCalledTimes(1);
      expect(replica.isReadReplica).toBe(true);
      expect(replica.getSql("read")).toBe(
        (replica as unknown as { sql: { unsafe: ReturnType<typeof vi.fn> } }).sql,
      );

      // The decision helper must not count an RYW hit before the wait/read runs.
      expect(routed.shouldReadPrimary({ clientId: "editor-pg19" })).toBe(true);
      expect(routed.getReplicaStats().rywHits).toBe(0);

      const primaryRead = vi.fn(async (): Promise<{ success: true; data: string }> => ({
        success: true,
        data: "primary",
      }));
      const replicaRead = vi.fn(
        async (adapter: IDBAdapter): Promise<{ success: true; data: string }> => ({
          success: true,
          data: adapter === (replica as unknown as IDBAdapter) ? "replica" : "wrong-adapter",
        }),
      );

      const result = await routed.executeRead("test.read", replicaRead, {
        clientId: "editor-pg19",
      });

      expect(result).toEqual({ success: true, data: "replica" });
      expect(replicaRead).toHaveBeenCalledTimes(1);
      expect(primaryRead).not.toHaveBeenCalled();
      expect(unsafe).toHaveBeenCalledWith(
        "WAIT FOR LSN '0/16B3748' WITH (TIMEOUT '1500ms', NO_THROW)",
      );

      const stats = routed.getReplicaStats();
      expect(stats.primaryWrites).toBe(1);
      expect(stats.primaryReads).toBe(0);
      expect(stats.replicaReads).toBe(1);
      expect(stats.rywHits).toBe(1);
    });

    it("falls back to the primary without counting rywHits when WAIT FOR LSN fails", async () => {
      const primary = makePrimary();
      const { replica, unsafe } = makeReplica([{ status: "timeout" }]);
      const routed = createReplicaRouterAdapter(
        primary as unknown as IDBAdapter,
        [replica as unknown as IDBAdapter],
        { readYourWritesWindowMs: 1500 },
      ) as ReplicaRouterAdapter;

      await routed.executeWrite(async () => ({ success: true, data: { ok: true } }), {
        clientId: "editor-pg19-fail",
      });

      const replicaRead = vi.fn(async (): Promise<{ success: true; data: string }> => ({
        success: true,
        data: "replica",
      }));
      const primaryRead = vi.fn(async (): Promise<{ success: true; data: string }> => ({
        success: true,
        data: "primary",
      }));

      const result = await routed.executeRead(
        "test.read",
        async (adapter) => {
          if (adapter === (primary as unknown as IDBAdapter)) return primaryRead();
          return replicaRead();
        },
        { clientId: "editor-pg19-fail" },
      );

      expect(result).toEqual({ success: true, data: "primary" });
      expect(unsafe).toHaveBeenCalledWith(
        "WAIT FOR LSN '0/16B3748' WITH (TIMEOUT '1500ms', NO_THROW)",
      );
      expect(replicaRead).not.toHaveBeenCalled();
      expect(primaryRead).toHaveBeenCalledTimes(1);

      const stats = routed.getReplicaStats();
      expect(stats.primaryReads).toBe(1);
      expect(stats.replicaReads).toBe(0);
      expect(stats.rywHits).toBe(0);
    });
  });
});
