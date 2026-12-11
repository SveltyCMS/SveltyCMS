/**
 * @file tests/unit/plugins/ab-testing-ledger.test.ts
 * @description A/B Testing plugin — adapter-portable ledger. Exercises the
 * `crud.*` contract with an in-memory fake so the same code path is proven
 * independent of the SQL/Mongo engine.
 */

import { describe, expect, it } from "vitest";
import type { IDBAdapter } from "@src/databases/db-interface";
import {
  AB_ASSIGNMENTS_COLLECTION,
  AB_EVENTS_COLLECTION,
  findAssignment,
  recordAssignment,
  recordGoal,
  tallyExperiment,
} from "@src/plugins/ab-testing/ledger";

type Row = Record<string, unknown>;

function fakeDb(): IDBAdapter {
  const store = new Map<string, Map<string, Row>>();
  let seq = 0;
  const collection = (name: string): Map<string, Row> => {
    let map = store.get(name);
    if (!map) {
      map = new Map();
      store.set(name, map);
    }
    return map;
  };
  const matches = (row: Row, filter: Row): boolean =>
    Object.entries(filter).every(([key, value]) => row[key] === value);

  const crud = {
    findOne: async (name: string, filter: Row) => {
      for (const row of collection(name).values()) {
        if (matches(row, filter)) return { success: true, data: row };
      }
      return { success: true, data: null };
    },
    findMany: async (name: string, filter: Row, options?: { limit?: number }) => {
      const rows = [...collection(name).values()].filter((row) => matches(row, filter));
      return { success: true, data: rows.slice(0, options?.limit ?? rows.length) };
    },
    findById: async (name: string, id: string, options?: { tenantId?: string }) => {
      const row = collection(name).get(String(id)) ?? null;
      if (row && options?.tenantId && row.tenantId !== options.tenantId) {
        return { success: true, data: null };
      }
      return { success: true, data: row };
    },
    insert: async (name: string, data: Row) => {
      const id = `id-${++seq}`;
      const row: Row = { _id: id, createdAt: "2026-01-01T00:00:00.000Z", ...data };
      collection(name).set(id, row);
      return { success: true, data: row };
    },
  };

  return { crud } as unknown as IDBAdapter;
}

const variants = [
  { id: "control", weight: 50 },
  { id: "variant", weight: 50 },
];

describe("ab-testing ledger", () => {
  it("is sticky: a second assignment returns the first row", async () => {
    const db = fakeDb();
    const first = await recordAssignment(db, {
      tenantId: "t1",
      experimentId: "exp-1",
      variantId: "control",
      visitorId: "visitor-hash",
    });
    const second = await recordAssignment(db, {
      tenantId: "t1",
      experimentId: "exp-1",
      variantId: "variant",
      visitorId: "visitor-hash",
    });
    expect(first).not.toBeNull();
    expect(second?._id).toBe(first!._id);
    expect(second?.variantId).toBe("control");
  });

  it("is tenant-scoped", async () => {
    const db = fakeDb();
    await recordAssignment(db, {
      tenantId: "t1",
      experimentId: "exp-1",
      variantId: "control",
      visitorId: "v",
    });
    expect(await findAssignment(db, "t2", "exp-1", "v")).toBeNull();
    expect(await findAssignment(db, "t1", "exp-1", "v")).not.toBeNull();
  });

  it("records a goal once per assignment and goal", async () => {
    const db = fakeDb();
    const assignment = await recordAssignment(db, {
      tenantId: "t1",
      experimentId: "exp-1",
      variantId: "variant",
      visitorId: "v",
    });
    const id = String(assignment!._id);
    expect(await recordGoal(db, { tenantId: "t1", assignmentId: id, goal: "signup" })).toBe(true);
    // Duplicate is a no-op success.
    expect(await recordGoal(db, { tenantId: "t1", assignmentId: id, goal: "signup" })).toBe(true);

    const tally = await tallyExperiment(db, "t1", "exp-1", variants);
    const variant = tally.find((s) => s.id === "variant");
    expect(variant?.visitors).toBe(1);
    expect(variant?.convertedVisitors).toBe(1);
  });

  it("rejects a goal for an assignment outside the tenant or missing", async () => {
    const db = fakeDb();
    expect(await recordGoal(db, { tenantId: "t1", assignmentId: "missing", goal: "signup" })).toBe(
      false,
    );

    const assignment = await recordAssignment(db, {
      tenantId: "t1",
      experimentId: "exp-1",
      variantId: "control",
      visitorId: "v",
    });
    const id = String(assignment!._id);
    expect(await recordGoal(db, { tenantId: "t2", assignmentId: id, goal: "signup" })).toBe(false);
  });

  it("tallies unique visitors and converted visitors per variant", async () => {
    const db = fakeDb();
    const a = await recordAssignment(db, {
      tenantId: "t1",
      experimentId: "exp-2",
      variantId: "control",
      visitorId: "c1",
    });
    await recordAssignment(db, {
      tenantId: "t1",
      experimentId: "exp-2",
      variantId: "control",
      visitorId: "c2",
    });
    await recordAssignment(db, {
      tenantId: "t1",
      experimentId: "exp-2",
      variantId: "variant",
      visitorId: "v1",
    });
    await recordGoal(db, { tenantId: "t1", assignmentId: String(a!._id), goal: "signup" });
    // Same visitor converting twice must count once.
    await recordGoal(db, { tenantId: "t1", assignmentId: String(a!._id), goal: "purchase" });

    const tally = await tallyExperiment(db, "t1", "exp-2", variants);
    expect(tally.find((s) => s.id === "control")).toMatchObject({
      visitors: 2,
      convertedVisitors: 1,
    });
    expect(tally.find((s) => s.id === "variant")).toMatchObject({
      visitors: 1,
      convertedVisitors: 0,
    });
    // The collection constants are the portable names.
    expect(AB_ASSIGNMENTS_COLLECTION.startsWith("plugin_ab-testing_")).toBe(true);
    expect(AB_EVENTS_COLLECTION.startsWith("plugin_ab-testing_")).toBe(true);
  });
});
