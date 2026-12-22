/**
 * @file tests/unit/databases/sql-soft-delete.test.ts
 * @description Verifies the SQL soft-delete boundary on every read path and the
 * persisted delete audit pair, on one real in-memory SQLite harness.
 *
 * Read clamp: a `delete()` without `permanent: true` only flips `isDeleted`; the
 * Mongo CRUD layer has always hidden those rows via `safeQuery`, but the SQL
 * adapters only clamped `findById`. This suite pins the clamp for the
 * list/aggregate reads (`findMany`, `findOne`, `count`, `exists`, `findByIds`,
 * `findPage`) plus the documented opt-ins (`includeDeleted`, `bypassSafeQuery`,
 * explicit `isDeleted`).
 *
 * Write audit pair (regression N3): `crud.delete`/`crud.deleteMany` used to only
 * flip `isDeleted` and stamp `updatedAt`, so the trash showed "Deleted by:
 * System". Mongo has always written `deletedAt`/`deletedBy`; this suite pins the
 * relational parity and restore cleanup.
 *
 * Features:
 * - read clamp across findMany/findByIds/findPage/findOne/count/exists
 * - opt-ins: includeDeleted, bypassSafeQuery, explicit isDeleted trash query
 * - delete/deleteMany persist deletedAt/deletedBy with the acting user
 * - omitted actor stamps deletedAt but leaves deletedBy null
 * - restore clears the audit pair so a later delete cannot report the old actor
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { SQLiteAdapter } from "@src/databases/sqlite/sqlite-adapter";
import type { BaseEntity, DatabaseId, ISODateString } from "@src/databases/db-interface";
import { generateUUID } from "@src/utils/native-utils";

type Row = BaseEntity & {
  title: string;
  status: string;
  tenantId?: DatabaseId | null;
  deletedAt?: ISODateString | null;
  deletedBy?: DatabaseId | null;
};

const COLLECTION = "sql_soft_delete";
const TENANT = "soft-delete-tenant" as DatabaseId;
const ACTOR = "user-42" as DatabaseId;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const tenantOpts = () => ({ tenantId: TENANT }) as never;

describe("SQL soft-delete boundaries and audit columns", () => {
  let adapter: SQLiteAdapter;

  beforeAll(async () => {
    adapter = new SQLiteAdapter();
    const conn = await adapter.connect(":memory:");
    expect(conn.success).toBe(true);
    await adapter.createModel({
      _id: COLLECTION,
      name: COLLECTION,
      fields: [
        { db_fieldName: "title", widget: { Name: "Input" }, required: true },
        { db_fieldName: "status", widget: { Name: "Input" } },
      ],
    });
  });

  afterAll(async () => {
    await adapter.disconnect();
  });

  async function insertRow(title: string): Promise<DatabaseId> {
    const id = generateUUID();
    const res = await adapter.crud.insert(
      COLLECTION,
      { _id: id, title, status: "published", tenantId: TENANT } as unknown as Row,
      tenantOpts(),
    );
    expect(res.success).toBe(true);
    return id as DatabaseId;
  }

  /** The trash read path: `{ isDeleted: true }` + `includeDeleted`. */
  async function readDeleted(title: string): Promise<Row | undefined> {
    const res = await adapter.crud.findMany<Row>(
      COLLECTION,
      { isDeleted: true, title } as never,
      { ...(tenantOpts() as object), includeDeleted: true } as never,
    );
    expect(res.success).toBe(true);
    return res.success ? res.data[0] : undefined;
  }

  /**
   * Insert one live + one soft-deleted row under a unique tag so every test is
   * isolated from the rows other tests left in the shared in-memory database.
   */
  async function seed() {
    const tag = generateUUID();
    const liveId = generateUUID();
    const deadId = generateUUID();
    const liveTitle = `live-${tag}`;
    const deadTitle = `dead-${tag}`;
    await adapter.crud.insert(
      COLLECTION,
      { _id: liveId, title: liveTitle, status: "published", tenantId: TENANT } as unknown as Row,
      tenantOpts(),
    );
    await adapter.crud.insert(
      COLLECTION,
      { _id: deadId, title: deadTitle, status: "published", tenantId: TENANT } as unknown as Row,
      tenantOpts(),
    );
    const del = await adapter.crud.delete(COLLECTION, deadId as DatabaseId, tenantOpts());
    expect(del.success).toBe(true);
    return { liveId, deadId, liveTitle, deadTitle };
  }

  describe("soft-delete read clamp", () => {
    it("hides soft-deleted rows from findMany/findByIds/findPage", async () => {
      const { liveId, deadId, liveTitle, deadTitle } = await seed();

      const many = await adapter.crud.findMany<Row>(
        COLLECTION,
        { _id: { $in: [liveId, deadId] } } as never,
        tenantOpts(),
      );
      expect(many.success).toBe(true);
      if (!many.success) return;
      expect(many.data.map((r) => r._id)).toEqual([liveId]);

      const byIds = await adapter.crud.findByIds<Row>(
        COLLECTION,
        [liveId, deadId] as DatabaseId[],
        tenantOpts(),
      );
      expect(byIds.success).toBe(true);
      if (!byIds.success) return;
      expect(byIds.data.map((r) => r._id)).toEqual([liveId]);

      const page = await adapter.crud.findPage<Row>(
        COLLECTION,
        { title: { $in: [liveTitle, deadTitle] } } as never,
        { ...(tenantOpts() as object), limit: 10, total: "exact" } as never,
      );
      expect(page.success).toBe(true);
      if (!page.success) return;
      expect(page.data.items.map((r) => r._id)).toEqual([liveId]);
      expect(page.data.total).toBe(1);
    });

    it("hides soft-deleted rows from findOne/count/exists", async () => {
      const { liveId, liveTitle, deadTitle } = await seed();
      const both = { title: { $in: [liveTitle, deadTitle] } };

      const one = await adapter.crud.findOne<Row>(COLLECTION, both as never, tenantOpts());
      expect(one.success).toBe(true);
      if (!one.success) return;
      expect(one.data?._id).toBe(liveId);

      const count = await adapter.crud.count(
        COLLECTION,
        both as never,
        {
          ...(tenantOpts() as object),
          mode: "exact",
        } as never,
      );
      expect(count.success).toBe(true);
      if (count.success) expect(count.data).toBe(1);

      // A query that only the deleted row satisfies must report absence.
      const deadOnly = await adapter.crud.exists(
        COLLECTION,
        { title: deadTitle } as never,
        tenantOpts(),
      );
      expect(deadOnly.success).toBe(true);
      if (deadOnly.success) expect(deadOnly.data).toBe(false);
    });

    it("honors includeDeleted / bypassSafeQuery opt-ins and explicit isDeleted filters", async () => {
      const { liveId, deadId, liveTitle, deadTitle } = await seed();
      const both = { title: { $in: [liveTitle, deadTitle] } };
      const idsOf = (res: { success: boolean; data?: Row[] }) =>
        (res.success ? (res.data ?? []) : []).map((r) => r._id).sort();

      const included = await adapter.crud.findMany<Row>(
        COLLECTION,
        both as never,
        {
          ...(tenantOpts() as object),
          includeDeleted: true,
        } as never,
      );
      expect(idsOf(included)).toEqual([liveId, deadId].sort());

      const bypassed = await adapter.crud.findMany<Row>(
        COLLECTION,
        both as never,
        {
          ...(tenantOpts() as object),
          bypassSafeQuery: true,
        } as never,
      );
      expect(idsOf(bypassed)).toEqual([liveId, deadId].sort());

      // The trash view queries the deleted set explicitly — the clamp must not
      // override an explicit `isDeleted` predicate.
      const trash = await adapter.crud.findMany<Row>(
        COLLECTION,
        { isDeleted: true, title: deadTitle } as never,
        { ...(tenantOpts() as object), includeDeleted: true } as never,
      );
      expect(idsOf(trash)).toEqual([deadId]);
    });
  });

  describe("soft-delete write audit pair", () => {
    it("writes the acting user and an ISO timestamp on a single soft delete", async () => {
      const title = `single-${generateUUID()}`;
      const id = await insertRow(title);

      const del = await adapter.crud.delete(COLLECTION, id, {
        tenantId: TENANT,
        userId: ACTOR,
      } as never);
      expect(del.success).toBe(true);

      const row = await readDeleted(title);
      expect(row?._id).toBe(id);
      expect(row?.deletedBy).toBe(ACTOR);
      // `nowISODateString()` → ISO string after the adapter's date conversion.
      expect(row?.deletedAt).toMatch(ISO_TIMESTAMP);
    });

    it("writes the acting user and an ISO timestamp on a bulk soft delete", async () => {
      const tag = generateUUID();
      const titles = [`bulk-a-${tag}`, `bulk-b-${tag}`];
      await insertRow(titles[0]);
      await insertRow(titles[1]);

      const del = await adapter.crud.deleteMany(
        COLLECTION,
        { title: { $in: titles } } as never,
        { tenantId: TENANT, userId: ACTOR } as never,
      );
      expect(del.success).toBe(true);

      for (const title of titles) {
        const row = await readDeleted(title);
        expect(row?.deletedBy).toBe(ACTOR);
        expect(row?.deletedAt).toMatch(ISO_TIMESTAMP);
      }
    });

    it("omits deletedBy when the caller has no actor but still stamps deletedAt", async () => {
      const title = `system-${generateUUID()}`;
      const id = await insertRow(title);

      const del = await adapter.crud.delete(COLLECTION, id, { tenantId: TENANT } as never);
      expect(del.success).toBe(true);

      const row = await readDeleted(title);
      expect(row?.deletedAt).toBeTruthy();
      expect(row?.deletedBy ?? null).toBeNull();
    });

    it("clears the audit pair on restore so a later delete cannot report the old actor", async () => {
      const title = `restore-${generateUUID()}`;
      const id = await insertRow(title);
      await adapter.crud.delete(COLLECTION, id, { tenantId: TENANT, userId: ACTOR } as never);

      const restored = await adapter.crud.restore(COLLECTION, id, { tenantId: TENANT } as never);
      expect(restored.success).toBe(true);

      const live = await adapter.crud.findMany<Row>(COLLECTION, { title } as never, tenantOpts());
      expect(live.success).toBe(true);
      if (!live.success) return;
      expect(live.data[0]?._id).toBe(id);
      expect(live.data[0]?.deletedAt ?? null).toBeNull();
      expect(live.data[0]?.deletedBy ?? null).toBeNull();
    });
  });
});
