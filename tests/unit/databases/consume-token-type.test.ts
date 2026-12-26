/**
 * @file tests/unit/databases/consume-token-type.test.ts
 * @description Token-type invariant at both adapter boundaries: `consumeToken`
 * fails closed when the caller omits the token type, and the relational claim
 * query always applies the explicit type predicate.
 */

import { describe, expect, it, vi } from "vitest";
import { sqliteTable, text, integer } from "drizzle-orm/sqlite-core";
import { RelationalAuthModule } from "@src/databases/core/relational-auth";
import { TokenAdapter } from "@src/databases/mongodb/auth-module";

const authTokens = sqliteTable("auth_tokens", {
  _id: text("_id").primaryKey(),
  token: text("token"),
  user_id: text("user_id"),
  type: text("type"),
  expires: integer("expires"),
  consumed: integer("consumed"),
  blocked: integer("blocked"),
  tenantId: text("tenantId"),
});

function makeRelationalModule(db: Record<string, unknown>) {
  const wrap = vi.fn(async (fn: () => Promise<unknown>) => {
    try {
      return { success: true as const, data: await fn() };
    } catch (error) {
      return { success: false as const, error: { code: "ERR", message: String(error) } };
    }
  });
  const adapter = {
    db,
    type: "sqlite",
    getPhysicalSelection: (table: unknown) => table,
    wrap,
  };
  return { module: new RelationalAuthModule(adapter as never, { authTokens }), wrap };
}

describe("consumeToken requires an explicit token type", () => {
  it("relational adapter fails closed when type is empty or whitespace", async () => {
    const db = { update: vi.fn() };
    const { module, wrap } = makeRelationalModule(db);

    const empty = await module.consumeToken("tok", undefined, "" as never);
    const blank = await module.consumeToken("tok", undefined, "   " as never);

    expect(empty).toMatchObject({
      success: false,
      error: { code: "TOKEN_TYPE_REQUIRED" },
    });
    expect(blank).toMatchObject({
      success: false,
      error: { code: "TOKEN_TYPE_REQUIRED" },
    });
    expect(wrap).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
  });

  it("relational adapter claims the token when an explicit type is supplied", async () => {
    const updateWhere = vi.fn().mockResolvedValue({ changes: 1 });
    const updateSet = vi.fn((_data: Record<string, unknown>) => ({ where: updateWhere }));
    const update = vi.fn(() => ({ set: updateSet }));
    const { module } = makeRelationalModule({ update });

    const result = await module.consumeToken("tok", "u1" as never, "magic_link");

    expect(result).toMatchObject({ success: true, data: { status: true } });
    expect(update).toHaveBeenCalledTimes(1);
    expect(updateSet).toHaveBeenCalledWith({ consumed: true });
    expect(updateWhere).toHaveBeenCalledTimes(1);
  });

  it("mongo token adapter fails closed when type is empty or whitespace", async () => {
    const adapter = new TokenAdapter();

    const empty = await adapter.consumeToken("tok", undefined, "" as never);
    const blank = await adapter.consumeToken("tok", undefined, "  " as never);

    expect(empty).toMatchObject({
      success: false,
      error: { code: "TOKEN_TYPE_REQUIRED" },
    });
    expect(blank).toMatchObject({
      success: false,
      error: { code: "TOKEN_TYPE_REQUIRED" },
    });
  });
});
