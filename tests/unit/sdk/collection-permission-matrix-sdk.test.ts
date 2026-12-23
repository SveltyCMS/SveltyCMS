/**
 * @file tests/unit/sdk/collection-permission-matrix-sdk.test.ts
 * @description SDK read-lane regressions for the per-collection role permission
 * matrix (`collection.permissions`). A named non-admin role with a falsy `view`
 * must yield an empty result for every read lane (`find`, `count`, `findById`,
 * `findStreaming`), while a grant (or absent matrix) leaves the lane untouched.
 *
 * These pin the deny fast-paths introduced alongside the handler gate and kill
 * the `=== "deny"` condition mutant in `findStreaming` from both directions.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { CollectionsNamespace } from "@src/services/sdk/namespaces/collections-namespace";
import { clearSchemaCache } from "@src/services/sdk/namespaces/collections/schema-store";
import { crudWith, TestAdapter } from "@tests/helpers/sdk-adapters";
import type { IDBAdapter, ICrudAdapter } from "@src/databases/db-interface";
import type { Schema } from "@src/content/types";

// Same fake boundary as collections-namespace-perf.test.ts so the lazy DB
// module never resolves the real adapter.
vi.mock("@src/services/security/audit-service", () => ({
  auditLogService: { logEvent: vi.fn().mockResolvedValue(undefined) },
  AuditEventType: { WORKFLOW_TRANSITION: "workflow.transition" },
}));
vi.mock("@src/databases/db", () => ({ dbAdapter: {} }));

const baseSchema = {
  _id: "Articles",
  name: "Articles",
  slug: "articles",
  fields: [{ db_fieldName: "title", name: "Title" }],
  status: "published",
};

const editorUser = { _id: "u1", role: "editor" };

afterEach(() => {
  CollectionsNamespace.evictRequestCache();
  clearSchemaCache();
});

async function mountLane(
  schemaId: string,
  view: boolean,
  overrides: Record<string, unknown> = {},
): Promise<{ ns: CollectionsNamespace; crud: ICrudAdapter }> {
  const crud = crudWith(overrides);
  const ns = new CollectionsNamespace(new TestAdapter(crud) as unknown as IDBAdapter);
  await ns.registerSchema(schemaId, {
    ...baseSchema,
    _id: schemaId,
    permissions: { editor: { view } },
  } as unknown as Schema);
  return { ns, crud };
}

interface MatrixLane {
  method: string;
  denyTitle: string;
  allowTitle: string;
  runDenied: () => Promise<void>;
  runAllowed: () => Promise<void>;
}

const LANES: MatrixLane[] = [
  {
    method: "findStreaming",
    denyTitle: "yields no entries when the matrix denies view for a named role",
    allowTitle: "streams rows when the matrix grants view (positive control)",
    runDenied: async () => {
      const streamMany = vi.fn(async () => ({ success: true, data: [] }));
      const { ns } = await mountLane("StreamDenied", false, { streamMany });

      const stream = await ns.findStreaming("StreamDenied", {
        user: editorUser,
        roles: [],
      });

      const rows: unknown[] = [];
      for await (const row of stream) rows.push(row);
      expect(rows).toHaveLength(0);
      expect(streamMany).not.toHaveBeenCalled();
    },
    runAllowed: async () => {
      const streamMany = vi.fn(async () => ({
        success: true,
        data: (async function* () {
          yield { _id: "doc-1", title: "Article 1" };
        })(),
      }));
      const { ns } = await mountLane("StreamAllowed", true, { streamMany });

      const stream = await ns.findStreaming("StreamAllowed", {
        user: editorUser,
        roles: [],
      });

      const rows: unknown[] = [];
      for await (const row of stream) rows.push(row);
      expect(rows).toHaveLength(1);
      expect(streamMany).toHaveBeenCalled();
    },
  },
  {
    method: "count",
    denyTitle: "returns 0 when the matrix denies view for a named role",
    allowTitle: "returns the adapter count when the matrix grants view (positive control)",
    runDenied: async () => {
      const { ns, crud } = await mountLane("CountDenied", false);

      const result = (await ns.count("CountDenied", { user: editorUser })) as {
        success: boolean;
        data: number;
      };
      expect(result.success).toBe(true);
      expect(result.data).toBe(0);
      expect(crud.count).not.toHaveBeenCalled();
    },
    runAllowed: async () => {
      const count = vi.fn(async () => ({ success: true, data: 5 }));
      const { ns } = await mountLane("CountAllowed", true, { count });

      const result = (await ns.count("CountAllowed", { user: editorUser })) as {
        success: boolean;
        data: number;
      };
      expect(result.data).toBe(5);
      expect(count).toHaveBeenCalled();
    },
  },
  {
    method: "find",
    denyTitle: "returns an empty list when the matrix denies view for a named role",
    allowTitle: "returns rows when the matrix grants view (positive control)",
    runDenied: async () => {
      const findMany = vi.fn(async () => ({ success: true, data: [], total: 0 }));
      const { ns } = await mountLane("FindDenied", false, { findMany });

      const result = await ns.find("FindDenied", { user: editorUser });
      expect(result.success).toBe(true);
      expect(result.data).toEqual([]);
      expect(findMany).not.toHaveBeenCalled();
    },
    runAllowed: async () => {
      const findMany = vi.fn(async () => ({
        success: true,
        data: [{ _id: "doc-1", title: "Article 1" }],
        total: 1,
      }));
      const { ns } = await mountLane("FindAllowed", true, { findMany });

      const result = await ns.find("FindAllowed", {
        user: editorUser,
        bypassCache: true,
        bypassRequestCache: true,
        limit: 5,
      });
      expect(result.success).toBe(true);
      expect(result.data).toHaveLength(1);
    },
  },
  {
    method: "findById",
    denyTitle: "returns null when the matrix denies view for a named role",
    allowTitle: "returns the row when the matrix grants view (positive control)",
    runDenied: async () => {
      const findOne = vi.fn(async () => ({ success: true, data: null }));
      const { ns } = await mountLane("DetailDenied", false, { findOne });

      const result = await ns.findById("DetailDenied", "doc-1", {
        user: editorUser,
        bypassRequestCache: true,
      });
      expect(result.success).toBe(true);
      expect(result.data).toBeNull();
      expect(findOne).not.toHaveBeenCalled();
    },
    runAllowed: async () => {
      const findOne = vi.fn(async () => ({
        success: true,
        data: { _id: "doc-1", title: "Doc" },
      }));
      const { ns } = await mountLane("DetailAllowed", true, { findOne });

      const result = await ns.findById("DetailAllowed", "doc-1", {
        user: editorUser,
      });
      expect(result.success).toBe(true);
      expect((result.data as { _id?: string })._id).toBe("doc-1");
    },
  },
];

describe.each(LANES)("$method matrix deny", ({ denyTitle, allowTitle, runDenied, runAllowed }) => {
  it(denyTitle, runDenied);
  it(allowTitle, runAllowed);
});

describe("absent permission matrix defaults to allow", () => {
  it("lets a named non-admin role read every lane when no matrix is set", async () => {
    const findMany = vi.fn(async () => ({
      success: true,
      data: [{ _id: "doc-1", title: "Article 1", status: "publish" }],
      total: 1,
    }));
    const count = vi.fn(async () => ({ success: true, data: 5 }));
    const findOne = vi.fn(async () => ({
      success: true,
      data: { _id: "doc-1", title: "Doc", status: "publish" },
    }));
    const streamMany = vi.fn(async () => ({
      success: true,
      data: (async function* () {
        yield { _id: "doc-1", title: "Article 1" };
      })(),
    }));

    const crud = crudWith({ findMany, count, findOne, streamMany });
    const ns = new CollectionsNamespace(new TestAdapter(crud) as unknown as IDBAdapter);
    await ns.registerSchema("OpenArticles", {
      ...baseSchema,
      _id: "OpenArticles",
    } as unknown as Schema);

    const list = await ns.find("OpenArticles", {
      user: editorUser,
      bypassCache: true,
      bypassRequestCache: true,
      limit: 5,
    });
    expect(list.success).toBe(true);
    expect(list.data).toHaveLength(1);
    expect(findMany).toHaveBeenCalled();

    const total = (await ns.count("OpenArticles", { user: editorUser })) as {
      success: boolean;
      data: number;
    };
    expect(total.success).toBe(true);
    expect(total.data).toBe(5);
    expect(count).toHaveBeenCalled();

    const detail = await ns.findById("OpenArticles", "doc-1", { user: editorUser });
    expect(detail.success).toBe(true);
    expect((detail.data as { _id?: string })._id).toBe("doc-1");
    expect(findOne).toHaveBeenCalled();

    const stream = await ns.findStreaming("OpenArticles", { user: editorUser, roles: [] });
    const rows: unknown[] = [];
    for await (const row of stream) rows.push(row);
    expect(rows).toHaveLength(1);
    expect(streamMany).toHaveBeenCalled();
  });
});
