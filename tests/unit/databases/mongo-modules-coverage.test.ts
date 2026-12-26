/**
 * @file tests/unit/databases/mongo-modules-coverage.test.ts
 * @description Branch coverage for MongoDB adapter modules: homogeneous
 * batchUpdate write-concern resolution, session MFA metadata/rotation,
 * auth-model setup and role model lookup, adapter queryBuilder wiring, and the
 * theme schema default id generator.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import type { BaseEntity, DatabaseId, ISODateString } from "@src/databases/db-interface";
import { MongoBatchModule } from "@src/databases/mongodb/batch-module";
import { SessionAdapter } from "@src/databases/mongodb/auth-module";
import { MongoAuthModule } from "@src/databases/mongodb/auth-module";
import { MongoDBAdapter } from "@src/databases/mongodb/mongo-db-adapter";
import { normalizeCollectionName } from "@src/databases/mongodb/mongodb-utils";
import "@src/databases/mongodb/system-entities";

const originalMongoWriteConcern = process.env.MONGO_WRITE_CONCERN;
const originalMongoDbWriteConcern = process.env.MONGODB_WRITE_CONCERN;

afterEach(() => {
  if (originalMongoWriteConcern === undefined) delete process.env.MONGO_WRITE_CONCERN;
  else process.env.MONGO_WRITE_CONCERN = originalMongoWriteConcern;
  if (originalMongoDbWriteConcern === undefined) delete process.env.MONGODB_WRITE_CONCERN;
  else process.env.MONGODB_WRITE_CONCERN = originalMongoDbWriteConcern;
  vi.restoreAllMocks();
});

describe("MongoBatchModule homogeneous bulkUpdate", () => {
  function makeBatch() {
    const updateMany = vi.fn().mockResolvedValue({ modifiedCount: 2 });
    const batch = new MongoBatchModule({ getModel: () => ({ updateMany }) } as never);
    const updates = [
      { id: "1" as DatabaseId, data: { status: "published" } },
      { id: "2" as DatabaseId, data: { status: "published" } },
    ];
    return { batch, updateMany, updates };
  }

  it("applies explicit write-concern hints with strict: false", async () => {
    delete process.env.MONGO_WRITE_CONCERN;
    delete process.env.MONGODB_WRITE_CONCERN;
    const { batch, updateMany, updates } = makeBatch();

    const result = await batch.bulkUpdate("posts", updates, {
      hints: { mongo: { writeConcern: "majority" } },
    });

    expect(result.success).toBe(true);
    if (result.success) expect(result.data.modifiedCount).toBe(2);
    const options = updateMany.mock.calls[0][2] as Record<string, unknown>;
    expect(options.strict).toBe(false);
    expect(options.writeConcern).toEqual({ w: "majority" });
  });

  it("normalizes numeric and string env write concerns", async () => {
    process.env.MONGO_WRITE_CONCERN = " 2 ";
    let harness = makeBatch();
    await harness.batch.bulkUpdate("posts", harness.updates);
    expect((harness.updateMany.mock.calls[0][2] as Record<string, unknown>).writeConcern).toEqual({
      w: 2,
    });

    delete process.env.MONGO_WRITE_CONCERN;
    process.env.MONGODB_WRITE_CONCERN = "majority";
    harness = makeBatch();
    await harness.batch.bulkUpdate("posts", harness.updates);
    expect((harness.updateMany.mock.calls[0][2] as Record<string, unknown>).writeConcern).toEqual({
      w: "majority",
    });
  });

  it("omits writeConcern when neither hints nor env provide one", async () => {
    delete process.env.MONGO_WRITE_CONCERN;
    delete process.env.MONGODB_WRITE_CONCERN;
    const { batch, updateMany, updates } = makeBatch();

    await batch.bulkUpdate("posts", updates, { hints: { mongo: { writeConcern: undefined } } });

    const options = updateMany.mock.calls[0][2] as Record<string, unknown>;
    expect(options).not.toHaveProperty("writeConcern");

    process.env.MONGO_WRITE_CONCERN = "   ";
    const blank = makeBatch();
    await blank.batch.bulkUpdate("posts", blank.updates);
    expect(blank.updateMany.mock.calls[0][2]).not.toHaveProperty("writeConcern");
  });
});

describe("SessionAdapter MFA metadata and rotation", () => {
  const createdSessions: Array<{ _id?: unknown }> = [];
  class FakeSessionModel {
    _id?: unknown;
    save = vi.fn(async () => {});
    static findById = vi.fn();
    static findOne = vi.fn();
    static updateOne = vi.fn();
    static db = { startSession: vi.fn() };

    constructor(data: Record<string, unknown>) {
      Object.assign(this, data);
      createdSessions.push(this);
    }
  }

  function makeAdapter(): SessionAdapter {
    const adapter = new SessionAdapter();
    adapter.setModel({
      models: { auth_sessions: FakeSessionModel },
      model: vi.fn(),
    } as never);
    return adapter;
  }

  it("returns sanitized amr and ISO mfaVerifiedAt for a session", async () => {
    FakeSessionModel.findOne.mockReturnValue({
      lean: async () => ({
        _id: "s1",
        expires: new Date("2030-01-01T00:00:00.000Z"),
        user_id: "u1",
        amr: ["pwd", "", 42, "mfa"],
        mfaVerifiedAt: new Date("2026-01-01T00:00:00.000Z"),
      }),
    });
    const adapter = makeAdapter();

    const result = await adapter.getSessionTokenData("s1" as DatabaseId);

    expect(result.success).toBe(true);
    if (result.success && result.data) {
      expect(result.data.amr).toEqual(["pwd", "mfa"]);
      expect(result.data.mfaVerifiedAt).toBe("2026-01-01T00:00:00.000Z");
      expect(result.data.user_id).toBe("u1");
    }
  });

  it("rotates a session inside a transaction when transactions are supported", async () => {
    const fakeSession = {
      startTransaction: vi.fn(),
      commitTransaction: vi.fn(async () => {}),
      abortTransaction: vi.fn(async () => {}),
      endSession: vi.fn(),
    };
    FakeSessionModel.db.startSession.mockResolvedValue(fakeSession);
    FakeSessionModel.findOne.mockReturnValue({
      lean: async () => ({
        _id: "old-session",
        user_id: "u1",
        tenantId: "t1",
        expires: new Date("2030-01-01T00:00:00.000Z"),
        userAgent: "UA",
        deviceId: "d1",
        ipAddress: "127.0.0.1",
        amr: ["pwd"],
        mfaVerifiedAt: new Date("2026-01-01T00:00:00.000Z"),
      }),
    });
    FakeSessionModel.updateOne.mockResolvedValue({});
    createdSessions.length = 0;
    const adapter = makeAdapter();
    adapter.setTransactionSupport(true);

    const result = await adapter.rotateToken(
      "old-session" as DatabaseId,
      "2030-01-01T00:00:00.000Z" as ISODateString,
      "t1",
    );

    expect(result.success).toBe(true);
    expect(FakeSessionModel.db.startSession).toHaveBeenCalledTimes(1);
    expect(fakeSession.startTransaction).toHaveBeenCalledTimes(1);
    expect(fakeSession.commitTransaction).toHaveBeenCalledTimes(1);
    expect(fakeSession.endSession).toHaveBeenCalledTimes(1);
    expect(createdSessions).toHaveLength(1);
  });
});

describe("MongoAuthModule model setup and role lookup", () => {
  it("syncs transaction support during setup and resolves the role model lazily", async () => {
    const models: Record<string, unknown> = {};
    const conn = {
      models,
      model: vi.fn((name: string) => {
        const model = { find: vi.fn(() => ({ lean: async () => [] })) };
        models[name] = model;
        return model;
      }),
    };
    const adapter = {
      capabilities: { supportsTransactions: true },
      connection: conn,
    };
    const authModule = new MongoAuthModule(adapter as never);

    await authModule.setupAuthModels();
    const roles = await authModule.getAllRoles({ bypassSafeQuery: true } as never);

    expect(conn.model).toHaveBeenCalledWith("auth_users", expect.anything());
    expect(conn.model).toHaveBeenCalledWith("auth_sessions", expect.anything());
    expect(conn.model).toHaveBeenCalledWith("auth_tokens", expect.anything());
    expect(conn.model).toHaveBeenCalledWith("auth_roles", expect.anything());
    expect(roles).toEqual([]);
  });

  it("leaves createSession AMR unset unless supplied and preserves explicit AMR", async () => {
    const adapter = {
      capabilities: { supportsTransactions: false },
      connection: { models: {}, model: vi.fn() },
    };
    const authModule = new MongoAuthModule(adapter as never);
    const createSession = vi
      .fn()
      .mockResolvedValue({ success: true, data: { _id: "s1", user_id: "u1" } });
    (
      authModule as unknown as { sessionAdapter: { createSession: typeof createSession } }
    ).sessionAdapter.createSession = createSession;
    const expires = "2030-01-01T00:00:00.000Z" as ISODateString;

    // Parity with RelationalAuthModule.createSession: a plain session must not
    // invent `amr: ["pwd"]`; the default belongs to the login path only.
    await authModule.createSession({ user_id: "u1" as DatabaseId, expires });
    expect(createSession.mock.calls[0][0].amr).toBeUndefined();

    await authModule.createSession({ user_id: "u1" as DatabaseId, expires, amr: ["otp"] });
    expect(createSession.mock.calls[1][0]).toMatchObject({ amr: ["otp"] });
  });

  it("delegates consumeToken to the token adapter with the caller's arguments", async () => {
    const adapter = {
      capabilities: { supportsTransactions: false },
      connection: { models: {}, model: vi.fn() },
    };
    const authModule = new MongoAuthModule(adapter as never);
    const consumeToken = vi
      .fn()
      .mockResolvedValue({ success: true, data: { status: true, message: "Consumed" } });
    (
      authModule as unknown as { tokenAdapter: { consumeToken: typeof consumeToken } }
    ).tokenAdapter.consumeToken = consumeToken;
    const options = { tenantId: "global" as DatabaseId };

    const result = await authModule.consumeToken("tok", "u1" as DatabaseId, "magic_link", options);

    expect(consumeToken).toHaveBeenCalledWith("tok", "u1", "magic_link", options);
    expect(result).toEqual({ success: true, data: { status: true, message: "Consumed" } });
  });
});

describe("MongoDBAdapter.queryBuilder and theme schema defaults", () => {
  it("normalizes the collection name and wires mapQuery into the builder", async () => {
    const adapter = new MongoDBAdapter();
    const filters: Array<Record<string, unknown>> = [];
    const chain: Record<string, unknown> = {};
    chain.sort = () => chain;
    chain.select = () => chain;
    chain.skip = () => chain;
    chain.limit = () => chain;
    chain.lean = () => chain;
    chain.exec = async () => [];
    const model = {
      find: vi.fn((query: Record<string, unknown>) => {
        filters.push(query);
        return chain;
      }),
    };
    const getModelSpy = vi.spyOn(adapter, "_getOrCreateModel").mockReturnValue(model as never);
    const mapSpy = vi.spyOn(adapter, "mapQuery");

    const builder = adapter.queryBuilder<BaseEntity>("Posts");
    const result = await builder.where({ status: "draft" } as never).execute();

    expect(result.success).toBe(true);
    expect(getModelSpy).toHaveBeenCalledWith(normalizeCollectionName("Posts"));
    expect(mapSpy).toHaveBeenCalledTimes(1);
    expect(filters[0]).toMatchObject({ status: "draft" });
  });

  it("generates a default theme _id when omitted", () => {
    const ThemeModel = mongoose.models.Theme;
    expect(ThemeModel).toBeDefined();
    const defaultValue = ThemeModel.schema.path("_id").options.default as () => string;

    expect(typeof defaultValue).toBe("function");
    const id = defaultValue();
    expect(typeof id).toBe("string");
    expect(id.length).toBeGreaterThan(0);
  });
});
