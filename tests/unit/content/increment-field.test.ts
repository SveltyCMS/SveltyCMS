/**
 * @file tests/unit/content/increment-field.test.ts
 * @description Regression tests for the atomic-increment field surface: only a
 * schema-declared, unencrypted numeric field may be incremented; physical/system
 * columns and non-numeric fields are rejected before the adapter sees them.
 */

import { describe, expect, it } from "vitest";
import { assertIncrementableField } from "@src/content/increment-field";

const schema = {
  fields: [
    { db_fieldName: "views", type: "number" },
    { db_fieldName: "stock", type: "integer" },
    { db_fieldName: "title", type: "text" },
    { db_fieldName: "secretCount", type: "number", encrypt: true },
  ],
};

describe("assertIncrementableField", () => {
  it("accepts declared numeric and integer fields", () => {
    expect(() => assertIncrementableField(schema, "views")).not.toThrow();
    expect(() => assertIncrementableField(schema, "stock")).not.toThrow();
  });

  it("rejects physical/system columns even when a schema field shadows them", () => {
    for (const field of ["data", "tenantId", "status", "isDeleted", "_id", "createdAt"]) {
      expect(() => assertIncrementableField(schema, field)).toThrow(/not incrementable/);
    }
  });

  it("rejects unknown, non-numeric, and encrypted fields", () => {
    expect(() => assertIncrementableField(schema, "missing")).toThrow(/Unknown field/);
    expect(() => assertIncrementableField(schema, "title")).toThrow(/not numeric/);
    expect(() => assertIncrementableField(schema, "secretCount")).toThrow(/encrypted/);
  });
});
