/**
 * @file tests/integration/db-differential-equivalence.test.ts
 * @description Differential 4-DB Equivalence Test Suite (Pillar 1).
 * Executes deterministic and fast-check randomized CRUD, filter, sort, pagination,
 * and multi-tenant isolation sequences against both a canonical in-memory JavaScript
 * reference oracle and the active database adapter (SQLite, PostgreSQL, MariaDB, or
 * MongoDB depending on `DB_TYPE`).
 *
 * Features:
 * - Canonical in-memory JS reference oracle implementing exact filter/sort/pagination/tenant semantics
 * - Deterministic cross-engine SHA-256 equivalence digest over a canonical multi-tenant dataset
 * - `fast-check` seeded property-based differential fuzzing of CRUD + `$eq`/`$ne`/`$gt`/`$lt`/`$in`/`$contains`
 * - Strict tenant isolation verification across `tenant-alpha`, `tenant-beta`, and isolated empty tenants
 * - Zero live-config or live-database access (`:memory:` SQLite locally; matrix DB in CI)
 */

// 🟢 Bun compatibility for bson/mongodb
import "../../src/utils/v8-shim";

import { createHash } from "node:crypto";
import * as fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { BaseEntity, DatabaseId, IDBAdapter } from "@src/databases/db-interface";
import { collectionTableName } from "@src/databases/core/collection-name";
import type { Schema } from "@src/content/types";
import {
  connectWithRetry,
  currentDbType,
  shouldRunAdapterSuite,
} from "./databases/adapter-test-env";

// ============================================================================
// Engine Gating & Adapter Factory
// ============================================================================

type SupportedEngine = "sqlite" | "postgresql" | "mariadb" | "mongodb";
type ProvisionableAdapter = IDBAdapter & {
  provision?: () => Promise<void>;
};

const ENGINE = currentDbType() as SupportedEngine;
const gate =
  ENGINE === "sqlite"
    ? { run: true, reason: "sqlite :memory: always runs" }
    : shouldRunAdapterSuite(ENGINE);

const describeEquivalence = gate.run ? describe : describe.skip;
if (!gate.run) {
  console.log(`⏭️ Differential 4-DB equivalence suite skipped — ${gate.reason}`);
}

async function createActiveAdapter(): Promise<ProvisionableAdapter> {
  if (ENGINE === "postgresql") {
    const { PostgreSQLAdapter } = await import("@src/databases/postgresql/postgres-adapter");
    return new PostgreSQLAdapter() as unknown as ProvisionableAdapter;
  }
  if (ENGINE === "mariadb") {
    const { MariaDBAdapter } = await import("@src/databases/mariadb/mariadb-adapter");
    return new MariaDBAdapter() as unknown as ProvisionableAdapter;
  }
  if (ENGINE === "mongodb") {
    const { MongoDBAdapter } = await import("@src/databases/mongodb/mongo-db-adapter");
    return new MongoDBAdapter() as unknown as ProvisionableAdapter;
  }
  const { SQLiteAdapter } = await import("@src/databases/sqlite/sqlite-adapter");
  return new SQLiteAdapter() as unknown as ProvisionableAdapter;
}

function unwrap<T>(
  result: { success: boolean; data?: T; message?: string; error?: { message?: string } },
  context: string,
): T {
  if (!result.success) {
    throw new Error(`${context} failed: ${result.message ?? result.error?.message ?? "unknown"}`);
  }
  return result.data as T;
}

// ============================================================================
// Domain Model & Canonical Normalization
// ============================================================================

const CATEGORIES = ["alpha", "beta", "gamma", "delta"] as const;
type Category = (typeof CATEGORIES)[number];

interface DiffItem extends BaseEntity {
  code: string;
  title: string;
  category: Category;
  score: number;
  priority: number;
  active: boolean;
  tag: string;
}

interface NormalizedDiffItem {
  code: string;
  title: string;
  category: string;
  score: number;
  priority: number;
  active: boolean;
  tag: string;
  tenantId: string;
}

type DiffItemInput = Omit<DiffItem, "_id" | "createdAt" | "updatedAt" | "tenantId">;

interface FilterOperator {
  $eq?: string | number | boolean;
  $ne?: string | number | boolean;
  $gt?: number;
  $lt?: number;
  $in?: Array<string | number>;
  $contains?: string;
}

type DiffFilter = Record<string, string | number | boolean | FilterOperator>;

type SortField = "code" | "score" | "priority" | "category";
type SortDirection = "asc" | "desc";

interface DiffQuerySpec {
  name: string;
  tenantId: DatabaseId;
  filter: DiffFilter;
  sortField: SortField;
  sortDir: SortDirection;
  limit?: number;
  offset?: number;
}

function normalizeItem(item: DiffItem): NormalizedDiffItem {
  return {
    code: String(item.code),
    title: String(item.title),
    category: String(item.category),
    score: Number(item.score),
    priority: Number(item.priority),
    active: Boolean(item.active),
    tag: String(item.tag),
    tenantId: String(item.tenantId ?? ""),
  };
}

function buildSchema(collectionId: string): Schema {
  return {
    _id: collectionId,
    name: collectionId,
    slug: collectionId,
    fields: [
      {
        db_fieldName: "code",
        label: "Code",
        widget: { Name: "Input" },
        type: "string",
        indexed: true,
      },
      {
        db_fieldName: "title",
        label: "Title",
        widget: { Name: "Input" },
        type: "string",
        indexed: true,
      },
      {
        db_fieldName: "category",
        label: "Category",
        widget: { Name: "Select" },
        type: "string",
        indexed: true,
        options: [...CATEGORIES],
      },
      {
        db_fieldName: "score",
        label: "Score",
        widget: { Name: "Number" },
        type: "number",
      },
      {
        db_fieldName: "priority",
        label: "Priority",
        widget: { Name: "Number" },
        type: "number",
      },
      {
        db_fieldName: "active",
        label: "Active",
        widget: { Name: "Checkbox" },
        type: "boolean",
        materialize: true,
      },
      {
        db_fieldName: "tag",
        label: "Tag",
        widget: { Name: "Input" },
        type: "string",
      },
    ],
  } as Schema;
}

// ============================================================================
// Canonical In-Memory JavaScript Reference Oracle
// ============================================================================

class InMemoryOracle {
  private readonly records = new Map<string, NormalizedDiffItem & { _id: string }>();

  insert(id: string, input: DiffItemInput, tenantId: DatabaseId): void {
    this.records.set(id, {
      _id: id,
      code: input.code,
      title: input.title,
      category: input.category,
      score: input.score,
      priority: input.priority,
      active: input.active,
      tag: input.tag,
      tenantId: String(tenantId),
    });
  }

  update(id: string, patch: Partial<DiffItemInput>, tenantId: DatabaseId): boolean {
    const existing = this.records.get(id);
    if (!existing || existing.tenantId !== String(tenantId)) {
      return false;
    }
    this.records.set(id, {
      ...existing,
      ...patch,
    });
    return true;
  }

  delete(id: string, tenantId: DatabaseId): boolean {
    const existing = this.records.get(id);
    if (!existing || existing.tenantId !== String(tenantId)) {
      return false;
    }
    return this.records.delete(id);
  }

  private matchesFilter(record: NormalizedDiffItem, filter: DiffFilter): boolean {
    for (const [field, condition] of Object.entries(filter)) {
      const val = record[field as keyof NormalizedDiffItem];
      if (condition !== null && typeof condition === "object" && !Array.isArray(condition)) {
        const op = condition as FilterOperator;
        if (op.$eq !== undefined && val !== op.$eq) return false;
        if (op.$ne !== undefined && val === op.$ne) return false;
        if (op.$gt !== undefined && !(typeof val === "number" && val > op.$gt)) return false;
        if (op.$lt !== undefined && !(typeof val === "number" && val < op.$lt)) return false;
        if (op.$in !== undefined && !op.$in.includes(val as string | number)) return false;
        if (
          op.$contains !== undefined &&
          !(typeof val === "string" && val.toLowerCase().includes(op.$contains.toLowerCase()))
        ) {
          return false;
        }
      } else if (val !== condition) {
        return false;
      }
    }
    return true;
  }

  count(filter: DiffFilter, tenantId: DatabaseId): number {
    const tid = String(tenantId);
    let total = 0;
    for (const rec of this.records.values()) {
      if (rec.tenantId === tid && this.matchesFilter(rec, filter)) {
        total++;
      }
    }
    return total;
  }

  findMany(spec: Omit<DiffQuerySpec, "name">): NormalizedDiffItem[] {
    const tid = String(spec.tenantId);
    const matched: NormalizedDiffItem[] = [];
    for (const rec of this.records.values()) {
      if (rec.tenantId === tid && this.matchesFilter(rec, spec.filter)) {
        const { _id: _omit, ...norm } = rec;
        matched.push(norm);
      }
    }

    const dir = spec.sortDir === "asc" ? 1 : -1;
    matched.sort((a, b) => {
      const av = a[spec.sortField];
      const bv = b[spec.sortField];
      if (av !== bv) {
        if (typeof av === "number" && typeof bv === "number") {
          return (av - bv) * dir;
        }
        return String(av).localeCompare(String(bv)) * dir;
      }
      // Deterministic tie-breaker on unique `code` ascending
      return a.code.localeCompare(b.code);
    });

    const start = spec.offset ?? 0;
    const end = spec.limit !== undefined ? start + spec.limit : undefined;
    return matched.slice(start, end);
  }
}

// ============================================================================
// Suite Execution
// ============================================================================

describeEquivalence(`Differential 4-DB Equivalence — ${ENGINE}`, () => {
  const stamp = Date.now().toString(36);
  const CANONICAL_COLLECTION = `diff_canon_${ENGINE}_${stamp}`;
  const FUZZ_COLLECTION = `diff_fuzz_${ENGINE}_${stamp}`;
  const CANONICAL_TABLE = collectionTableName(CANONICAL_COLLECTION);
  const FUZZ_TABLE = collectionTableName(FUZZ_COLLECTION);

  const TENANT_ALPHA = `diff-alpha-${stamp}` as DatabaseId;
  const TENANT_BETA = `diff-beta-${stamp}` as DatabaseId;
  const TENANT_EMPTY = `diff-empty-${stamp}` as DatabaseId;

  let adapter: ProvisionableAdapter;

  beforeAll(async () => {
    adapter = await createActiveAdapter();
    if (ENGINE === "sqlite") {
      const conn = await adapter.connect(":memory:");
      unwrap(conn, "SQLite :memory: connect");
    } else {
      await connectWithRetry(ENGINE, (uri) => adapter.connect(uri));
    }

    if (typeof adapter.provision === "function") {
      await adapter.provision();
    }

    // Use the public collection module: SQL adapters expose createModel on the
    // adapter too, but MongoDB only implements it through `collection.createModel`.
    await adapter.collection.createModel(buildSchema(CANONICAL_COLLECTION));
    await adapter.collection.createModel(buildSchema(FUZZ_COLLECTION));
  });

  afterAll(async () => {
    if (adapter) {
      await adapter.disconnect();
    }
  });

  async function executeDbQuery(
    table: string,
    spec: Omit<DiffQuerySpec, "name">,
  ): Promise<{ items: NormalizedDiffItem[]; total: number }> {
    const queryOpts: NonNullable<Parameters<IDBAdapter["crud"]["findMany"]>[2]> = {
      tenantId: spec.tenantId,
      sort: [
        [spec.sortField, spec.sortDir],
        ["code", "asc"],
      ],
      ...(spec.limit !== undefined ? { limit: spec.limit } : {}),
      ...(spec.offset !== undefined ? { offset: spec.offset } : {}),
    };

    const rows = unwrap(
      await adapter.crud.findMany<DiffItem>(table, spec.filter as never, queryOpts),
      `findMany(${table})`,
    );
    const total = unwrap(
      await adapter.crud.count(table, spec.filter as never, { tenantId: spec.tenantId }),
      `count(${table})`,
    );

    return {
      items: rows.map(normalizeItem),
      total,
    };
  }

  it("produces an identical SHA-256 equivalence digest against the JS reference oracle across filters, sorts, pagination, and tenants", async () => {
    const oracle = new InMemoryOracle();

    const canonicalSeed: Array<{ tenantId: DatabaseId; data: DiffItemInput }> = [
      {
        tenantId: TENANT_ALPHA,
        data: {
          code: "item-01",
          title: "nebula core",
          category: "alpha",
          score: 10,
          priority: 3,
          active: true,
          tag: "core-fast",
        },
      },
      {
        tenantId: TENANT_ALPHA,
        data: {
          code: "item-02",
          title: "quantum edge",
          category: "beta",
          score: 40,
          priority: 1,
          active: false,
          tag: "edge-sync",
        },
      },
      {
        tenantId: TENANT_ALPHA,
        data: {
          code: "item-03",
          title: "stellar core",
          category: "alpha",
          score: 40,
          priority: 2,
          active: true,
          tag: "core-deep",
        },
      },
      {
        tenantId: TENANT_ALPHA,
        data: {
          code: "item-04",
          title: "pulsar grid",
          category: "gamma",
          score: 75,
          priority: 5,
          active: true,
          tag: "grid-fast",
        },
      },
      {
        tenantId: TENANT_ALPHA,
        data: {
          code: "item-05",
          title: "nova archive",
          category: "delta",
          score: 95,
          priority: 4,
          active: false,
          tag: "archive-cold",
        },
      },
      {
        tenantId: TENANT_ALPHA,
        data: {
          code: "item-06",
          title: "comet mesh",
          category: "beta",
          score: 25,
          priority: 2,
          active: true,
          tag: "mesh-fast",
        },
      },
      {
        tenantId: TENANT_BETA,
        data: {
          code: "item-01",
          title: "beta isolated core",
          category: "alpha",
          score: 999,
          priority: 9,
          active: true,
          tag: "core-fast",
        },
      },
      {
        tenantId: TENANT_BETA,
        data: {
          code: "item-02",
          title: "beta secondary",
          category: "gamma",
          score: 5,
          priority: 1,
          active: false,
          tag: "other-tag",
        },
      },
    ];

    for (const row of canonicalSeed) {
      const inserted = unwrap(
        await adapter.crud.insert<DiffItem>(CANONICAL_TABLE, row.data as never, {
          tenantId: row.tenantId,
        }),
        `seed insert ${row.data.code}`,
      );
      oracle.insert(inserted._id, row.data, row.tenantId);
    }

    const queries: DiffQuerySpec[] = [
      {
        name: "eq-category-alpha",
        tenantId: TENANT_ALPHA,
        filter: { category: { $eq: "alpha" } },
        sortField: "score",
        sortDir: "asc",
      },
      {
        name: "ne-category-alpha",
        tenantId: TENANT_ALPHA,
        filter: { category: { $ne: "alpha" } },
        sortField: "code",
        sortDir: "asc",
      },
      {
        name: "gt-score-30",
        tenantId: TENANT_ALPHA,
        filter: { score: { $gt: 30 } },
        sortField: "score",
        sortDir: "desc",
      },
      {
        name: "lt-score-50",
        tenantId: TENANT_ALPHA,
        filter: { score: { $lt: 50 } },
        sortField: "priority",
        sortDir: "asc",
      },
      {
        name: "in-categories-beta-gamma",
        tenantId: TENANT_ALPHA,
        filter: { category: { $in: ["beta", "gamma"] } },
        sortField: "score",
        sortDir: "asc",
      },
      {
        name: "contains-tag-fast",
        tenantId: TENANT_ALPHA,
        filter: { tag: { $contains: "fast" } },
        sortField: "code",
        sortDir: "asc",
      },
      {
        name: "contains-title-core-active",
        tenantId: TENANT_ALPHA,
        filter: { title: { $contains: "core" }, active: { $eq: true } },
        sortField: "score",
        sortDir: "desc",
      },
      {
        name: "pagination-page-0",
        tenantId: TENANT_ALPHA,
        filter: {},
        sortField: "score",
        sortDir: "asc",
        limit: 2,
        offset: 0,
      },
      {
        name: "pagination-page-1",
        tenantId: TENANT_ALPHA,
        filter: {},
        sortField: "score",
        sortDir: "asc",
        limit: 2,
        offset: 2,
      },
      {
        name: "pagination-page-2",
        tenantId: TENANT_ALPHA,
        filter: {},
        sortField: "score",
        sortDir: "asc",
        limit: 2,
        offset: 4,
      },
      {
        name: "pagination-beyond-end",
        tenantId: TENANT_ALPHA,
        filter: {},
        sortField: "score",
        sortDir: "asc",
        limit: 2,
        offset: 10,
      },
      {
        name: "tenant-beta-isolation",
        tenantId: TENANT_BETA,
        filter: {},
        sortField: "score",
        sortDir: "desc",
      },
      {
        name: "tenant-empty-isolation",
        tenantId: TENANT_EMPTY,
        filter: {},
        sortField: "code",
        sortDir: "asc",
      },
    ];

    const dbTranscript: Array<{ name: string; total: number; items: NormalizedDiffItem[] }> = [];
    const oracleTranscript: Array<{ name: string; total: number; items: NormalizedDiffItem[] }> =
      [];

    for (const q of queries) {
      const dbResult = await executeDbQuery(CANONICAL_TABLE, q);
      const oracleItems = oracle.findMany(q);
      const oracleTotal = oracle.count(q.filter, q.tenantId);

      expect(dbResult.total, `[${ENGINE}] count mismatch for ${q.name}`).toBe(oracleTotal);
      expect(dbResult.items, `[${ENGINE}] rows mismatch for ${q.name}`).toEqual(oracleItems);

      dbTranscript.push({ name: q.name, total: dbResult.total, items: dbResult.items });
      oracleTranscript.push({ name: q.name, total: oracleTotal, items: oracleItems });
    }

    // Replace runtime-stamped tenantIds with canonical labels so the SHA-256 digest
    // is invariant across runs and across all 4 DB engines in CI.
    const canonicalize = (
      transcript: Array<{ name: string; total: number; items: NormalizedDiffItem[] }>,
    ): string =>
      JSON.stringify(transcript)
        .replaceAll(String(TENANT_ALPHA), "TENANT_ALPHA")
        .replaceAll(String(TENANT_BETA), "TENANT_BETA")
        .replaceAll(String(TENANT_EMPTY), "TENANT_EMPTY");

    const dbDigest = createHash("sha256").update(canonicalize(dbTranscript)).digest("hex");
    const oracleDigest = createHash("sha256").update(canonicalize(oracleTranscript)).digest("hex");

    expect(dbDigest).toBe(oracleDigest);
    expect(dbDigest).toMatch(/^[a-f0-9]{64}$/);
  });

  it("matches the JS reference oracle under fast-check randomized CRUD, filter, sort, pagination, and tenant-scoping sequences", async () => {
    const tenantArb = fc.constantFrom(TENANT_ALPHA, TENANT_BETA);
    const categoryArb = fc.constantFrom<Category>(...CATEGORIES);
    const sortFieldArb = fc.constantFrom<SortField>("code", "score", "priority", "category");
    const sortDirArb = fc.constantFrom<SortDirection>("asc", "desc");
    const tagTokenArb = fc.constantFrom("fast", "slow", "core", "edge", "mesh");

    type FuzzOp =
      | {
          kind: "insert";
          tenantId: DatabaseId;
          category: Category;
          score: number;
          priority: number;
          active: boolean;
          tagToken: string;
        }
      | {
          kind: "update";
          tenantId: DatabaseId;
          targetIndex: number;
          score: number;
          active: boolean;
          category: Category;
        }
      | {
          kind: "delete";
          tenantId: DatabaseId;
          targetIndex: number;
        }
      | {
          kind: "query";
          tenantId: DatabaseId;
          filterKind: "all" | "eq" | "ne" | "gt" | "lt" | "in" | "contains";
          category: Category;
          threshold: number;
          tagToken: string;
          sortField: SortField;
          sortDir: SortDirection;
          limit: number;
          offset: number;
        };

    const opArb: fc.Arbitrary<FuzzOp> = fc.oneof(
      fc.record({
        kind: fc.constant("insert" as const),
        tenantId: tenantArb,
        category: categoryArb,
        score: fc.integer({ min: 0, max: 100 }),
        priority: fc.integer({ min: 1, max: 10 }),
        active: fc.boolean(),
        tagToken: tagTokenArb,
      }),
      fc.record({
        kind: fc.constant("update" as const),
        tenantId: tenantArb,
        targetIndex: fc.integer({ min: 0, max: 15 }),
        score: fc.integer({ min: 0, max: 100 }),
        active: fc.boolean(),
        category: categoryArb,
      }),
      fc.record({
        kind: fc.constant("delete" as const),
        tenantId: tenantArb,
        targetIndex: fc.integer({ min: 0, max: 15 }),
      }),
      fc.record({
        kind: fc.constant("query" as const),
        tenantId: tenantArb,
        filterKind: fc.constantFrom("all", "eq", "ne", "gt", "lt", "in", "contains"),
        category: categoryArb,
        threshold: fc.integer({ min: 10, max: 90 }),
        tagToken: tagTokenArb,
        sortField: sortFieldArb,
        sortDir: sortDirArb,
        limit: fc.integer({ min: 1, max: 6 }),
        offset: fc.integer({ min: 0, max: 4 }),
      }),
    );

    let runCounter = 0;

    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { minLength: 8, maxLength: 20 }), async (ops) => {
        runCounter++;
        const runTenantA = `fuzz-${stamp}-${runCounter}-a` as DatabaseId;
        const runTenantB = `fuzz-${stamp}-${runCounter}-b` as DatabaseId;
        const mapTenant = (t: DatabaseId): DatabaseId =>
          t === TENANT_ALPHA ? runTenantA : runTenantB;

        const oracle = new InMemoryOracle();
        const idsByTenant = new Map<string, string[]>([
          [String(runTenantA), []],
          [String(runTenantB), []],
        ]);
        let seq = 0;

        for (const op of ops) {
          const tenantId = mapTenant(op.tenantId);
          const tenantKey = String(tenantId);
          const tenantIds = idsByTenant.get(tenantKey) ?? [];

          if (op.kind === "insert") {
            seq++;
            const code = `fuzz-${String(seq).padStart(4, "0")}`;
            const data: DiffItemInput = {
              code,
              title: `entry ${op.tagToken} ${seq}`,
              category: op.category,
              score: op.score,
              priority: op.priority,
              active: op.active,
              tag: `tag-${op.tagToken}-${op.category}`,
            };
            const inserted = unwrap(
              await adapter.crud.insert<DiffItem>(FUZZ_TABLE, data as never, { tenantId }),
              `fuzz insert ${code}`,
            );
            oracle.insert(inserted._id, data, tenantId);
            tenantIds.push(inserted._id);
            idsByTenant.set(tenantKey, tenantIds);
          } else if (op.kind === "update" && tenantIds.length > 0) {
            const targetId = tenantIds[op.targetIndex % tenantIds.length];
            const patch: Partial<DiffItemInput> = {
              score: op.score,
              active: op.active,
              category: op.category,
            };
            unwrap(
              await adapter.crud.update<DiffItem>(
                FUZZ_TABLE,
                targetId as DatabaseId,
                patch as never,
                {
                  tenantId,
                },
              ),
              `fuzz update ${targetId}`,
            );
            oracle.update(targetId, patch, tenantId);
          } else if (op.kind === "delete" && tenantIds.length > 0) {
            const idx = op.targetIndex % tenantIds.length;
            const targetId = tenantIds[idx];
            unwrap(
              await adapter.crud.delete(FUZZ_TABLE, targetId as DatabaseId, { tenantId }),
              `fuzz delete ${targetId}`,
            );
            oracle.delete(targetId, tenantId);
            tenantIds.splice(idx, 1);
          } else if (op.kind === "query") {
            let filter: DiffFilter = {};
            if (op.filterKind === "eq") {
              filter = { category: { $eq: op.category } };
            } else if (op.filterKind === "ne") {
              filter = { category: { $ne: op.category } };
            } else if (op.filterKind === "gt") {
              filter = { score: { $gt: op.threshold } };
            } else if (op.filterKind === "lt") {
              filter = { score: { $lt: op.threshold } };
            } else if (op.filterKind === "in") {
              filter = { category: { $in: [op.category, "alpha"] } };
            } else if (op.filterKind === "contains") {
              filter = { tag: { $contains: op.tagToken } };
            }

            const spec: Omit<DiffQuerySpec, "name"> = {
              tenantId,
              filter,
              sortField: op.sortField,
              sortDir: op.sortDir,
              limit: op.limit,
              offset: op.offset,
            };

            const dbResult = await executeDbQuery(FUZZ_TABLE, spec);
            const oracleItems = oracle.findMany(spec);
            const oracleTotal = oracle.count(filter, tenantId);

            expect(dbResult.total).toBe(oracleTotal);
            expect(dbResult.items).toEqual(oracleItems);
            // Strict tenant isolation invariant
            for (const item of dbResult.items) {
              expect(item.tenantId).toBe(tenantKey);
            }
          }
        }
      }),
      {
        seed: 20260420,
        numRuns: 15,
      },
    );
  });
});
