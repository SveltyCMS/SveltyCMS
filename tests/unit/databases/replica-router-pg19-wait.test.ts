/**
 * @file tests/unit/databases/replica-router-pg19-wait.test.ts
 * @description End-to-end router test for PostgreSQL 19 `WAIT FOR LSN`: a real
 * PostgreSQLAdapter wired as a replica executes WAIT FOR LSN on its own connection
 * (`getSql("read") === this.sql`), serves the read, and records rywHits only on success.
 *
 * Features:
 * - Replica adapter marked by the router, WAIT FOR LSN executed on its own pool
 * - Primary is not used when the standby synchronizes
 * - Wait failure falls back to primary without counting rywHits
 * - shouldReadPrimary is side-effect free
 */

import { describe, expect, it, vi } from "vitest";
import {
  createReplicaRouterAdapter,
  ReplicaRouterAdapter,
} from "@src/databases/core/replica-router";
import { PostgreSQLAdapter } from "@src/databases/postgresql/postgres-adapter";
import type { IDBAdapter } from "@src/databases/db-interface";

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
