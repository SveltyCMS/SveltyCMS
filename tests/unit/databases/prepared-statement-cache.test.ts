import { createRequire } from "node:module";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

/**
 * Contract test for the prepared-statement cache the MariaDB adapter relies on.
 *
 * The adapter sets `maxPreparedStatements: MARIADB_MAX_PREPARED || 2000` on every
 * mysql2 pool variant (src/databases/mariadb/adapter-core.ts:514,525,548,2276).
 * mysql2 builds that cache in lib/statement_cache.js: a bounded LRU that closes
 * the server-side statement on eviction. If a mysql2 upgrade changed either
 * property, prepared statements would leak or grow unbounded without a failing
 * build — this test pins it.
 */
type CacheEntry = { close: () => void };
type StatementCache = {
  max: number;
  size: number;
  get(key: string): CacheEntry | undefined;
  set(key: string, value: CacheEntry): unknown;
  has(key: string): boolean;
};

const require = createRequire(import.meta.url);
const createStatementCache = require(
  resolve(process.cwd(), "node_modules/mysql2/lib/statement_cache.js"),
) as (limit: number) => StatementCache;

describe("mysql2 statement cache contract", () => {
  it("evicts the least recently used statement and closes it", () => {
    const cache = createStatementCache(3);
    const closed: string[] = [];
    const entry = (key: string): CacheEntry => ({ close: () => closed.push(key) });

    cache.set("a", entry("a"));
    cache.set("b", entry("b"));
    cache.set("c", entry("c"));
    // Touch "a" so "b" becomes the oldest entry.
    expect(cache.get("a")?.close).toBeTypeOf("function");
    cache.set("d", entry("d"));

    expect(cache.has("b")).toBe(false);
    expect(closed).toEqual(["b"]);
    expect(cache.has("a") && cache.has("c") && cache.has("d")).toBe(true);
  });

  it("accepts the adapter's 2000-entry bound without eviction at 20 entries", () => {
    const cache = createStatementCache(2000);
    const close = vi.fn();
    for (let i = 0; i < 20; i++) cache.set(`q${i}`, { close });

    expect(cache.size).toBe(20);
    expect(cache.max).toBeGreaterThanOrEqual(20);
    expect(close).not.toHaveBeenCalled();
  });
});
