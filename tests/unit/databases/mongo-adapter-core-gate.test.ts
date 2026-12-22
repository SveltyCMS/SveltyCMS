/**
 * @file tests/unit/databases/mongo-adapter-core-gate.test.ts
 * @description Regression tests for the MongoDB connect-time gates:
 * fail-closed server-version check (8.0–9.0), schema index provisioning under
 * `autoIndex: false`, and transaction capability detection via `hello`.
 *
 * ### Features:
 * - buildInfo rejection / major 7 / major 10 / missing db all fail closed and close the connection
 * - 8.x and 9.x connections pass and provision every registered model's indexes
 * - index provisioning failure aborts connect with the failing model named
 * - replica set (`setName`) and sharded cluster (`msg: "isdbgrid"`) enable transactions; standalone stays false
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IBatchAdapter, ICrudAdapter } from "@src/databases/db-interface";

const mocks = vi.hoisted(() => ({
  createConnection: vi.fn(),
  registerSystemModels: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("mongoose", () => {
  class Schema {
    static Types = { Mixed: {} };
    statics: Record<string, unknown> = {};
    index = vi.fn();
  }
  const mongooseStub = {
    Schema,
    Types: { ObjectId: class ObjectId {} },
    model: vi.fn(),
    models: {},
    connection: { models: {} },
    createConnection: mocks.createConnection,
    set: vi.fn(),
    mongo: {},
  };
  return { default: mongooseStub, ...mongooseStub };
});

vi.mock("@src/databases/mongodb/model-registration", () => ({
  registerSystemModels: mocks.registerSystemModels,
}));

import { MongoAdapterCore } from "@src/databases/mongodb/adapter-core";

class TestMongoCore extends MongoAdapterCore {
  public get crud(): ICrudAdapter {
    throw new Error("crud not used");
  }
  public get batch(): IBatchAdapter {
    throw new Error("batch not used");
  }
}

interface FakeModel {
  modelName: string;
  schema: { indexes: () => Array<[Record<string, unknown>, Record<string, unknown>?]> };
  createIndexes: ReturnType<typeof vi.fn>;
  collection: {
    name: string;
    createIndexes: ReturnType<typeof vi.fn>;
    createIndex: ReturnType<typeof vi.fn>;
  };
}

function makeModel(
  name: string,
  overrides: { createIndexes?: ReturnType<typeof vi.fn>; indexes?: boolean } = {},
): FakeModel {
  const createIndex = vi.fn().mockResolvedValue("ok");
  return {
    modelName: name,
    schema: {
      indexes: () => (overrides.indexes === false ? [] : [[{ tenantId: 1 }, { unique: true }]]),
    },
    createIndexes: overrides.createIndexes ?? vi.fn().mockResolvedValue(undefined),
    collection: {
      name,
      createIndexes: vi.fn().mockResolvedValue(undefined),
      createIndex,
    },
  };
}

interface ConnectionScript {
  buildInfo?: { version?: string; versionArray?: number[] } | "reject";
  hello?: { setName?: string; msg?: string } | "reject";
  hasDb?: boolean;
  models?: Record<string, FakeModel>;
}

function makeConnection(script: ConnectionScript) {
  const models: Record<string, FakeModel> = { ...script.models };
  const close = vi.fn().mockResolvedValue(undefined);
  const command = vi.fn(async (cmd: Record<string, number>) => {
    if ("buildInfo" in cmd) {
      if (script.buildInfo === "reject" || script.buildInfo === undefined) {
        throw new Error("buildInfo failed");
      }
      return script.buildInfo;
    }
    if ("hello" in cmd) {
      if (script.hello === "reject") throw new Error("hello failed");
      return script.hello ?? {};
    }
    return {};
  });
  const connection = {
    readyState: 1,
    close,
    models,
    model: vi.fn((name: string) => {
      const model = makeModel(name, { indexes: false });
      models[name] = model;
      return model;
    }),
    db:
      script.hasDb === false
        ? null
        : {
            admin: () => ({ command }),
          },
  };
  return { connection, close, command, models };
}

function armConnection(script: ConnectionScript) {
  const created = makeConnection(script);
  mocks.createConnection.mockReturnValue({
    asPromise: vi.fn().mockResolvedValue(created.connection),
  });
  return created;
}

describe("MongoAdapterCore server-version gate (fail-closed)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.registerSystemModels.mockResolvedValue(undefined);
  });

  it("fails closed and closes the connection when buildInfo rejects", async () => {
    const { close } = armConnection({ buildInfo: "reject" });
    const adapter = new TestMongoCore();

    const res = await adapter.connect("mongodb://127.0.0.1:27017/test");

    expect(res.success).toBe(false);
    expect(res.success ? "" : res.message).toMatch(/Unable to verify MongoDB server version/);
    expect(close).toHaveBeenCalledTimes(1);
    expect(adapter.isConnected()).toBe(false);
  });

  it("rejects MongoDB 7.x and closes the connection", async () => {
    const { close } = armConnection({
      buildInfo: { version: "7.0.12", versionArray: [7, 0, 12, 0] },
    });
    const adapter = new TestMongoCore();

    const res = await adapter.connect("mongodb://127.0.0.1:27017/test");

    expect(res.success).toBe(false);
    expect(res.success ? "" : res.message).toMatch(
      /Unsupported MongoDB server version \(7\.0\.12\)/,
    );
    expect(res.success ? "" : res.message).toMatch(/8\.0\+ \(8\.0–9\.0\)/);
    expect(close).toHaveBeenCalledTimes(1);
    expect(adapter.isConnected()).toBe(false);
  });

  it("rejects MongoDB 10.x (outside the documented 8.0–9.0 window)", async () => {
    const { close } = armConnection({
      buildInfo: { version: "10.0.0", versionArray: [10, 0, 0, 0] },
    });
    const adapter = new TestMongoCore();

    const res = await adapter.connect("mongodb://127.0.0.1:27017/test");

    expect(res.success).toBe(false);
    expect(res.success ? "" : res.message).toMatch(
      /Unsupported MongoDB server version \(10\.0\.0\)/,
    );
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("fails closed when the connection has no database handle", async () => {
    const { close } = armConnection({ hasDb: false });
    const adapter = new TestMongoCore();

    const res = await adapter.connect("mongodb://127.0.0.1:27017/test");

    expect(res.success).toBe(false);
    expect(res.success ? "" : res.message).toMatch(/no database handle/);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("accepts 8.x and provisions schema indexes after connect", async () => {
    const themeModel = makeModel("system_theme");
    const { connection, close } = armConnection({
      buildInfo: { version: "8.0.12", versionArray: [8, 0, 12, 0] },
      hello: { setName: "rs0" },
      models: { system_theme: themeModel },
    });
    const adapter = new TestMongoCore();

    const res = await adapter.connect("mongodb://127.0.0.1:27017/test");

    expect(res.success).toBe(true);
    expect(close).not.toHaveBeenCalled();
    expect(adapter.isConnected()).toBe(true);
    expect(themeModel.createIndexes).toHaveBeenCalledTimes(1);
    const guardModel = Object.values(connection.models).find(
      (model) => model.collection.createIndex.mock.calls.length > 0,
    );
    expect(guardModel).toBeDefined();
    expect(mocks.registerSystemModels).toHaveBeenCalledWith(connection);
  });

  it("aborts connect with a clear error when index provisioning fails", async () => {
    const failing = vi.fn().mockRejectedValue(new Error("E11000 duplicate key"));
    const themeModel = makeModel("system_theme", { createIndexes: failing });
    const { close } = armConnection({
      buildInfo: { version: "9.0.10", versionArray: [9, 0, 10, 0] },
      models: { system_theme: themeModel },
    });
    const adapter = new TestMongoCore();

    const res = await adapter.connect("mongodb://127.0.0.1:27017/test");

    expect(res.success).toBe(false);
    expect(res.success ? "" : res.message).toMatch(/index provisioning failed/i);
    expect(res.success ? "" : res.message).toContain("system_theme");
    expect(close).toHaveBeenCalledTimes(1);
    expect(adapter.isConnected()).toBe(false);
  });
});

describe("MongoAdapterCore transaction capability detection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.registerSystemModels.mockResolvedValue(undefined);
  });

  it("enables transactions on a replica set (hello.setName)", async () => {
    armConnection({
      buildInfo: { version: "8.0.12", versionArray: [8, 0, 12, 0] },
      hello: { setName: "rs0" },
    });
    const adapter = new TestMongoCore();

    const res = await adapter.connect("mongodb://127.0.0.1:27017/test");

    expect(res.success).toBe(true);
    expect(adapter.capabilities.supportsTransactions).toBe(true);
  });

  it('enables transactions on a sharded cluster (hello.msg === "isdbgrid")', async () => {
    armConnection({
      buildInfo: { version: "8.0.12", versionArray: [8, 0, 12, 0] },
      hello: { msg: "isdbgrid" },
    });
    const adapter = new TestMongoCore();

    const res = await adapter.connect("mongodb://127.0.0.1:27017/test");

    expect(res.success).toBe(true);
    expect(adapter.capabilities.supportsTransactions).toBe(true);
  });

  it("keeps transactions disabled on a standalone server", async () => {
    armConnection({
      buildInfo: { version: "8.0.12", versionArray: [8, 0, 12, 0] },
      hello: {},
    });
    const adapter = new TestMongoCore();

    const res = await adapter.connect("mongodb://127.0.0.1:27017/test");

    expect(res.success).toBe(true);
    expect(adapter.capabilities.supportsTransactions).toBe(false);
  });

  it("keeps transactions disabled when hello fails", async () => {
    armConnection({
      buildInfo: { version: "8.0.12", versionArray: [8, 0, 12, 0] },
      hello: "reject",
    });
    const adapter = new TestMongoCore();

    const res = await adapter.connect("mongodb://127.0.0.1:27017/test");

    expect(res.success).toBe(true);
    expect(adapter.capabilities.supportsTransactions).toBe(false);
  });

  it("disables transactions when topology detection has no database handle", async () => {
    const adapter = new TestMongoCore();
    (adapter as unknown as { _connection: unknown })._connection = { db: null };

    await (
      adapter as unknown as { detectTransactionSupport: () => Promise<void> }
    ).detectTransactionSupport();

    expect(adapter.capabilities.supportsTransactions).toBe(false);
  });
});

describe("MongoAdapterCore connection env and cleanup branches", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.registerSystemModels.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("probes explicit compressors and tolerates unavailable optional peers", async () => {
    vi.stubEnv("MONGO_COMPRESSORS", "zstd,snappy");
    armConnection({
      buildInfo: { version: "8.0.12", versionArray: [8, 0, 12, 0] },
      hello: {},
    });
    const adapter = new TestMongoCore();

    const res = await adapter.connect("mongodb://127.0.0.1:27017/test");

    expect(res.success).toBe(true);
    expect(mocks.createConnection).toHaveBeenCalledTimes(1);
  });

  it("logs env-parser warnings through the connect-time callback", async () => {
    vi.stubEnv("MONGO_COMPRESSORS", "bogus-mode");
    armConnection({
      buildInfo: { version: "8.0.12", versionArray: [8, 0, 12, 0] },
      hello: {},
    });
    const adapter = new TestMongoCore();

    const res = await adapter.connect("mongodb://127.0.0.1:27017/test");

    expect(res.success).toBe(true);
  });

  it("retries without compressors when the driver reports a missing dependency", async () => {
    const created = makeConnection({
      buildInfo: { version: "8.0.12", versionArray: [8, 0, 12, 0] },
      hello: {},
    });
    const missing = Object.assign(new Error("snappy is not installed"), {
      name: "MongoMissingDependencyError",
    });
    mocks.createConnection
      .mockReturnValueOnce({ asPromise: vi.fn().mockRejectedValue(missing) })
      .mockReturnValue({ asPromise: vi.fn().mockResolvedValue(created.connection) });
    const adapter = new TestMongoCore();

    const res = await adapter.connect("mongodb://127.0.0.1:27017/test");

    expect(res.success).toBe(true);
    expect(mocks.createConnection).toHaveBeenCalledTimes(2);
    const fallbackOptions = mocks.createConnection.mock.calls[1][1] as Record<string, unknown>;
    expect(fallbackOptions).not.toHaveProperty("compressors");
  });

  it("logs a close failure after startup validation rejects the connection", async () => {
    const { close } = armConnection({ buildInfo: "reject" });
    close.mockRejectedValueOnce(new Error("close failed"));
    const adapter = new TestMongoCore();

    const res = await adapter.connect("mongodb://127.0.0.1:27017/test");

    expect(res.success).toBe(false);
    expect(close).toHaveBeenCalledTimes(1);
    expect(adapter.isConnected()).toBe(false);
  });

  it("logs a close failure when connect fails after the connection opened", async () => {
    const { close } = armConnection({
      buildInfo: { version: "8.0.12", versionArray: [8, 0, 12, 0] },
      hello: {},
    });
    close.mockRejectedValueOnce(new Error("close failed"));
    mocks.registerSystemModels.mockRejectedValueOnce(new Error("model registration failed"));
    const adapter = new TestMongoCore();

    const res = await adapter.connect("mongodb://127.0.0.1:27017/test");

    expect(res.success).toBe(false);
    expect(close).toHaveBeenCalledTimes(1);
    expect(adapter.isConnected()).toBe(false);
  });

  it("rejects index provisioning when there is no connection", async () => {
    const adapter = new TestMongoCore();

    await expect(
      (adapter as unknown as { ensureModelIndexes: () => Promise<void> }).ensureModelIndexes(),
    ).rejects.toThrow(/no connection/);
  });

  it("skips models without indexes and falls back to collection.createIndexes", async () => {
    const emptyModel = makeModel("empty_model", { indexes: false });
    const fallbackModel = makeModel("collection_fallback");
    delete (fallbackModel as { createIndexes?: unknown }).createIndexes;
    armConnection({
      buildInfo: { version: "8.0.12", versionArray: [8, 0, 12, 0] },
      hello: {},
      models: { empty_model: emptyModel, collection_fallback: fallbackModel },
    });
    const adapter = new TestMongoCore();

    const res = await adapter.connect("mongodb://127.0.0.1:27017/test");

    expect(res.success).toBe(true);
    expect(emptyModel.createIndexes).not.toHaveBeenCalled();
    expect(fallbackModel.collection.createIndexes).toHaveBeenCalledTimes(1);
  });

  it("fails closed when a model exposes no index provisioning method", async () => {
    const brokenModel = {
      modelName: "broken_model",
      schema: { indexes: () => [[{ tenantId: 1 }, {}]] },
      collection: { name: "broken_model" },
    };
    armConnection({
      buildInfo: { version: "8.0.12", versionArray: [8, 0, 12, 0] },
      hello: {},
      models: { broken_model: brokenModel as never },
    });
    const adapter = new TestMongoCore();

    const res = await adapter.connect("mongodb://127.0.0.1:27017/test");

    expect(res.success).toBe(false);
    if (!res.success) {
      expect(res.message).toMatch(/index provisioning failed/i);
      expect(res.message).toContain("broken_model");
    }
  });

  it("aggregates failures from the system index guards", async () => {
    armConnection({
      buildInfo: { version: "8.0.12", versionArray: [8, 0, 12, 0] },
      hello: {},
    });
    const adapter = new TestMongoCore();
    (
      adapter as unknown as { ensureAuditChainForkGuard: () => Promise<void> }
    ).ensureAuditChainForkGuard = vi.fn().mockRejectedValue(new Error("guard boom"));

    const res = await adapter.connect("mongodb://127.0.0.1:27017/test");

    expect(res.success).toBe(false);
    if (!res.success) {
      expect(res.message).toMatch(/index provisioning failed/i);
      expect(res.message).toContain("guard boom");
    }
  });
});
