/**
 * @file tests/unit/plugins/helpers/smart-importer-mock-db.ts
 * @description Shared in-memory CRUD adapter used by smart-importer unit tests.
 *
 * Mirrors the `{ success, data }` envelope every real database adapter returns
 * and keeps rows in insertion order so re-import/rollback tests can inspect the
 * stored documents synchronously via `rows()`.
 *
 * Features:
 * - Map-backed collection storage with strict-equality query matching
 * - CRUD surface: findOne, findMany, insert, update, deleteMany, deleteOne
 * - Synchronous `rows()` snapshot helper and `collection.createModel` stub
 */

export type SmartImporterMockDoc = Record<string, unknown>;

export type SmartImporterMockRow = SmartImporterMockDoc & { _id: string };

export interface SmartImporterMockDB {
  type: "mock";
  collections: Record<string, Map<string, SmartImporterMockRow>>;
  crud: {
    findOne: (
      collection: string,
      query: Record<string, unknown>,
    ) => Promise<{ success: true; data: SmartImporterMockRow | null }>;
    findMany: (
      collection: string,
      query?: Record<string, unknown>,
      options?: unknown,
    ) => Promise<{ success: true; data: SmartImporterMockRow[] }>;
    insert: (
      collection: string,
      data: SmartImporterMockDoc,
      options?: unknown,
    ) => Promise<{ success: true; data: SmartImporterMockRow }>;
    update: (
      collection: string,
      id: string,
      data: SmartImporterMockDoc,
      options?: unknown,
    ) => Promise<{ success: true; data: SmartImporterMockRow } | { success: false; data: null }>;
    deleteMany: (
      collection: string,
      query?: Record<string, unknown>,
    ) => Promise<{ success: true; data: { deletedCount: number } }>;
    deleteOne: (
      collection: string,
      query?: Record<string, unknown>,
    ) => Promise<{ success: true; data: { deletedCount: number } }>;
  };
  collection: {
    createModel: (data?: SmartImporterMockDoc) => Promise<{ success: true }>;
  };
  rows: (collection: string) => SmartImporterMockRow[];
}

/**
 * Creates an isolated in-memory adapter. Each call owns its own collections and
 * id counter, so tests never share state.
 */
export function createMockDB(): SmartImporterMockDB {
  const collections: Record<string, Map<string, SmartImporterMockRow>> = {};
  let nextId = 0;

  const table = (name: string): Map<string, SmartImporterMockRow> => {
    let existing = collections[name];
    if (!existing) {
      existing = new Map<string, SmartImporterMockRow>();
      collections[name] = existing;
    }
    return existing;
  };

  const matches = (doc: SmartImporterMockDoc, query: Record<string, unknown> = {}): boolean =>
    Object.entries(query).every(([key, value]) => doc[key] === value);

  return {
    type: "mock",
    collections,
    crud: {
      findOne: async (collection, query) => {
        for (const doc of table(collection).values()) {
          if (matches(doc, query)) return { success: true, data: doc };
        }
        return { success: true, data: null };
      },
      findMany: async (collection, query = {}) => {
        const rows: SmartImporterMockRow[] = [];
        for (const doc of table(collection).values()) {
          if (matches(doc, query)) rows.push(doc);
        }
        return { success: true, data: rows };
      },
      insert: async (collection, data) => {
        const id = String(data._id ?? data._externalId ?? `mock_${++nextId}`);
        const doc = { ...data, _id: id };
        table(collection).set(id, doc);
        return { success: true, data: doc };
      },
      update: async (collection, id, data) => {
        const existing = table(collection).get(id);
        if (!existing) return { success: false, data: null };
        const next: SmartImporterMockRow = { ...existing, ...data, _id: id };
        table(collection).set(id, next);
        return { success: true, data: next };
      },
      deleteMany: async (collection, query = {}) => {
        const col = table(collection);
        let deletedCount = 0;
        for (const [id, doc] of col) {
          if (matches(doc, query)) {
            col.delete(id);
            deletedCount += 1;
          }
        }
        return { success: true, data: { deletedCount } };
      },
      deleteOne: async (collection, query = {}) => {
        for (const [id, doc] of table(collection)) {
          if (matches(doc, query)) {
            table(collection).delete(id);
            return { success: true, data: { deletedCount: 1 } };
          }
        }
        return { success: true, data: { deletedCount: 0 } };
      },
    },
    collection: {
      createModel: async (_data?: SmartImporterMockDoc) => ({ success: true }),
    },
    rows: (collection) => [...(collections[collection]?.values() ?? [])],
  };
}
