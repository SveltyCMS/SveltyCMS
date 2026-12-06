/**
 * @file tests/unit/services/backup-export-sanitization.test.ts
 * @description Both export paths (backup and content package) must strip the same
 * secret fields, including secrets nested inside arrays.
 *
 * Regression: the backup copy knew about `accessToken`/`refreshToken` but did not
 * descend into arrays, while the content-package copy descended into arrays but
 * used a narrower field list. A document like
 * `{ connectors: [{ refreshToken: "..." }] }` therefore leaked through one path
 * or the other.
 */

import { describe, expect, it } from "vitest";
import { BackupService } from "@src/services/core/backup-service";
import { ContentPackageService } from "@src/services/core/content-package-service";
import { SENSITIVE_EXPORT_FIELDS, sanitizeExportRecord } from "@utils/security/sanitize-export";

type Sanitizer = {
  sanitizeEntry(entry: Record<string, unknown>): Record<string, unknown>;
};

const EXPORT_PATHS: Array<[string, Sanitizer]> = [
  ["backup", new BackupService() as unknown as Sanitizer],
  ["content package", new ContentPackageService() as unknown as Sanitizer],
];

const SECRET_VALUES = [
  "pw-secret",
  "hash-secret",
  "hashed-secret",
  "secret-value",
  "token-value",
  "api-key-value",
  "private-key-value",
  "encryption-key-value",
  "jwt-secret-value",
  "refresh-value",
  "access-value",
];

const SECRET_FIELDS = [
  "password",
  "passwordHash",
  "hashedPassword",
  "secret",
  "token",
  "apiKey",
  "privateKey",
  "encryptionKey",
  "jwtSecret",
  "refreshToken",
  "accessToken",
] as const;

function collectKeys(value: unknown, keys: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, keys);
    return keys;
  }
  if (value && typeof value === "object" && !(value instanceof Date)) {
    for (const [key, child] of Object.entries(value)) {
      keys.push(key);
      collectKeys(child, keys);
    }
  }
  return keys;
}

function documentWithEverySecret(): Record<string, unknown> {
  return {
    _id: "doc-1",
    title: "Quarterly report",
    password: "pw-secret",
    passwordHash: "hash-secret",
    hashedPassword: "hashed-secret",
    secret: "secret-value",
    token: "token-value",
    apiKey: "api-key-value",
    privateKey: "private-key-value",
    encryptionKey: "encryption-key-value",
    jwtSecret: "jwt-secret-value",
    refreshToken: "refresh-value",
    accessToken: "access-value",
    // The shapes that used to survive one of the two paths.
    connectors: [
      {
        provider: "google",
        refreshToken: "refresh-value",
        nested: { accessToken: "access-value", keep: "nested-ok" },
      },
    ],
    matrix: [[{ token: "token-value", label: "kept" }], "plain"],
  };
}

describe("shared export sanitizer", () => {
  it("declares the union of both historical field lists", () => {
    // `accessToken`/`refreshToken` came from the backup list; the rest are the
    // common fields. Losing either pair re-opens the divergence.
    for (const field of [...SECRET_FIELDS, "accessToken", "refreshToken"]) {
      expect(SENSITIVE_EXPORT_FIELDS.has(field)).toBe(true);
    }
  });

  it("strips secrets nested in arrays and objects", () => {
    const out = sanitizeExportRecord(documentWithEverySecret());
    const keys = collectKeys(out);
    for (const field of SECRET_FIELDS) {
      expect(keys).not.toContain(field);
    }
    const serialized = JSON.stringify(out);
    for (const secret of SECRET_VALUES) {
      expect(serialized).not.toContain(secret);
    }
    // Non-secret siblings survive the recursion.
    expect(serialized).toContain("nested-ok");
    expect(serialized).toContain("kept");
    expect(out.title).toBe("Quarterly report");
  });

  it("does not mutate the source document", () => {
    const source = documentWithEverySecret();
    sanitizeExportRecord(source);
    expect(JSON.stringify(source)).toContain("refresh-value");
    expect((source.connectors as Array<Record<string, unknown>>)[0]).toHaveProperty("refreshToken");
  });

  it("drops operator keys and never permits prototype pollution", () => {
    const source = JSON.parse(
      '{"$where":"sleep(1000)","nested":{"$ne":null},"__proto__":{"polluted":true},"ok":1}',
    ) as Record<string, unknown>;
    const out = sanitizeExportRecord(source);
    expect(out).not.toHaveProperty("$where");
    expect(out).not.toHaveProperty("__proto__");
    expect(collectKeys(out)).not.toContain("$ne");
    expect(out.ok).toBe(1);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("caps recursion depth instead of leaking an unvisited subtree", () => {
    let deep: Record<string, unknown> = { accessToken: "access-value", leaf: "bottom" };
    for (let i = 0; i < 40; i += 1) deep = { child: deep };
    const out = sanitizeExportRecord(deep);
    const serialized = JSON.stringify(out);
    expect(serialized).not.toContain("access-value");
    expect(serialized).toContain("null"); // truncated at the configured cap
  });

  it("preserves Date values instead of flattening them to {}", () => {
    const when = new Date("2026-01-02T03:04:05.000Z");
    const out = sanitizeExportRecord({ createdAt: when, nested: [{ at: when }] });
    expect(out.createdAt).toBeInstanceOf(Date);
    expect((out.nested as Array<{ at: Date }>)[0]?.at).toBeInstanceOf(Date);
  });

  it("preserves BSON scalar wrappers, including inside arrays", () => {
    const objectId = { _bsontype: "ObjectId", toJSON: () => "65f000000000000000000000" };
    const out = sanitizeExportRecord({ _id: objectId, refs: [{ _id: objectId }] });
    expect(out._id).toBe(objectId);
    expect((out.refs as Array<{ _id: unknown }>)[0]?._id).toBe(objectId);
  });
});

describe.each(EXPORT_PATHS)("%s export path", (_name, service) => {
  it("never emits a nested-array secret", () => {
    const out = service.sanitizeEntry({
      _id: "row-1",
      accounts: [
        { provider: "github", accessToken: "access-value", refreshToken: "refresh-value" },
        { provider: "gitlab", nested: [{ refreshToken: "refresh-value" }] },
      ],
    });

    const serialized = JSON.stringify(out);
    expect(serialized).not.toContain("access-value");
    expect(serialized).not.toContain("refresh-value");
    expect(collectKeys(out)).not.toContain("refreshToken");
    expect(collectKeys(out)).not.toContain("accessToken");
    expect(serialized).toContain("github");
  });

  it("strips top-level credentials", () => {
    const out = service.sanitizeEntry({
      password: "pw-secret",
      token: "token-value",
      apiKey: "api-key-value",
    });
    expect(out).toEqual({});
  });
});
