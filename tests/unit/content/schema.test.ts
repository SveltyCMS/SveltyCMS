/**
 * @file tests/unit/content/schema.test.ts
 * @description Unit tests for the compiled schema contract, lifecycle hooks, and schema-model helpers.
 *
 * Features:
 * - `assertCompiledSchema`: missing `_id` fill, duplicate `db_fieldName`, soft empty fields, encrypt+unique warning
 * - `structureFingerprint`: stability + change sensitivity
 * - `beforeValidate`/`afterValidate` hooks, pipeline ordering, joined errors, custom `createError`
 * - `documentMatches`: operators, AND/OR/NOT, relations, dotted paths, shape caps, filterable guard
 * - `parseOrderBy`, `cacheControlFor`/`mergeCacheControl`, `SchemaModelError`
 */

import { describe, expect, it, vi } from "vitest";
import { assertCompiledSchema, structureFingerprint } from "@src/content/schema-contract";
import {
  applyAfterValidate,
  applyBeforeValidate,
  applySchemaHookPipeline,
  runAfterOperation,
  type SchemaHooks,
} from "@src/content/schema-hooks";
import {
  SchemaModelError,
  WHERE_LIMITS,
  cacheControlFor,
  documentMatches,
  mergeCacheControl,
  parseOrderBy,
} from "@src/content/schema-model";
import type { Schema } from "@src/content/types";

describe("assertCompiledSchema", () => {
  it("accepts a valid schema and fills missing _id", () => {
    const result = assertCompiledSchema(
      {
        name: "Posts",
        fields: [{ db_fieldName: "title", label: "Title" }],
      },
      "/tmp/posts.js",
    );
    expect(result.ok).toBe(true);
    expect(result.schema?._id).toBe("posts");
    expect(result.schema?.fields).toHaveLength(1);
  });

  it("rejects duplicate db_fieldName", () => {
    const result = assertCompiledSchema(
      {
        name: "Posts",
        fields: [{ db_fieldName: "title" }, { db_fieldName: "title" }],
      },
      "/tmp/posts.js",
    );
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => /duplicate/i.test(e))).toBe(true);
  });

  it("soft-accepts empty fields as draft with warning", () => {
    const result = assertCompiledSchema({ name: "Draft", fields: [] }, "/tmp/draft.js");
    expect(result.ok).toBe(true);
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it("rejects non-object modules", () => {
    const result = assertCompiledSchema(null, "/tmp/bad.js");
    expect(result.ok).toBe(false);
  });

  it("warns when encrypt:true is combined with unique:true", () => {
    const result = assertCompiledSchema(
      {
        name: "Contacts",
        fields: [{ db_fieldName: "ssn", encrypt: true, unique: true }],
      },
      "/tmp/contacts.js",
    );
    expect(result.ok).toBe(true);
    expect(result.errors.some((e) => /encrypt:true and unique:true/i.test(e))).toBe(true);
    expect(result.errors.some((e) => /non-deterministic IV/i.test(e))).toBe(true);
  });
});

describe("structureFingerprint", () => {
  it("is stable for equivalent node lists", () => {
    const nodes = [
      { _id: "a", path: "/a", order: 1, nodeType: "collection", name: "A" },
      { _id: "b", path: "/b", order: 2, nodeType: "category", name: "B" },
    ];
    expect(structureFingerprint(nodes)).toBe(structureFingerprint([...nodes]));
  });

  it("changes when structure changes", () => {
    const a = [{ _id: "a", path: "/a", order: 1, nodeType: "collection", name: "A" }];
    const b = [{ _id: "a", path: "/a", order: 2, nodeType: "collection", name: "A" }];
    expect(structureFingerprint(a)).not.toBe(structureFingerprint(b));
  });
});

const schema = {
  _id: "posts",
  name: "Posts",
  fields: [],
} as unknown as Schema;

const baseCtx = {
  schema,
  operation: "create" as const,
  tenantId: "t1",
  userId: "u1",
};

describe("applyBeforeValidate / applyAfterValidate", () => {
  it("returns data unchanged when hooks are missing", async () => {
    const data = { title: "Hello" };
    expect(await applyBeforeValidate(undefined, data, { ...baseCtx, document: data })).toEqual(
      data,
    );
    expect(await applyAfterValidate(null, data, { ...baseCtx, document: data })).toEqual(data);
  });

  it("runs beforeValidate transform", async () => {
    const hooks: SchemaHooks = {
      beforeValidate: (data) => ({
        ...data,
        slug: String(data.title || "")
          .toLowerCase()
          .replace(/\s+/g, "-"),
      }),
    };
    const result = await applyBeforeValidate(
      hooks,
      { title: "Hello World" },
      { ...baseCtx, document: { title: "Hello World" } },
    );
    expect(result.slug).toBe("hello-world");
  });

  it("runs afterValidate transform", async () => {
    const hooks: SchemaHooks = {
      afterValidate: (data) => ({ ...data, stamped: true }),
    };
    const result = await applyAfterValidate(
      hooks,
      { title: "x" },
      { ...baseCtx, document: { title: "x" } },
    );
    expect(result.stamped).toBe(true);
  });

  it("supports async hooks", async () => {
    const hooks: SchemaHooks = {
      beforeValidate: async (data) => {
        await Promise.resolve();
        return { ...data, async: true };
      },
    };
    const result = await applyBeforeValidate(hooks, { a: 1 }, { ...baseCtx, document: { a: 1 } });
    expect(result.async).toBe(true);
  });
});

describe("applySchemaHookPipeline", () => {
  it("runs beforeValidate → validate → afterValidate in order", async () => {
    const order: string[] = [];
    const hooks: SchemaHooks = {
      beforeValidate: (data) => {
        order.push("before");
        return { ...data, title: String(data.title || "").trim() };
      },
      afterValidate: (data) => {
        order.push("after");
        return { ...data, ok: true };
      },
    };
    const validate = vi.fn((data: Record<string, unknown>) => {
      order.push("validate");
      if (!data.title) return ["title required"];
    });

    const result = await applySchemaHookPipeline(hooks, { title: "  Post  " }, baseCtx, validate);

    expect(order).toEqual(["before", "validate", "after"]);
    expect(result.title).toBe("Post");
    expect(result.ok).toBe(true);
    expect(validate).toHaveBeenCalledWith(expect.objectContaining({ title: "Post" }));
  });

  it("throws when validate returns errors (after beforeValidate)", async () => {
    const after = vi.fn((data: Record<string, unknown>) => data);
    const hooks: SchemaHooks = {
      beforeValidate: (data) => ({ ...data, n: Number(data.n) }),
      afterValidate: after,
    };

    await expect(
      applySchemaHookPipeline(hooks, { n: "bad" }, baseCtx, () => ["invalid number"]),
    ).rejects.toThrow(/invalid number/);
    expect(after).not.toHaveBeenCalled();
  });

  it("passes when validate returns empty array", async () => {
    const result = await applySchemaHookPipeline(
      {
        afterValidate: (d) => ({ ...d, done: true }),
      },
      { x: 1 },
      baseCtx,
      () => [],
    );
    expect(result.done).toBe(true);
  });

  it("throws a plain Error with joined messages by default", async () => {
    await expect(
      applySchemaHookPipeline(undefined, { x: 1 }, baseCtx, () => ["missing title", "bad slug"]),
    ).rejects.toThrow("missing title; bad slug");
  });

  it("uses the custom createError factory and passes the raw messages array", async () => {
    const factory = vi.fn((msgs: string[]) => {
      const err = new Error(msgs.join("; ")) as Error & { code?: string };
      err.code = "FIELD_VALIDATION_ERROR";
      return err;
    });

    await expect(
      applySchemaHookPipeline(undefined, { x: 1 }, baseCtx, () => ["e1", "e2"], {
        createError: factory,
      }),
    ).rejects.toMatchObject({ message: "e1; e2", code: "FIELD_VALIDATION_ERROR" });

    expect(factory).toHaveBeenCalledWith(["e1", "e2"]);
  });

  it("does not invoke createError when validation passes", async () => {
    const factory = vi.fn((msgs: string[]) => new Error(msgs.join("; ")));
    const result = await applySchemaHookPipeline(undefined, { x: 1 }, baseCtx, () => [], {
      createError: factory,
    });
    expect(result).toEqual({ x: 1 });
    expect(factory).not.toHaveBeenCalled();
  });
});

describe("applySchemaHookPipeline — resolveInput / validate / beforeOperation", () => {
  it("runs field then list resolveInput before beforeValidate", async () => {
    const order: string[] = [];
    const hooks: SchemaHooks = {
      resolveInput: (data) => {
        order.push("list:resolveInput");
        return data;
      },
      beforeValidate: (data) => {
        order.push("beforeValidate");
        return data;
      },
    };
    const fields = [
      {
        db_fieldName: "title",
        hooks: {
          resolveInput: (data: Record<string, unknown>) => {
            order.push("field:resolveInput");
            return { ...data, resolved: true };
          },
        },
      },
    ];

    const result = await applySchemaHookPipeline(hooks, { title: "x" }, baseCtx, undefined, {
      fields,
    });

    expect(order).toEqual(["field:resolveInput", "list:resolveInput", "beforeValidate"]);
    expect(result.resolved).toBe(true);
  });

  it("joins field, list and callback validation errors once and aborts the pipeline", async () => {
    const beforeOperation = vi.fn((data: Record<string, unknown>) => data);
    const afterValidate = vi.fn((data: Record<string, unknown>) => data);
    const hooks: SchemaHooks = {
      validate: () => "list error",
      beforeOperation,
      afterValidate,
    };
    const fields = [{ db_fieldName: "title", hooks: { validate: () => ["field error"] } }];

    await expect(
      applySchemaHookPipeline(hooks, { title: "" }, baseCtx, () => ["callback error"], { fields }),
    ).rejects.toThrow("field error; list error; callback error");
    expect(beforeOperation).not.toHaveBeenCalled();
    expect(afterValidate).not.toHaveBeenCalled();
  });

  it("runs field then list beforeOperation before afterValidate", async () => {
    const order: string[] = [];
    const hooks: SchemaHooks = {
      beforeOperation: (data) => {
        order.push("list:beforeOperation");
        return data;
      },
      afterValidate: (data) => {
        order.push("afterValidate");
        return data;
      },
    };
    const fields = [
      {
        db_fieldName: "title",
        hooks: {
          beforeOperation: (data: Record<string, unknown>) => {
            order.push("field:beforeOperation");
            return data;
          },
        },
      },
    ];

    await applySchemaHookPipeline(hooks, { title: "x" }, baseCtx, undefined, { fields });
    expect(order).toEqual(["field:beforeOperation", "list:beforeOperation", "afterValidate"]);
  });
});

describe("runAfterOperation", () => {
  it("runs field then list afterOperation with the final document", async () => {
    const order: string[] = [];
    const hooks: SchemaHooks = {
      afterOperation: (data) => {
        order.push("list");
        expect(data).toEqual({ title: "x" });
      },
    };
    const fields = [
      {
        db_fieldName: "title",
        hooks: {
          afterOperation: () => {
            order.push("field");
          },
        },
      },
    ];

    await runAfterOperation(hooks, fields, { title: "x" }, baseCtx);
    expect(order).toEqual(["field", "list"]);
  });

  it("resolves as a no-op without list or field hooks", async () => {
    await expect(
      runAfterOperation(undefined, undefined, { a: 1 }, baseCtx),
    ).resolves.toBeUndefined();
  });

  it("propagates failures to the caller (write paths catch and log)", async () => {
    const hooks: SchemaHooks = {
      afterOperation: () => {
        throw new Error("audit down");
      },
    };
    await expect(runAfterOperation(hooks, undefined, { a: 1 }, baseCtx)).rejects.toThrow(
      "audit down",
    );
  });
});

const fields = [
  { name: "Title", db_fieldName: "title", type: "string" },
  { name: "views", db_fieldName: "views", type: "number", isOrderable: true },
  { name: "locked", db_fieldName: "locked", type: "string", isOrderable: false },
  {
    name: "limited",
    db_fieldName: "limited",
    type: "string",
    isOrderable: ({ user }: { user?: unknown }) => Boolean(user),
  },
  { name: "secret", db_fieldName: "secret", type: "string", isFilterable: false },
  {
    name: "Owner",
    db_fieldName: "ownerId",
    type: "string",
    cacheHint: { maxAge: 60, scope: "public" },
  },
  { name: "Token", db_fieldName: "token", type: "string", cacheHint: { maxAge: 300 } },
];

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof SchemaModelError) return err.code;
    return `not-schema-model: ${String(err)}`;
  }
  return "no-error";
}

describe("documentMatches", () => {
  it("matches plain equality, including a JSON-string where", () => {
    expect(documentMatches({ status: "publish" }, { status: "publish" })).toBe(true);
    expect(documentMatches({ status: "draft" }, { status: "publish" })).toBe(false);
    expect(documentMatches({ status: "publish" }, '{"status":"publish"}')).toBe(true);
    expect(documentMatches({ a: 1 }, undefined)).toBe(true);
  });

  it("applies scalar operators", () => {
    const doc = { views: 6, title: "Hello World", tags: ["a", "b"] };
    expect(documentMatches(doc, { views: { gt: 5 } })).toBe(true);
    expect(documentMatches(doc, { views: { gte: 6 } })).toBe(true);
    expect(documentMatches(doc, { views: { lt: 6 } })).toBe(false);
    expect(documentMatches(doc, { views: { lte: 6 } })).toBe(true);
    expect(documentMatches(doc, { views: { in: [1, 6] } })).toBe(true);
    expect(documentMatches(doc, { views: { not: 6 } })).toBe(false);
    expect(documentMatches(doc, { title: { contains: "lo Wo" } })).toBe(true);
    expect(documentMatches(doc, { tags: { contains: "b" } })).toBe(true);
  });

  it("combines with AND / OR / NOT", () => {
    const doc = { status: "publish", views: 6 };
    expect(documentMatches(doc, { AND: [{ status: "publish" }, { views: { gt: 5 } }] })).toBe(true);
    expect(documentMatches(doc, { OR: [{ status: "draft" }, { views: { gt: 5 } }] })).toBe(true);
    expect(documentMatches(doc, { NOT: { status: "draft" } })).toBe(true);
    expect(documentMatches(doc, { NOT: { status: "publish" } })).toBe(false);
  });

  it("evaluates relation some / none / every", () => {
    const doc = { tags: ["a", "b"] };
    expect(documentMatches(doc, { tags: { some: "a" } })).toBe(true);
    expect(documentMatches(doc, { tags: { none: "c" } })).toBe(true);
    expect(documentMatches(doc, { tags: { every: { in: ["a", "b"] } } })).toBe(true);
    expect(documentMatches(doc, { tags: { every: "a" } })).toBe(false);
    expect(documentMatches({ tags: [] }, { tags: { every: "a" } })).toBe(true);
  });

  it("resolves dotted paths", () => {
    expect(documentMatches({ meta: { published: true } }, { "meta.published": true })).toBe(true);
    expect(documentMatches({ meta: { published: false } }, { "meta.published": true })).toBe(false);
  });

  it("rejects filters on isFilterable: false fields", () => {
    expect(codeOf(() => documentMatches({ secret: "x" }, { secret: "x" }, fields))).toBe(
      "WHERE_FIELD_NOT_FILTERABLE",
    );
  });

  it("enforces the where shape caps", () => {
    expect(
      codeOf(() =>
        documentMatches({ title: "x" }, { title: { equals: "a".repeat(WHERE_LIMITS.maxLength) } }),
      ),
    ).toBe("WHERE_TOO_LARGE");

    const deep = { a: { b: { c: { d: { e: { f: { g: 1 } } } } } } };
    expect(codeOf(() => documentMatches({}, deep))).toBe("WHERE_TOO_DEEP");

    const wide = Object.fromEntries(
      Array.from({ length: 100 }, (_, index) => [`f${index}`, index]),
    );
    expect(codeOf(() => documentMatches({}, wide))).toBe("WHERE_TOO_COMPLEX");

    expect(codeOf(() => documentMatches({}, "{not json"))).toBe("WHERE_INVALID");
  });
});

describe("parseOrderBy", () => {
  it("parses the documented forms", () => {
    expect(parseOrderBy("title", fields)).toEqual({ field: "title", direction: "asc" });
    expect(parseOrderBy("+title", fields)).toEqual({ field: "title", direction: "asc" });
    expect(parseOrderBy("-views", fields)).toEqual({ field: "views", direction: "desc" });
    expect(parseOrderBy("views:desc", fields)).toEqual({ field: "views", direction: "desc" });
    expect(parseOrderBy("views asc", fields)).toEqual({ field: "views", direction: "asc" });
  });

  it("rejects unknown and non-orderable fields", () => {
    expect(codeOf(() => parseOrderBy("nope", fields))).toBe("ORDERBY_UNKNOWN_FIELD");
    expect(codeOf(() => parseOrderBy("locked", fields))).toBe("ORDERBY_FIELD_NOT_ORDERABLE");
    expect(codeOf(() => parseOrderBy("limited", fields))).toBe("ORDERBY_FIELD_NOT_ORDERABLE");
    expect(parseOrderBy("limited", fields, { user: { _id: "u1" } })).toEqual({
      field: "limited",
      direction: "asc",
    });
    expect(codeOf(() => parseOrderBy("", fields))).toBe("ORDERBY_INVALID");
  });
});

describe("cacheControlFor / mergeCacheControl", () => {
  it("emits the tightest maxAge and keeps private scope", () => {
    expect(cacheControlFor(fields, ["ownerId"])).toBe("public, max-age=60");
    expect(cacheControlFor(fields, ["token"])).toBe("private, max-age=300");
    expect(cacheControlFor(fields, ["ownerId", "token"])).toBe("private, max-age=60");
    expect(cacheControlFor(fields)).toBe("private, max-age=60");
  });

  it("returns null when no requested field declares a hint", () => {
    expect(cacheControlFor(fields, ["title"])).toBeNull();
    expect(cacheControlFor([])).toBeNull();
  });

  it("merges private wins and the minimum maxAge", () => {
    expect(mergeCacheControl(null, "public, max-age=60")).toBe("public, max-age=60");
    expect(mergeCacheControl("public, max-age=60", null)).toBe("public, max-age=60");
    expect(mergeCacheControl("public, max-age=60", "private, max-age=300")).toBe(
      "private, max-age=60",
    );
    expect(mergeCacheControl("no-store", "public, max-age=10")).toBe("public, max-age=10");
    expect(mergeCacheControl(null, null)).toBeNull();
  });

  it("carries a stable code on SchemaModelError", () => {
    const error = new SchemaModelError("message", "SOME_CODE");
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("SchemaModelError");
    expect(error.code).toBe("SOME_CODE");
  });
});
