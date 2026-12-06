/**
 * @file tests/unit/hooks/collection-read-lane-serializer-identity.test.ts
 * @description Pins the read lane's list serialization to native `JSON.stringify`.
 *
 * `handle-collection-read-lane.ts` used to call
 * `serializeArrayFast(envelope.data, serializeRowFast)` — a hand-rolled,
 * string-concatenating serializer in `src/utils/fast-json.ts`. Measured on a
 * 200-row list it cost 878.7 us against 115.7 us for `JSON.stringify`
 * (paired median, -86.8 %, p95 -86.2 %), and its own contract was "be
 * byte-identical to JSON.stringify". A serializer whose documented job is to
 * reproduce another function is pure overhead, so the lane now calls the native
 * one and the helper is deleted.
 *
 * This test is the proof of both halves:
 * 1. the deleted helper is gone from the module (dynamic import — a surviving
 *    export fails here, a re-added import in the lane fails `tsc`),
 * 2. the output is byte-identical to what it produced, on the same 200-row
 *    fixture the A/B measured, with the byte length and SHA-256 pinned.
 *
 * The legacy code below is a verbatim copy of the deleted implementation. It is
 * the oracle: never "fix" it, or the identity it proves disappears.
 */

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

const NOW = Date.UTC(2026, 11, 6, 12, 0, 0);
const ISO = new Date(NOW).toISOString();

/** The wire row shape the lane serializes (fixture of the C1 microbench case). */
function makeRow(i: number) {
  return {
    _id: `row_${i}`,
    path: `/posts/${i}`,
    parentId: null,
    nodeType: "collection",
    status: "publish",
    name: `Post ${i}`,
    slug: `post-${i}`,
    icon: null,
    description: "A description",
    metadata: '{"a":1,"b":2}',
    translations: "[]",
    position: i,
    isPublished: true,
    publishedAt: ISO,
    collectionDef: "{}",
    isDeleted: false,
    deletedAt: null,
    source: "filesystem",
    tenantId: "default",
    createdAt: ISO,
    updatedAt: ISO,
    // Flattened `data` blob (the SQL adapter row's `data` column, parsed).
    title: `Post number ${i} about performance work in the CMS`,
    subtitle: "A reasonably long subtitle that occupies a line of the document",
    body: "Lorem ipsum dolor sit amet, consectetur adipiscing elit. ".repeat(12),
    seo: { title: `Post ${i}`, description: "desc ".repeat(20), keywords: ["cms", "perf", i] },
    tags: ["alpha", "beta", "gamma"],
    author: { _id: "u_1", name: "Editor" },
    blocks: [
      { type: "paragraph", text: "Some paragraph content".repeat(3) },
      { type: "image", src: "/files/a.jpg", alt: "alt" },
    ],
    _collection: { id: "posts", name: "posts", label: "Posts" },
  };
}

const ROWS = Array.from({ length: 200 }, (_, i) => makeRow(i));
/** Post-C2 lane input: the same rows without the per-row `_collection` meta. */
const WIRE_ROWS = ROWS.map(({ _collection, ...rest }) => rest);

/* ------------------------------------------------------------------ legacy ---
 * Verbatim copy of the deleted src/utils/fast-json.ts:117 (`serializeArrayFast`)
 * and :148 (`serializeRowFast`) plus their two module-level regexes.
 */
const INTEGER_KEY_RE = /^(0|[1-9]\d*)$/;
const LONE_SURROGATE_RE = /[\uD800-\uDFFF]/;

function fastEscapeString(str: string): string {
  if (typeof str !== "string") return String(str ?? "");
  const len = str.length;
  let needsEscape = false;
  for (let i = 0; i < len; i++) {
    const code = str.charCodeAt(i);
    if (code === 34 || code === 92 || code < 32) {
      needsEscape = true;
      break;
    }
  }
  if (!needsEscape) {
    return str;
  }
  return JSON.stringify(str).slice(1, -1);
}

function legacySerializeArrayFast<T>(items: T[], serializer: (item: T) => string): string {
  if (!Array.isArray(items) || items.length === 0) return "[]";
  const parts: string[] = Array.from({ length: items.length });
  for (let i = 0; i < items.length; i++) {
    parts[i] = serializer(items[i]);
  }
  return `[${parts.join(",")}]`;
}

function legacySerializeRowFast(row: unknown): string {
  if (!row || typeof row !== "object" || Array.isArray(row)) {
    return JSON.stringify(row) ?? "null";
  }
  const record = row as Record<string, unknown>;
  const keys = Object.keys(record);
  let out = "{";
  let first = true;
  for (const k of keys) {
    const k0 = k.charCodeAt(0);
    if (k0 >= 48 && k0 <= 57 && INTEGER_KEY_RE.test(k)) return JSON.stringify(row);
    const v = record[k];
    let s: string | undefined;
    switch (typeof v) {
      case "string":
        if (LONE_SURROGATE_RE.test(v)) {
          s = JSON.stringify(v);
        } else {
          s = `"${fastEscapeString(v)}"`;
        }
        break;
      case "number":
        s = Number.isFinite(v) ? String(v) : "null";
        break;
      case "boolean":
        s = v ? "true" : "false";
        break;
      case "undefined":
        continue;
      case "object":
        s = v === null ? "null" : JSON.stringify(v);
        break;
      default:
        return JSON.stringify(row);
    }
    out += `${first ? "" : ","}"${fastEscapeString(k)}":${s}`;
    first = false;
  }
  return out + "}";
}
/* -------------------------------------------------------------- end legacy --- */

describe("collection read lane list serializer", () => {
  it("no longer exports the hand-rolled helpers", async () => {
    const mod = await import("@src/utils/fast-json");
    expect("serializeRowFast" in mod).toBe(false);
    expect("serializeArrayFast" in mod).toBe(false);
    // Its only other user, `serializeItemsEnvelopeSafe`, went with it.
    expect("serializeItemsEnvelopeSafe" in mod).toBe(false);
  });

  it("JSON.stringify is byte-identical to the deleted serializer on 200 rows", () => {
    const native = JSON.stringify(ROWS);
    const legacy = legacySerializeArrayFast(ROWS, legacySerializeRowFast);

    expect(native).toBe(legacy);
    // Pinned bytes: the same output both arms produced in the A/B run.
    expect(Buffer.byteLength(native, "utf8")).toBe(353_521);
    expect(createHash("sha256").update(native).digest("hex")).toBe(
      "5a4f022af8ac3a145c8898f4dfc2983074855f4df6c17969bf918cdc984ce4b8",
    );
  });

  it("keeps byte-identity on the post-C2 row shape the lane actually sends", () => {
    const native = JSON.stringify(WIRE_ROWS);
    const legacy = legacySerializeArrayFast(WIRE_ROWS, legacySerializeRowFast);

    expect(native).toBe(legacy);
    expect(native).not.toContain('"_collection"');
    expect(JSON.parse(native)[0].title).toBe(ROWS[0].title);
  });
});
