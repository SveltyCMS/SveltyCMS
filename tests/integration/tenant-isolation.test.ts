/**
 * @file tests/integration/tenant-isolation.test.ts
 * @description
 * Two tenants with the SAME collection slug, and entry ids that collide across
 * the boundary, must never see each other's rows through any read path: the SDK
 * list/point reads, the workflow instance lookup and the public publication
 * filter.
 *
 * WHY: identical slugs are the normal multi-tenant shape (every tenant owns a
 * "posts" collection). Isolation therefore cannot rely on the collection name —
 * it relies on the tenant filter being present on every query. A helper that
 * loses that filter leaks silently, because both rows are valid documents.
 *
 * Note on ids: dynamic collection tables key on `_id` ALONE, so the very same
 * `_id` cannot be stored twice in one table (the write is refused — pinned by
 * "the shared id is physically single-tenant"). The colliding-id read case is
 * therefore exercised as (a) a tenant resolving an id it does not own and
 * (b) workflow instances for the SAME entryId in both tenants, where the rows
 * genuinely coexist.
 *
 * The suite ends with a DELIBERATE-FAILURE PROOF: a copy of the tenant branch of
 * `buildTenantQuery` with the tenant filter removed is run against the same
 * rows and fed to the SAME assertion the other cases use. The proof asserts the
 * assertion throws, so the passing cases cannot be vacuous. The line that fails
 * under the mutation is:
 *
 *   expect(String(row.tenantId), `row "${row._id}" leaked from tenant ${row.tenantId}`).toBe(tenant);
 *
 * (observed message: `row "0190a5b2-...-000000000013" leaked from tenant tenant-b`)
 *
 * Runs against a real file SQLite adapter provisioned in-test — no mocked
 * adapter — so "does not see" means the query really did not return the row.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, unlinkSync } from "node:fs";
import type { DatabaseId, IDBAdapter } from "@src/databases/db-interface";
import { LocalCMS } from "@src/services/sdk";
import { buildTenantQuery } from "@src/services/sdk/namespaces/collections/read-pipeline";
import { workflowService } from "@src/services/background/workflow-service";
import {
  applyPublicationToQuery,
  resolvePublicationFilter,
} from "@utils/security/publication-policy";
import { setGlobal } from "@utils/native-utils";

// ── Fixture ─────────────────────────────────────────────────────────────────

const DB_DIR = "config/test-database";
const DB_PATH = `${DB_DIR}/tenant-isolation-lane6.sqlite`;

const TENANT_A = "iso-tenant-a";
const TENANT_B = "iso-tenant-b";

/** Same slug for both tenants — the whole point of the fixture. */
const COLLECTION = "posts";

/** Entry id owned by tenant A; tenant B probes it as an id it does not own. */
const SHARED_ID = "0190a5b2-0000-7000-8000-000000000013";
const A_DRAFT_ID = "0190a5b2-0000-7000-8000-000000000014";
const B_PUB_ID = "0190a5b2-0000-7000-8000-000000000015";
const B_DRAFT_ID = "0190a5b2-0000-7000-8000-000000000016";

const SCHEMA = {
  _id: COLLECTION,
  name: COLLECTION,
  fields: [
    { db_fieldName: "title", label: "Title", type: "string", widget: { Name: "Input" } },
    { db_fieldName: "status", label: "Status", type: "string", widget: { Name: "Input" } },
  ],
} as never;

const SYSTEM_USER = { _id: "iso-system", role: "admin", isAdmin: true } as never;

let adapter: IDBAdapter & { provision: () => Promise<void> };
let cms: LocalCMS;

const asTenant = (tenant: string) => tenant as unknown as DatabaseId;

/** Rows from an SDK/adapter answer, whichever envelope the path returns. */
function rows(result: any): any[] {
  if (!result) return [];
  if (Array.isArray(result)) return result;
  if (Array.isArray(result.data)) return result.data;
  if (result.data) return [result.data];
  return [];
}

/**
 * The isolation assertion every read path shares. It fails on ANY row that
 * belongs to another tenant — including a row that is otherwise a legitimate
 * document with the same slug/id.
 */
function assertOnlyTenant(result: any, tenant: string) {
  const list = rows(result);
  expect(list.length, `expected at least one row for ${tenant}`).toBeGreaterThan(0);
  for (const row of list) {
    expect(String(row.tenantId), `row "${row._id}" leaked from tenant ${row.tenantId}`).toBe(
      tenant,
    );
  }
}

async function sdkFind(tenant: string, options: Record<string, unknown> = {}) {
  return cms.collections.find(COLLECTION, {
    tenantId: asTenant(tenant),
    system: true,
    user: SYSTEM_USER,
    limit: 50,
    bypassCache: true,
    ...options,
  } as never);
}

// ── Setup ───────────────────────────────────────────────────────────────────

beforeAll(async () => {
  mkdirSync(DB_DIR, { recursive: true });
  try {
    unlinkSync(DB_PATH);
  } catch {
    /* fresh run */
  }

  const { SQLiteAdapter } = await import("@src/databases/sqlite/sqlite-adapter");
  const sqlite = new SQLiteAdapter() as unknown as typeof adapter;
  const connected = await sqlite.connect(DB_PATH);
  if (!(connected as any).success) {
    throw new Error(`tenant isolation DB connect failed: ${(connected as any).message}`);
  }
  await sqlite.provision();
  adapter = sqlite;
  setGlobal("__DB_ADAPTER_INSTANCE__", adapter);
  setGlobal("__BOOT_PHASE__", "READY");
  setGlobal("__DB_INIT_PROMISE__", Promise.resolve({ adapter, auth: null }));

  cms = new LocalCMS(adapter);

  // Identical schema registered under each tenant (separate schema-cache keys).
  await cms.collections.registerSchema(COLLECTION, SCHEMA, asTenant(TENANT_A));
  await cms.collections.registerSchema(COLLECTION, SCHEMA, asTenant(TENANT_B));

  for (const seed of [
    { tenant: TENANT_A, id: SHARED_ID, title: "A public post", status: "publish" },
    { tenant: TENANT_A, id: A_DRAFT_ID, title: "A draft post", status: "draft" },
    { tenant: TENANT_B, id: B_PUB_ID, title: "B public post", status: "publish" },
    { tenant: TENANT_B, id: B_DRAFT_ID, title: "B draft post", status: "draft" },
  ]) {
    const created = await cms.collections.create(
      COLLECTION,
      { _id: seed.id, title: seed.title, status: seed.status } as never,
      {
        tenantId: asTenant(seed.tenant),
        user: SYSTEM_USER,
        system: true,
        skipValidation: true,
      } as never,
    );
    expect(
      (created as any)?.success ?? true,
      `seeding ${seed.tenant}/${seed.id} failed: ${JSON.stringify((created as any)?.error ?? created)}`,
    ).toBe(true);
  }

  // Same entryId + collectionId in both tenants, different workflow state.
  for (const instance of [
    { tenant: TENANT_A, id: "0190a5b2-0000-7000-8000-000000000021", state: "a-review" },
    { tenant: TENANT_B, id: "0190a5b2-0000-7000-8000-000000000022", state: "b-review" },
  ]) {
    const inserted = await adapter.crud.insert(
      "workflow_instances",
      {
        _id: instance.id,
        tenantId: instance.tenant,
        collectionId: COLLECTION,
        entryId: SHARED_ID,
        currentState: instance.state,
        history: [],
        assigneeId: null,
      } as never,
      { tenantId: asTenant(instance.tenant) } as never,
    );
    expect((inserted as any).success, `workflow seed failed: ${JSON.stringify(inserted)}`).toBe(
      true,
    );
  }
  workflowService.invalidateWorkflowCache();
}, 120_000);

afterAll(async () => {
  await new Promise((resolve) => setTimeout(resolve, 150));
  if (adapter?.isConnected?.()) await adapter.disconnect();
  try {
    unlinkSync(DB_PATH);
  } catch {
    /* already gone */
  }
});

// ── Read paths ──────────────────────────────────────────────────────────────

describe("tenant isolation — identical slug and ids", () => {
  it("SDK list read only returns the caller's tenant", async () => {
    const a = await sdkFind(TENANT_A);
    const b = await sdkFind(TENANT_B);

    assertOnlyTenant(a, TENANT_A);
    assertOnlyTenant(b, TENANT_B);
    expect(
      rows(a)
        .map((row) => row.title)
        .sort(),
    ).toEqual(["A draft post", "A public post"]);
    expect(
      rows(b)
        .map((row) => row.title)
        .sort(),
    ).toEqual(["B draft post", "B public post"]);
  });

  it("SDK point read of an id the caller does not own returns nothing (never the peer row)", async () => {
    const a = await cms.collections.findById(COLLECTION, SHARED_ID, {
      tenantId: asTenant(TENANT_A),
      system: true,
      bypassCache: true,
    } as never);
    expect(rows(a)[0]?.title).toBe("A public post");
    assertOnlyTenant(a, TENANT_A);

    // Tenant B resolves the SAME id. The row belongs to A; B must get an empty
    // answer, not A's document (ids are only unique per tenant, so a guessing
    // tenant is the realistic attack).
    const bProbe = await cms.collections.findById(COLLECTION, SHARED_ID, {
      tenantId: asTenant(TENANT_B),
      system: true,
      bypassCache: true,
    } as never);
    expect(rows(bProbe)).toHaveLength(0);
  });

  it("the shared id is physically single-tenant: a cross-tenant re-use cannot overwrite it", async () => {
    // Storage contract: dynamic collection tables key on `_id` alone, so the
    // same id cannot exist twice in one table (see report). The write is
    // therefore refused, and the owning tenant's row must be untouched.
    const before = await cms.collections.findById(COLLECTION, SHARED_ID, {
      tenantId: asTenant(TENANT_A),
      system: true,
      bypassCache: true,
    } as never);

    const overwrite = await cms.collections.create(
      COLLECTION,
      { _id: SHARED_ID, title: "B hijack", status: "publish" } as never,
      {
        tenantId: asTenant(TENANT_B),
        user: SYSTEM_USER,
        system: true,
        skipValidation: true,
      } as never,
    );
    expect((overwrite as any)?.success).toBe(false);

    const after = await cms.collections.findById(COLLECTION, SHARED_ID, {
      tenantId: asTenant(TENANT_A),
      system: true,
      bypassCache: true,
    } as never);
    expect(rows(after)[0]?.title).toBe("A public post");
    expect(rows(after)[0]?.title).not.toBe("B hijack");
    expect(rows(after)[0]?.tenantId).toBe(rows(before)[0]?.tenantId);
  });

  it("guessing the other tenant's id through a filter does not cross the boundary", async () => {
    // Same tenant-scoped read, but the filter names B's unique row explicitly.
    const probe = await sdkFind(TENANT_A, { filter: { _id: B_DRAFT_ID } });
    expect(rows(probe)).toHaveLength(0);
  });

  it("public list read (no actor) only returns the caller tenant's PUBLISHED rows", async () => {
    const publicA = await cms.collections.find(COLLECTION, {
      tenantId: asTenant(TENANT_A),
      filter: {},
      // An unprivileged visitor asking for drafts is clamped to published.
      publicationFilter: "all",
      bypassCache: true,
      limit: 50,
    } as never);

    assertOnlyTenant(publicA, TENANT_A);
    expect(rows(publicA).map((row) => row.title)).toEqual(["A public post"]);
    // B's published row (which carries the same _id as A's) must be absent.
    expect(rows(publicA).some((row) => row.title === "B public post")).toBe(false);
  });

  it("publication policy itself clamps to published and scopes by tenant query helper", async () => {
    expect(resolvePublicationFilter(null, "all")).toBe("published");
    expect(resolvePublicationFilter({ user: null }, "draft")).toBe("published");
    expect(resolvePublicationFilter({ system: true }, "all")).toBe("all");

    const { query } = buildTenantQuery({}, asTenant(TENANT_A), { user: null }, "all");
    expect(query.tenantId).toBe(TENANT_A);
    expect(query.status).toBe("publish");

    const draftQuery = applyPublicationToQuery({ tenantId: TENANT_B }, "draft");
    expect(draftQuery).toEqual({ tenantId: TENANT_B, status: { $in: ["draft", "unpublish"] } });

    const found = await adapter.crud.findMany(COLLECTION, query, {
      bypassCache: true,
      limit: 50,
    } as never);
    assertOnlyTenant(found, TENANT_A);
    expect(rows(found).map((row) => row.title)).toEqual(["A public post"]);
  });

  it("workflow instance lookup is tenant-scoped for the same entryId", async () => {
    const a = await workflowService.getWorkflowInstance(SHARED_ID, TENANT_A, COLLECTION, {
      bypassCache: true,
    });
    const b = await workflowService.getWorkflowInstance(SHARED_ID, TENANT_B, COLLECTION, {
      bypassCache: true,
    });

    expect(a?.currentState).toBe("a-review");
    expect(b?.currentState).toBe("b-review");
    expect(a?.tenantId).toBe(TENANT_A);
    expect(b?.tenantId).toBe(TENANT_B);

    // A tenant that owns no instance for this entry must get null, not the peer's row.
    const c = await workflowService.getWorkflowInstance(SHARED_ID, "iso-tenant-c", COLLECTION, {
      bypassCache: true,
    });
    expect(c).toBeNull();
  });
});

// ── Deliberate-failure proof ────────────────────────────────────────────────

/**
 * Deliberate mutation of `buildTenantQuery`: the tenant branch is dropped, so
 * the query only carries the publication filter. This is the exact bug the
 * isolation assertion exists to catch — kept here as an executable proof.
 */
function buildTenantQueryWithoutTenantScope(
  filter: Record<string, unknown>,
  actor: { user: null },
  requested: string | null,
) {
  const effectiveFilter = resolvePublicationFilter(actor, requested);
  const query: Record<string, unknown> = { ...filter };
  applyPublicationToQuery(query, effectiveFilter);
  return { query, effectiveFilter };
}

describe("deliberate-failure proof: a dropped tenant filter is caught", () => {
  it("the shared assertion fails when the tenant filter is removed from a copy of the helper", async () => {
    const scoped = buildTenantQuery({}, asTenant(TENANT_A), { user: null }, "all");
    const scopedRows = await adapter.crud.findMany(COLLECTION, scoped.query, {
      bypassCache: true,
      limit: 50,
    } as never);
    assertOnlyTenant(scopedRows, TENANT_A);
    expect(rows(scopedRows)).toHaveLength(1);

    const broken = buildTenantQueryWithoutTenantScope({}, { user: null }, "all");
    expect(broken.query).not.toHaveProperty("tenantId");

    const leaked = await adapter.crud.findMany(COLLECTION, broken.query, {
      bypassCache: true,
      limit: 50,
    } as never);
    // Both tenants' published rows are now in the result...
    expect(rows(leaked)).toHaveLength(2);
    // ...and the SAME assertion used above refuses it. This is the failing line
    // under the mutation:
    //   expect(String(row.tenantId), `row "${row._id}" leaked from tenant ${row.tenantId}`).toBe(tenant);
    expect(() => assertOnlyTenant(leaked, TENANT_A)).toThrow(/leaked from tenant iso-tenant-b/);
  });
});
