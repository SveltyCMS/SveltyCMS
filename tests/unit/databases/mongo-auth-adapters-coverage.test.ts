/**
 * @file tests/unit/databases/mongo-auth-adapters-coverage.test.ts
 * @description Tenant-scoped query coverage for the MongoDB auth adapters:
 * API key lookups/updates, session deletion/expiry/listing, and token
 * validation/legacy migration/unblocking.
 *
 * Features:
 * - Fake Mongoose models via `setModel` capture filters without a live database
 * - Legacy plaintext token rows migrate to the SHA-256 hash on read/validate
 * - Session and API-key filters carry the explicit tenantId into safeQuery
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BaseQueryOptions, DatabaseId, ISODateString } from "@src/databases/db-interface";
import { ApiKeyAdapter } from "@src/databases/mongodb/auth-api-key";
import { SessionAdapter } from "@src/databases/mongodb/auth-session";
import { TokenAdapter } from "@src/databases/mongodb/auth-token";
import { resetSafeQueryCache } from "@src/utils/security/safe-query";

beforeEach(() => {
  resetSafeQueryCache();
});

const apiKeyDoc = {
  _id: "key-1",
  name: "CI key",
  hash: "hash-1",
  prefix: "pk",
  userId: "u1",
  scopes: [],
  permissions: [],
  revoked: false,
  usageCount: 0,
  tenantId: "tenant-a",
};

function makeApiKeyAdapter() {
  const findOne = vi.fn((_filter: Record<string, unknown>) => ({
    lean: async () => apiKeyDoc,
  }));
  const findOneAndUpdate = vi.fn(
    (
      _filter: Record<string, unknown>,
      _update: Record<string, unknown>,
      _options?: Record<string, unknown>,
    ) => ({ lean: async () => apiKeyDoc }),
  );
  class FakeApiKeyModel {
    static findOne = findOne;
    static findOneAndUpdate = findOneAndUpdate;
  }
  const adapter = new ApiKeyAdapter();
  adapter.setModel({ models: { auth_api_keys: FakeApiKeyModel }, model: vi.fn() } as never);
  return { adapter, findOne, findOneAndUpdate };
}

describe("MongoDB ApiKeyAdapter tenant-scoped queries", () => {
  const tenantScope = { tenantId: "tenant-a" } as BaseQueryOptions;

  it("getApiKey and getApiKeyById pass tenant-aware filters", async () => {
    const { adapter, findOne } = makeApiKeyAdapter();

    const byHash = await adapter.getApiKey("hash-1", tenantScope);
    expect(byHash.success).toBe(true);
    if (byHash.success) expect(byHash.data).toMatchObject({ _id: "key-1" });
    expect(findOne.mock.calls[0][0]).toMatchObject({ hash: "hash-1", tenantId: "tenant-a" });

    const byId = await adapter.getApiKeyById("key-1" as DatabaseId, tenantScope);
    expect(byId.success).toBe(true);
    expect(findOne.mock.calls[1][0]).toMatchObject({ _id: "key-1", tenantId: "tenant-a" });
  });

  it("revokeApiKey and updateApiKeyUsage pass tenant-aware filters", async () => {
    const { adapter, findOneAndUpdate } = makeApiKeyAdapter();

    const revoked = await adapter.revokeApiKey("key-1" as DatabaseId, tenantScope);
    expect(revoked.success).toBe(true);
    expect(findOneAndUpdate.mock.calls[0][0]).toMatchObject({
      _id: "key-1",
      tenantId: "tenant-a",
    });

    const updated = await adapter.updateApiKeyUsage(
      "key-1" as DatabaseId,
      "127.0.0.1",
      tenantScope,
      {
        usageCount: 3,
        lastUsedAt: new Date("2026-01-02T00:00:00.000Z"),
      },
    );
    expect(updated.success).toBe(true);
    expect(findOneAndUpdate.mock.calls[1][0]).toMatchObject({
      _id: "key-1",
      tenantId: "tenant-a",
    });
    const update = findOneAndUpdate.mock.calls[1][1] as {
      $set: { lastUsedIp: string };
      $inc: { usageCount: number };
    };
    expect(update.$set.lastUsedIp).toBe("127.0.0.1");
    expect(update.$inc.usageCount).toBe(3);
  });
});

function makeSessionAdapter() {
  const sessionDoc = {
    _id: "s1",
    user_id: "u1",
    expires: new Date("2030-01-01T00:00:00.000Z"),
    tenantId: "tenant-a",
  };
  const findOneAndDelete = vi.fn(async (_filter: Record<string, unknown>) => ({ _id: "s1" }));
  const findOneAndUpdate = vi.fn(
    (
      _filter: Record<string, unknown>,
      _update: Record<string, unknown>,
      _options?: Record<string, unknown>,
    ) => ({ lean: async () => sessionDoc }),
  );
  const find = vi.fn((_filter: Record<string, unknown>) => ({
    lean: async () => [sessionDoc],
  }));
  class FakeSessionModel {
    static db = { startSession: vi.fn() };
    static findOneAndDelete = findOneAndDelete;
    static findOneAndUpdate = findOneAndUpdate;
    static find = find;
  }
  const adapter = new SessionAdapter();
  adapter.setModel({ models: { auth_sessions: FakeSessionModel }, model: vi.fn() } as never);
  return { adapter, findOneAndDelete, findOneAndUpdate, find };
}

describe("MongoDB SessionAdapter tenant-scoped coverage", () => {
  const tenantScope = { tenantId: "tenant-a" } as BaseQueryOptions;

  it("deleteSession and updateSessionExpiry resolve tenant options objects", async () => {
    const { adapter, findOneAndDelete, findOneAndUpdate } = makeSessionAdapter();

    const deleted = await adapter.deleteSession("s1" as DatabaseId, tenantScope);
    expect(deleted.success).toBe(true);
    expect(findOneAndDelete.mock.calls[0][0]).toMatchObject({
      _id: "s1",
      tenantId: "tenant-a",
    });

    const updated = await adapter.updateSessionExpiry(
      "s1" as DatabaseId,
      "2030-01-01T00:00:00.000Z" as ISODateString,
      tenantScope,
    );
    expect(updated.success).toBe(true);
    expect(findOneAndUpdate.mock.calls[0][0]).toMatchObject({
      _id: "s1",
      tenantId: "tenant-a",
    });
  });

  it("getActiveSessions and getAllActiveSessions scope their find queries", async () => {
    const { adapter, find } = makeSessionAdapter();

    const active = await adapter.getActiveSessions("u1" as DatabaseId, tenantScope);
    expect(active.success).toBe(true);
    if (!active.success) throw new Error(active.message);
    expect(active.data).toHaveLength(1);
    expect(active.data[0].expires).toBe("2030-01-01T00:00:00.000Z");
    expect(find.mock.calls[0][0]).toMatchObject({
      user_id: "u1",
      tenantId: "tenant-a",
      rotated: { $ne: true },
    });

    const all = await adapter.getAllActiveSessions(tenantScope);
    expect(all.success).toBe(true);
    if (!all.success) throw new Error(all.message);
    expect(all.data).toHaveLength(1);
    expect(find.mock.calls[1][0]).toMatchObject({ tenantId: "tenant-a" });
  });
});

const legacyToken = {
  _id: "legacy-1",
  token: "plain-token",
  user_id: "u1",
  email: "owner@example.test",
  type: "magic_link",
  expires: new Date(Date.now() + 60_000),
  blocked: false,
  tenantId: "tenant-a",
};

function makeTokenAdapter() {
  const findOne = vi.fn(
    (
      _filter: Record<string, unknown>,
    ): { lean: () => Promise<Record<string, unknown> | null> } => ({
      lean: async () => null,
    }),
  );
  const updateOne = vi.fn(
    async (_filter: Record<string, unknown>, _update: Record<string, unknown>) => ({}),
  );
  const updateMany = vi.fn(
    async (_filter: Record<string, unknown>, _update: Record<string, unknown>) => ({
      modifiedCount: 2,
    }),
  );
  class FakeTokenModel {
    static findOne = findOne;
    static updateOne = updateOne;
    static updateMany = updateMany;
  }
  const adapter = new TokenAdapter();
  adapter.setModel({ models: { auth_tokens: FakeTokenModel }, model: vi.fn() } as never);
  return { adapter, findOne, updateOne, updateMany };
}

describe("MongoDB TokenAdapter tenant-scoped coverage", () => {
  const tenantScope = { tenantId: "tenant-a" } as BaseQueryOptions;

  it("validateToken hashes the lookup and migrates a legacy plaintext row", async () => {
    const { adapter, findOne, updateOne } = makeTokenAdapter();
    findOne
      .mockReturnValueOnce({ lean: async () => null })
      .mockReturnValueOnce({ lean: async () => legacyToken });

    const res = await adapter.validateToken(
      "plain-token",
      "u1" as DatabaseId,
      "magic_link",
      tenantScope,
    );

    expect(res.success).toBe(true);
    if (!res.success) throw new Error(res.message);
    expect(res.data.success).toBe(true);
    expect(findOne).toHaveBeenCalledTimes(2);
    expect(findOne.mock.calls[0][0]).toMatchObject({ tenantId: "tenant-a" });
    expect(String(findOne.mock.calls[0][0].token)).toMatch(/^[0-9a-f]{64}$/);
    expect(findOne.mock.calls[1][0]).toMatchObject({ token: "plain-token", tenantId: "tenant-a" });
    expect(updateOne).toHaveBeenCalledWith(
      { _id: "legacy-1" },
      { $set: { token: expect.stringMatching(/^[0-9a-f]{64}$/) } },
    );
  });

  it("getTokenByValue hashes the token and migrates a legacy plaintext row", async () => {
    const { adapter, findOne, updateOne } = makeTokenAdapter();
    const legacy = { ...legacyToken, _id: "legacy-2", token: "plain-token-2" };
    findOne
      .mockReturnValueOnce({ lean: async () => null })
      .mockReturnValueOnce({ lean: async () => legacy });

    const res = await adapter.getTokenByValue("plain-token-2", tenantScope);

    expect(res.success).toBe(true);
    if (!res.success) throw new Error(res.message);
    expect(res.data?.token).toMatch(/^[0-9a-f]{64}$/);
    expect(findOne).toHaveBeenCalledTimes(2);
    expect(findOne.mock.calls[0][0]).toMatchObject({ tenantId: "tenant-a" });
    expect(String(findOne.mock.calls[0][0].token)).toMatch(/^[0-9a-f]{64}$/);
    expect(findOne.mock.calls[1][0]).toMatchObject({
      token: "plain-token-2",
      tenantId: "tenant-a",
    });
    expect(updateOne).toHaveBeenCalledTimes(1);
  });

  it("unblockTokens applies a tenant-scoped updateMany", async () => {
    const { adapter, updateMany } = makeTokenAdapter();

    const res = await adapter.unblockTokens(["t1", "t2"] as DatabaseId[], tenantScope);

    expect(res.success).toBe(true);
    if (!res.success) throw new Error(res.message);
    expect(res.data.modifiedCount).toBe(2);
    expect(updateMany).toHaveBeenCalledWith(
      { _id: { $in: ["t1", "t2"] }, tenantId: "tenant-a" },
      { blocked: false },
    );
  });
});
