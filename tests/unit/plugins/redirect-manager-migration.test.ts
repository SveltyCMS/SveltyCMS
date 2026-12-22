/**
 * @file tests/unit/plugins/redirect-manager-migration.test.ts
 * @description Redirect-manager materialized-view migration across SQL dialects.
 */

import { describe, expect, it, vi } from "vitest";
import { migrations } from "@src/plugins/redirect-manager/index.server";

describe("redirect-manager create_redirects_mv_table migration", () => {
  it("provisions the MariaDB redirects_mv table through the adapter client", async () => {
    const migration = migrations.find((entry) => entry.id === "create_redirects_mv_table");
    expect(migration).toBeDefined();

    const query = vi.fn().mockResolvedValue({});
    await migration!.up({
      type: "mariadb",
      getClient: () => ({ query }),
    } as never);

    const statements = query.mock.calls.map(([sql]) => String(sql));
    expect(
      statements.some((sql) => sql.includes("CREATE TABLE IF NOT EXISTS `redirects_mv`")),
    ).toBe(true);
    expect(statements.some((sql) => sql.includes("UNIX_TIMESTAMP() * 1000"))).toBe(true);
  });
});
