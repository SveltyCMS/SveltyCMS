/**
 * @file tests/unit/databases/token-claim-result-shapes.test.ts
 * @description Driver result-shape contract for the relational `consumeToken` atomic claim.
 *
 * The previous claim check read `.changes` / `.affectedRows` / `.length` directly:
 * - postgres.js returns an array-like RowList whose affected count is `.count`
 *   and whose `.length` is 0 for a non-RETURNING UPDATE → a real claim read as failed;
 * - mysql2 returns a `[ResultSetHeader, FieldPacket[]]` tuple whose `.length` is
 *   always 2 → a 0-row UPDATE (wrong type / replay / expired) read as claimed.
 *
 * These fixtures pin the adapter against those exact driver shapes using the real
 * `RelationalAuthModule`; the 4-engine integration test
 * `tests/integration/auth/single-use-token-claim.test.ts` exercises live databases.
 *
 * ### Features:
 * - postgres.js RowList claimed (count=1, length=0) vs 0-row (count=0) shapes
 * - mysql2 tuple claimed (affectedRows=1) vs 0-row (affectedRows=0) shapes
 * - pins diagnosis codes for consumed vs filter-mismatch failures
 */

import { describe, expect, it, vi } from "vitest";
import { sqliteTable, text, integer } from "drizzle-orm/sqlite-core";
import { RelationalAuthModule } from "@src/databases/core/relational-auth";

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

type UpdateResult = unknown;

function makeRelationalModule(
  updateResult: UpdateResult,
  diagnosisRow: { expires: Date; consumed: boolean; blocked: boolean } | undefined,
) {
  const limit = vi.fn(async () => (diagnosisRow ? [diagnosisRow] : []));
  const from = vi.fn(() => ({ where: () => ({ limit }) }));
  const select = vi.fn(() => ({ from }));
  const where = vi.fn().mockResolvedValue(updateResult);
  const set = vi.fn(() => ({ where }));
  const update = vi.fn(() => ({ set }));

  const wrap = vi.fn(async (fn: () => Promise<unknown>) => {
    try {
      return { success: true as const, data: await fn() };
    } catch (error) {
      return { success: false as const, error: { code: "ERR", message: String(error) } };
    }
  });

  const adapter = {
    db: { update, select },
    type: "postgresql",
    getPhysicalSelection: (table: unknown) => table,
    wrap,
  };
  return { module: new RelationalAuthModule(adapter as never, { authTokens }), update, select };
}

/** postgres.js returns an array-like RowList with the affected count on `.count`. */
function postgresRowList(count: number): unknown[] {
  return Object.assign([], { count });
}

/** mysql2 returns `[ResultSetHeader, FieldPacket[]]` — length 2 regardless of affected rows. */
function mysqlTuple(affectedRows: number): unknown[] {
  return [{ affectedRows, insertId: 0 }, []];
}

const UNCONSUMED = { expires: new Date(Date.now() + 600_000), consumed: false, blocked: false };
const CONSUMED = { expires: new Date(Date.now() + 600_000), consumed: true, blocked: false };

describe("relational consumeToken — driver write-result shapes", () => {
  it("treats a postgres.js claimed row (.count = 1, length 0) as consumed", async () => {
    const { module } = makeRelationalModule(postgresRowList(1), CONSUMED);

    const result = await module.consumeToken("tok", "u1" as never, "magic_link");

    expect(result).toMatchObject({ success: true, data: { status: true, message: "Consumed" } });
  });

  it("does not treat a postgres.js 0-row update as claimed", async () => {
    const { module } = makeRelationalModule(postgresRowList(0), CONSUMED);

    const result = await module.consumeToken("tok", "u1" as never, "magic_link");

    expect(result).toMatchObject({
      success: true,
      data: { status: false, code: "TOKEN_ALREADY_CONSUMED" },
    });
  });

  it("treats a mysql2 tuple with affectedRows = 1 as consumed", async () => {
    const { module } = makeRelationalModule(mysqlTuple(1), CONSUMED);

    const result = await module.consumeToken("tok", "u1" as never, "magic_link");

    expect(result).toMatchObject({ success: true, data: { status: true, message: "Consumed" } });
  });

  it("does not treat a mysql2 0-row tuple as claimed (wrong type/replay must fail)", async () => {
    const { module } = makeRelationalModule(mysqlTuple(0), UNCONSUMED);

    const result = await module.consumeToken("tok", "u1" as never, "access");

    expect(result).toMatchObject({
      success: true,
      data: { status: false, code: "TOKEN_CLAIM_FAILED" },
    });
  });
});
