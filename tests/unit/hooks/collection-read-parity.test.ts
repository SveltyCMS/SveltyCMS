/**
 * @file tests/unit/hooks/collection-read-parity.test.ts
 * @description Pins one order + one projection for a collection list request.
 *
 * API-09: the same `GET /api/collections/:id?limit=3` alternated between two
 * result sets depending on which internal path answered it. The warm wire lane
 * passed no sort to `findListWireStream`, whose validator falls back to
 * `ORDER BY "_id" DESC`, while the ORM fallback left the sort to the SDK, which
 * applies `defaultListSortOption()` (`updatedAt DESC, _id DESC`). Two orders for
 * one request means an OFFSET page repeats and skips rows.
 *
 * The lane now resolves the canonical default (`updatedAt DESC`; the wire
 * builder appends the same `_id DESC` tiebreak the SDK default carries) and
 * passes the request's `fields` to both paths unchanged. These tests assert the
 * wire and the ORM fallback receive identical sort/projection inputs, that the
 * wire-compiled ORDER BY equals the SDK canonical default, and that both paths
 * serialize the same envelope/row keys (byte-identical for the same rows).
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMockEvent } from "./test-utils";
import { setTurboAuthContext, clearTurboAuthCache } from "@src/hooks/handle-turbo-get";
import { responseCache } from "@src/services/cache/response-cache";
import { contentStore } from "@src/stores/content-registry.svelte";
import { setSystemState } from "@src/stores/system/state.svelte.ts";

const { findMock, findPointWireStreamMock, findListWireStreamMock } = vi.hoisted(() => ({
  findMock: vi.fn(),
  findPointWireStreamMock: vi.fn(),
  findListWireStreamMock: vi.fn(),
}));

vi.mock("@src/databases/db", () => ({
  dbAdapter: {
    connected: true,
    crud: {
      findPointWireStream: findPointWireStreamMock,
      findListWireStream: findListWireStreamMock,
    },
  },
}));

vi.mock("@src/databases/tenant-adapter", () => ({
  applyAdapterTenantContext: () => undefined,
}));

vi.mock("@src/services/sdk", () => ({
  LocalCMS: class {
    constructor() {
      /* adapter ignored */
    }
    collections = {
      find: findMock,
      findById: vi.fn(),
    };
  },
}));

import {
  tryCollectionReadLane,
  resolveCollectionListSort,
} from "@src/hooks/handle-collection-read-lane";
import { validateWireListInput, type WireColumnLookup } from "@src/databases/core/sql-wire-stream";
import { defaultListSortOption } from "@src/databases/core/page-utils";

const SESSION_ID = "collection-read-parity-session";
const COLLECTION = "BenchmarkStable";
const META = { id: COLLECTION, name: COLLECTION, label: COLLECTION };

const user = {
  _id: "user-parity-1",
  id: "user-parity-1",
  role: "admin",
  isAdmin: true,
  email: "parity@test.local",
};

/** The columns a provisioned collection table carries (data, system, fields). */
const WIRE_COLUMNS = new Set([
  "_id",
  "tenantId",
  "status",
  "isDeleted",
  "createdAt",
  "updatedAt",
  "data",
  "slug",
  "locale",
  "title",
]);

const wireExecutor: WireColumnLookup = {
  getColumn: (_table: unknown, name: string) => (WIRE_COLUMNS.has(name) ? { name } : undefined),
};

/** `defaultListSortOption()` rendered as the wire builder's ORDER BY. */
function canonicalOrderClause(): string {
  const [primary, tiebreak] = defaultListSortOption();
  return `ORDER BY "${primary[0]}" ${primary[1].toUpperCase()}, "${tiebreak[0]}" ${tiebreak[1].toUpperCase()}`;
}

function listEvent(search = "?limit=3") {
  return createMockEvent(`/api/collections/${COLLECTION}${search}`, {
    method: "GET",
    sessionCookie: SESSION_ID,
    user: user as never,
  });
}

describe("collection list read parity (wire lane vs ORM fallback)", () => {
  beforeEach(async () => {
    clearTurboAuthCache();
    await responseCache.clearLocal();
    findMock.mockReset();
    findPointWireStreamMock.mockReset();
    findListWireStreamMock.mockReset();
    setTurboAuthContext(SESSION_ID, user as never, [], null);
    setSystemState("READY");
    contentStore.setCollections("global", [
      {
        _id: COLLECTION,
        name: COLLECTION,
        label: COLLECTION,
        fields: [{ label: "Title", db_fieldName: "title" }],
      } as never,
    ]);
  });

  it("sends the canonical default sort to the wire for an unsorted list", async () => {
    findListWireStreamMock.mockResolvedValue({
      success: true,
      data: { wireBody: "[]", etag: '"list-0-3-0"' },
    });

    await tryCollectionReadLane({ event: listEvent(), resolve: vi.fn() });

    expect(findListWireStreamMock).toHaveBeenCalledWith(
      COLLECTION,
      expect.objectContaining({
        sortField: "updatedAt",
        sortDirection: "desc",
        limit: 3,
        offset: 0,
      }),
    );

    // The wire builder compiles the ORDER BY the SDK's default sort describes:
    // updatedAt DESC, _id DESC. Passing no sortField would compile `_id` only.
    const validated = validateWireListInput(
      wireExecutor,
      {},
      { sortField: "updatedAt", sortDirection: "desc" },
      '"',
    );
    expect(validated?.orderClause).toBe(canonicalOrderClause());

    expect(resolveCollectionListSort(undefined, undefined)).toEqual({
      sortField: "updatedAt",
      sortDirection: "desc",
    });
  });

  it("passes the same explicit sort and projection to the wire and the ORM fallback", async () => {
    const search = "?limit=3&sort=-title&fields=_id,title";

    findListWireStreamMock.mockResolvedValue({
      success: true,
      data: { wireBody: "[]", etag: '"w"' },
    });
    await tryCollectionReadLane({ event: listEvent(search), resolve: vi.fn() });
    expect(findListWireStreamMock).toHaveBeenCalledWith(
      COLLECTION,
      expect.objectContaining({
        sortField: "title",
        sortDirection: "desc",
        fields: ["_id", "title"],
      }),
    );

    // Wire declines → the lane must hand the ORM the exact same inputs.
    await responseCache.clearLocal();
    findListWireStreamMock.mockReset();
    findListWireStreamMock.mockResolvedValue({ success: true, data: null });
    findMock.mockResolvedValue({
      success: true,
      data: [{ _id: "a", title: "x" }],
      meta: { _collection: META },
    });

    await tryCollectionReadLane({ event: listEvent(search), resolve: vi.fn() });

    expect(findMock).toHaveBeenCalledWith(
      COLLECTION,
      expect.objectContaining({
        sortField: "title",
        sortDirection: "desc",
        fields: ["_id", "title"],
        limit: 3,
        offset: 0,
      }),
    );
  });

  it("serializes the same envelope and row keys regardless of the serving path", async () => {
    // Wire-served body.
    findListWireStreamMock.mockResolvedValue({
      success: true,
      data: { wireBody: '[{"_id":"a","title":"x"}]', etag: '"w"' },
    });
    const wireRes = await tryCollectionReadLane({ event: listEvent(), resolve: vi.fn() });
    const wireBody = await wireRes.text();

    // Same request, wire declines → ORM fallback. The SDK is asked for
    // `attachCollection: false`, so it hoists `_collection` onto the meta —
    // the real shape the handler sees.
    await responseCache.clearLocal();
    findListWireStreamMock.mockReset();
    findListWireStreamMock.mockResolvedValue({ success: true, data: null });
    findMock.mockResolvedValue({
      success: true,
      data: [{ _id: "a", title: "x" }],
      meta: { _collection: META },
    });
    const ormRes = await tryCollectionReadLane({ event: listEvent(), resolve: vi.fn() });
    const ormBody = await ormRes.text();

    expect(ormBody).toBe(wireBody);
    const parsed = JSON.parse(ormBody) as {
      data: Array<Record<string, unknown>>;
      meta: Record<string, unknown>;
    };
    expect(Object.keys(parsed)).toEqual(["success", "data", "meta"]);
    expect(Object.keys(parsed.data[0])).toEqual(["_id", "title"]);
    expect(parsed.meta._collection).toEqual(META);
  });

  it("emits one raw list-row key set from the wire and the ORM fallback (API-09)", async () => {
    // Real wire rows are built from the `data` blob + `_id`/`status`/`slug` +
    // materialized fields — no platform system columns.
    const wireRow = { _id: "a", status: "publish", slug: "a", title: "x", views: 3 };
    findListWireStreamMock.mockResolvedValue({
      success: true,
      data: { wireBody: JSON.stringify([wireRow]), etag: '"w"' },
    });
    const wireRes = await tryCollectionReadLane({ event: listEvent(), resolve: vi.fn() });
    const wire = (await wireRes.json()) as { data: Array<Record<string, unknown>> };

    // Same request, wire declines → the ORM fallback returns every physical
    // column. It has no `_collection`/`_populated_*`, so `trimListEnvelope`
    // returns these rows by identity: what the response carries IS the raw row
    // set entering the shared trim.
    await responseCache.clearLocal();
    findListWireStreamMock.mockReset();
    findListWireStreamMock.mockResolvedValue({ success: true, data: null });
    findMock.mockReset();
    findMock.mockResolvedValue({
      success: true,
      data: [
        {
          _id: "a",
          tenantId: "global",
          status: "publish",
          isDeleted: false,
          deletedAt: null,
          deletedBy: null,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-02T00:00:00.000Z",
          collection: COLLECTION,
          slug: "a",
          locale: null,
          publishedAt: null,
          title: "x",
          views: 3,
        },
      ],
    });
    const ormRes = await tryCollectionReadLane({ event: listEvent(), resolve: vi.fn() });
    const orm = (await ormRes.json()) as { data: Array<Record<string, unknown>> };

    expect(Object.keys(orm.data[0]).sort()).toEqual(Object.keys(wire.data[0]).sort());
    expect(Object.keys(orm.data[0]).sort()).toEqual(["_id", "slug", "status", "title", "views"]);

    // Sort parity for the same unsorted request: the wire is handed the canonical
    // default explicitly; the ORM gets an unset sortField (the parsed direction is
    // inert without a field) and applies the same `defaultListSortOption()` inside
    // the SDK.
    const [primary] = defaultListSortOption();
    expect(findListWireStreamMock).toHaveBeenCalledWith(
      COLLECTION,
      expect.objectContaining({ sortField: primary[0], sortDirection: primary[1], limit: 3 }),
    );
    expect(findMock).toHaveBeenCalledWith(
      COLLECTION,
      expect.objectContaining({ sortField: undefined, sortDirection: "desc", limit: 3 }),
    );
  });
});
