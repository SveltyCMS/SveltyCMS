/**
 * @file tests/unit/utils/native-utils-clone.test.ts
 * @description Pins the deep-clone semantics of `deepClone` from native-utils:
 * nested-structure independence, `Date` preservation (as opposed to the legacy
 * JSON round-trip that emitted ISO strings), function stripping through the
 * JSON fallback, and cycle rejection at depth > 500.
 */

import { describe, it, expect } from "vitest";
import { deepClone } from "@src/utils/native-utils";

describe("native-utils — deepClone", () => {
  it("deep-clones nested objects and arrays with no shared references", () => {
    const original = {
      id: "node-1",
      tags: ["a", "b"],
      nested: {
        level: 2,
        list: [{ value: 1 }, { value: 2 }],
      },
    };

    const copy = deepClone(original);

    expect(copy).toEqual(original);
    expect(copy).not.toBe(original);
    expect(copy.tags).not.toBe(original.tags);
    expect(copy.nested).not.toBe(original.nested);
    expect(copy.nested.list).not.toBe(original.nested.list);
    expect(copy.nested.list[0]).not.toBe(original.nested.list[0]);
  });

  it("produces a clone that is fully independent of the source", () => {
    const original = { a: 1, nested: { b: [1, 2, 3] } };
    const copy = deepClone(original);

    // Mutating the clone must not leak into the source.
    copy.a = 999;
    copy.nested.b.push(4);
    copy.nested.b[0] = -1;

    expect(original.a).toBe(1);
    expect(original.nested.b).toEqual([1, 2, 3]);

    // Mutating the source must not leak into the clone either.
    original.nested.b.push(5);

    expect(copy.nested.b).toEqual([-1, 2, 3, 4]);
  });

  it("preserves Date instances (chosen behaviour, unlike a JSON round-trip)", () => {
    const source = {
      updatedAt: new Date("2026-01-02T03:04:05.678Z"),
      meta: { createdAt: new Date("2025-05-06T07:08:09.000Z") },
    };

    const copy = deepClone(source);

    // A JSON round-trip would yield strings here; `deepClone` keeps Dates.
    expect(copy.updatedAt).toBeInstanceOf(Date);
    expect(copy.meta.createdAt).toBeInstanceOf(Date);
    expect(copy.updatedAt.getTime()).toBe(source.updatedAt.getTime());
    expect(copy.meta.createdAt.getTime()).toBe(source.meta.createdAt.getTime());
    // ...but they must be fresh instances, not shared references.
    expect(copy.updatedAt).not.toBe(source.updatedAt);
    expect(copy.meta.createdAt).not.toBe(source.meta.createdAt);
  });

  it("clones a top-level Date into a new Date instance", () => {
    const source = new Date("2024-12-25T00:00:00.000Z");
    const copy = deepClone(source);

    expect(copy).toBeInstanceOf(Date);
    expect(copy).not.toBe(source);
    expect(copy.getTime()).toBe(source.getTime());
  });

  it("keeps plain JSON-shaped data JSON-equivalent", () => {
    const source = {
      s: "text",
      n: 42,
      b: true,
      nil: null,
      arr: [1, "two", { three: 3 }],
    };

    const copy = deepClone(source);

    expect(copy).toEqual(source);
    expect(JSON.stringify(copy)).toBe(JSON.stringify(source));
  });

  it("uses the JSON fallback to strip functions (matching legacy behaviour)", () => {
    const topLevel = deepClone({ keep: 1, fn: () => 2 });
    expect(topLevel).toEqual({ keep: 1 });
    expect("fn" in topLevel).toBe(false);

    const nested = deepClone({
      keep: 1,
      nested: { drop: () => 3 },
      arr: [1, () => 4],
    });

    // JSON.stringify drops object keys holding functions and maps array
    // function members to null.
    expect(nested).toEqual({ keep: 1, nested: {}, arr: [1, null] });
  });

  it("throws on cyclic structures via the depth>500 JSON fallback", () => {
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;

    expect(() => deepClone(cyclic)).toThrow();

    const cyclicArray: unknown[] = [1];
    cyclicArray.push(cyclicArray);

    expect(() => deepClone(cyclicArray)).toThrow();
  });
});
