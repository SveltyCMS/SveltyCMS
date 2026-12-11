/**
 * @file tests/unit/sdk/write-pipeline-required.test.ts
 * @description Server-side create validation (API-03 / round-1 “Content not enforced”):
 * required fields and the publication status are checked on every non-system write,
 * and the status is normalized to the stored vocabulary.
 */

import { describe, expect, it } from "vitest";
import { prepareWritePayload } from "@src/services/sdk/namespaces/collections/write-pipeline";
import { ensureSchemaHotFlags } from "@src/services/sdk/namespaces/collections/schema-store";
import type { Schema } from "@src/content/types";

const requiredSchema = {
  _id: "Required",
  name: "Required",
  fields: [
    { db_fieldName: "title", widget: { Name: "Input" }, type: "string", required: true },
    { db_fieldName: "slug", widget: { Name: "Input" }, type: "string", required: true },
    { db_fieldName: "body", widget: { Name: "RichText" }, type: "string" },
  ],
} as unknown as Schema;

const editor = { _id: "u-1", role: "editor" };

function prepare(data: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const hot = ensureSchemaHotFlags(requiredSchema);
  return Promise.resolve().then(() =>
    prepareWritePayload(data, requiredSchema, hot, {
      user: editor,
      operation: "create",
      tenantId: "tenant-a" as never,
      ...extra,
    }),
  );
}

describe("create validation (API-03)", () => {
  it("rejects a create with missing required fields", async () => {
    await expect(prepare({})).rejects.toMatchObject({
      status: 400,
      code: "FIELD_VALIDATION_ERROR",
    });
  });

  it("rejects a create whose required field is blank", async () => {
    await expect(prepare({ title: "", slug: "s" })).rejects.toMatchObject({
      status: 400,
      code: "FIELD_VALIDATION_ERROR",
    });
  });

  it("accepts a create with every required field filled", async () => {
    await expect(prepare({ title: "Hello", slug: "hello" })).resolves.toMatchObject({
      title: "Hello",
      slug: "hello",
    });
  });

  it("lets system and skipValidation writes through (imports/benchmarks)", async () => {
    await expect(prepare({}, { system: true })).resolves.toBeDefined();
    await expect(prepare({}, { skipValidation: true })).resolves.toBeDefined();
  });

  it("normalizes a case-variant publish status", async () => {
    const prepared = await prepare({ title: "Hello", slug: "hello", status: "PUBLISH" });
    expect(prepared.status).toBe("publish");
  });

  it("rejects an unknown status value", async () => {
    await expect(prepare({ title: "Hello", slug: "hello", status: "xyz" })).rejects.toMatchObject({
      status: 400,
      code: "FIELD_VALIDATION_ERROR",
    });
  });
});
