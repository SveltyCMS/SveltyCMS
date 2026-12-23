/**
 * @file tests/unit/databases/mariadb-fts-adapter-coverage.test.ts
 * @description Unit tests for MariaDBFtsAdapter's LIKE fallback branch: when the
 * MATCH...AGAINST path throws (e.g. no FULLTEXT index), `search()` must fall back
 * to the escaped LIKE query and still return a well-formed `{ items, total }`.
 *
 * Features:
 * - MATCH path failure routes to the LIKE fallback without swallowing results
 * - LIKE fallback preserves the count query total and item rows
 */

import { describe, expect, it, vi } from "vitest";
import { MariaDBFtsAdapter } from "@src/databases/mariadb/fts-adapter";

describe("MariaDBFtsAdapter LIKE fallback", () => {
  it("falls back to LIKE when MATCH...AGAINST throws and returns items + total", async () => {
    const executedSql: string[] = [];
    const mockAdapter = {
      crud: {
        find: vi.fn(async (_collection: string, _filter: unknown, opts?: { sql?: string }) => {
          const sql = opts?.sql ?? "";
          executedSql.push(sql);
          // Simulate a missing FULLTEXT index: the MATCH path throws, the LIKE path succeeds.
          if (sql.includes("MATCH(")) {
            throw new Error("FULLTEXT index unavailable");
          }
          if (sql.includes("COUNT(*)")) {
            return { success: true, data: [{ total: "2" }] };
          }
          return {
            success: true,
            data: [
              { _id: "a", title: "Hello World" },
              { _id: "b", title: "Hello Again" },
            ],
          };
        }),
      },
    };

    const fts = new MariaDBFtsAdapter(mockAdapter as never);
    const res = await fts.search("posts", "hello", { columns: [{ name: "title" }] });

    expect(res.success).toBe(true);
    if (!res.success) throw new Error(res.message);
    expect(res.data.total).toBe(2);
    expect(res.data.items).toHaveLength(2);

    // The MATCH path attempted and threw, then the LIKE path produced the SQL.
    const matchQueries = executedSql.filter((q) => q.includes("MATCH("));
    const likeQueries = executedSql.filter((q) => q.includes("LIKE"));
    expect(matchQueries).toHaveLength(2);
    expect(likeQueries).toHaveLength(2);
    expect(likeQueries.some((q) => q.includes("COUNT(*)"))).toBe(true);
  });
});
