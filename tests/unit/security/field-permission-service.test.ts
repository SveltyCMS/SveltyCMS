/**
 * @file tests/unit/security/field-permission-service.test.ts
 * @description Unit tests for Stage 2I field-level read/write permissions,
 * write-pipeline enforcement, and effective access evaluation.
 *
 * Features:
 * - Legacy `string[]` read-allowlist backward compatibility
 * - Structured `{ read, write, locked }` rules for read and write enforcement
 * - `getWritableFieldsForRole` and `filterWritableFields` (including ENTRY-13 unchanged echo & ignoredKeys)
 * - `prepareWritePayload` integration rejecting unauthorized field writes with 403 `FIELD_WRITE_FORBIDDEN`
 * - `evaluateEffectiveAccess` combining `ACCESS_RULES` row filters + `FIELD_PERMISSIONS` read/write rules
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  evaluateEffectiveAccess,
  filterEntryFields,
  filterWritableFields,
  getAllowedFieldSet,
  getWritableFieldsForRole,
  invalidateFieldPermissionCache,
} from "@src/services/security/field-permission-service";
import { invalidateAccessRuleCache } from "@src/services/security/access-rule-service";
import { prepareWritePayload } from "@src/services/sdk/namespaces/collections/write-pipeline";
import type { Schema } from "@src/content/types";
import type { SchemaHotFlags } from "@src/services/sdk/namespaces/collections/schema-store";

const mockSettings: Record<string, unknown> = {};

vi.mock("@src/services/core/settings-service", () => ({
  getPrivateSettingSync: vi.fn((key: string) => mockSettings[key] ?? null),
}));

const baseSchema: Schema = {
  _id: "posts" as Schema["_id"],
  name: "posts",
  fields: [
    { db_fieldName: "title", name: "title", label: "Title" },
    { db_fieldName: "body", name: "body", label: "Body" },
    { db_fieldName: "internal_notes", name: "internal_notes", label: "Internal Notes" },
  ] as Schema["fields"],
};

const baseHot: SchemaHotFlags = {
  _hasSanitizableFields: false,
  _hasConstrainedFields: false,
  _hasHooks: false,
  _hasHookFields: false,
  _hasNumberFields: false,
  _hasFieldValidators: false,
  _hasGuardedFields: false,
  _hasRequiredFields: false,
  _hasConditionallyRequiredFields: false,
  _hasEncryptedFields: false,
  _dateTimeFieldNames: [],
  _activeWidgetFieldNames: [],
} as unknown as SchemaHotFlags;

describe("field-permission-service (Stage 2I)", () => {
  beforeEach(() => {
    delete mockSettings.FIELD_PERMISSIONS;
    delete mockSettings.ACCESS_RULES;
    invalidateFieldPermissionCache();
    invalidateAccessRuleCache();
  });

  describe("legacy string[] backward compatibility", () => {
    it("restricts readable fields while keeping writes unrestricted", () => {
      mockSettings.FIELD_PERMISSIONS = {
        posts: {
          editor: ["title", "body"],
        },
      };

      const readSet = getAllowedFieldSet("posts", "editor");
      expect(readSet).toBeInstanceOf(Set);
      expect(readSet?.has("title")).toBe(true);
      expect(readSet?.has("_id")).toBe(true);
      expect(readSet?.has("internal_notes")).toBe(false);

      expect(getWritableFieldsForRole("posts", "editor", false)).toBeNull();

      const payload = { title: "New", internal_notes: "Allowed by legacy read-only list" };
      const writeResult = filterWritableFields("posts", "editor", false, payload);
      expect(writeResult.restricted).toBe(false);
      expect(writeResult.deniedFields).toEqual([]);
      expect(writeResult.allowed).toBe(payload);
    });

    it("strips non-allowlisted read fields via filterEntryFields", () => {
      mockSettings.FIELD_PERMISSIONS = {
        posts: {
          editor: ["title"],
        },
      };
      expect(
        filterEntryFields({ _id: "1", title: "Hello", secret: "nope" }, "posts", "editor"),
      ).toEqual({ _id: "1", title: "Hello" });
    });
  });

  describe("structured { read, write, locked } rules", () => {
    it("enforces both read and write allowlists independently", () => {
      mockSettings.FIELD_PERMISSIONS = {
        posts: {
          writer: {
            read: ["title", "body"],
            write: ["title"],
          },
        },
      };

      const readSet = getAllowedFieldSet("posts", "writer");
      expect(Array.from(readSet ?? [])).toEqual(expect.arrayContaining(["_id", "title", "body"]));
      expect(readSet?.has("internal_notes")).toBe(false);

      const writeSet = getWritableFieldsForRole("posts", "writer", false);
      expect(writeSet).toBeInstanceOf(Set);
      expect(writeSet?.has("title")).toBe(true);
      expect(writeSet?.has("body")).toBe(false);

      const filtered = filterWritableFields("posts", "writer", false, {
        title: "Updated",
        body: "Cannot edit",
        internal_notes: "Hidden",
      });
      expect(filtered.restricted).toBe(true);
      expect(filtered.allowed).toEqual({ title: "Updated" });
      expect(filtered.deniedFields).toEqual(["body", "internal_notes"]);
    });

    it("denies all writes when locked: true", () => {
      mockSettings.FIELD_PERMISSIONS = {
        posts: {
          auditor: {
            read: ["title", "body"],
            locked: true,
          },
        },
      };

      const writeSet = getWritableFieldsForRole("posts", "auditor", false);
      expect(writeSet).toBeInstanceOf(Set);
      expect(writeSet?.size).toBe(0);

      const filtered = filterWritableFields("posts", "auditor", false, { title: "Blocked" });
      expect(filtered.restricted).toBe(true);
      expect(filtered.allowed).toEqual({});
      expect(filtered.deniedFields).toEqual(["title"]);
    });

    it("bypasses write restrictions for admins", () => {
      mockSettings.FIELD_PERMISSIONS = {
        posts: {
          editor: {
            read: ["title"],
            write: ["title"],
            locked: true,
          },
        },
      };

      expect(getWritableFieldsForRole("posts", "editor", true)).toBeNull();
      const payload = { title: "A", internal_notes: "B" };
      const res = filterWritableFields("posts", "editor", true, payload);
      expect(res.restricted).toBe(false);
      expect(res.deniedFields).toEqual([]);
      expect(res.allowed).toBe(payload);
    });

    it("allows unchanged echoed fields on update and ignored system keys", () => {
      mockSettings.FIELD_PERMISSIONS = {
        posts: {
          writer: {
            read: ["title", "body"],
            write: ["title"],
          },
        },
      };

      const res = filterWritableFields(
        "posts",
        "writer",
        false,
        { title: "New Title", body: "Same Body", updatedAt: "2026-01-01T00:00:00.000Z" },
        {
          existingEntry: { title: "Old Title", body: "Same Body" },
          ignoredKeys: new Set(["updatedAt"]),
        },
      );
      expect(res.deniedFields).toEqual([]);
      expect(res.allowed).toEqual({
        title: "New Title",
        body: "Same Body",
        updatedAt: "2026-01-01T00:00:00.000Z",
      });
    });
  });

  describe("write-pipeline enforcement", () => {
    it("rejects disallowed field mutations with 403 FIELD_WRITE_FORBIDDEN", () => {
      mockSettings.FIELD_PERMISSIONS = {
        posts: {
          writer: {
            read: ["title", "body"],
            write: ["title"],
          },
        },
      };

      expect(() =>
        prepareWritePayload({ title: "Hello", body: "Disallowed write" }, baseSchema, baseHot, {
          user: { _id: "u1", role: "writer" },
          operation: "create",
          tenantId: "t1" as never,
          skipValidation: true,
        }),
      ).toThrow(/not permitted to modify field\(s\): body/);
    });

    it("permits allowed fields on create and unchanged echoed fields on update", () => {
      mockSettings.FIELD_PERMISSIONS = {
        posts: {
          writer: {
            read: ["title", "body"],
            write: ["title"],
          },
        },
      };

      const created = prepareWritePayload({ title: "Allowed" }, baseSchema, baseHot, {
        user: { _id: "u1", role: "writer" },
        operation: "create",
        tenantId: "t1" as never,
        skipValidation: true,
      });
      expect(created.title).toBe("Allowed");

      const updated = prepareWritePayload(
        { title: "Edited", body: "Original Body" },
        baseSchema,
        baseHot,
        {
          user: { _id: "u1", role: "writer" },
          operation: "update",
          tenantId: "t1" as never,
          existingEntry: { title: "Allowed", body: "Original Body" },
          skipValidation: true,
        },
      );
      expect(updated.title).toBe("Edited");
    });

    it("allows admin and system writes regardless of FIELD_PERMISSIONS", () => {
      mockSettings.FIELD_PERMISSIONS = {
        posts: {
          admin: { locked: true },
          writer: { locked: true },
        },
      };

      const adminRes = prepareWritePayload({ title: "Admin", body: "OK" }, baseSchema, baseHot, {
        user: { _id: "a1", role: "admin", isAdmin: true },
        operation: "create",
        tenantId: "t1" as never,
        skipValidation: true,
      });
      expect(adminRes.body).toBe("OK");

      const sysRes = prepareWritePayload({ title: "System", body: "OK" }, baseSchema, baseHot, {
        user: { _id: "u1", role: "writer" },
        system: true,
        operation: "create",
        tenantId: "t1" as never,
        skipValidation: true,
      });
      expect(sysRes.body).toBe("OK");
    });
  });

  describe("evaluateEffectiveAccess", () => {
    it("combines ACCESS_RULES row filters and FIELD_PERMISSIONS read/write classification", () => {
      mockSettings.ACCESS_RULES = {
        posts: {
          writer: {
            read: { createdBy: "$user._id", status: ["draft", "review"] },
            create: { tenantId: "$tenant.id" },
          },
        },
      };
      mockSettings.FIELD_PERMISSIONS = {
        posts: {
          writer: {
            read: ["title", "body"],
            write: ["title"],
          },
        },
      };

      const result = evaluateEffectiveAccess({
        collectionKey: "posts",
        role: "writer",
        isAdmin: false,
        userId: "user_42",
        tenantId: "tenant_acme",
        schemaFields: ["title", "body", "internal_notes"],
      });

      expect(result.isAdmin).toBe(false);
      expect(result.rowFilters.read).toEqual({
        createdBy: "user_42",
        status: { $in: ["draft", "review"] },
      });
      expect(result.rowFilters.create).toEqual({ tenantId: "tenant_acme" });
      expect(result.rowFilters.update).toEqual({
        createdBy: "user_42",
        status: { $in: ["draft", "review"] },
      });
      expect(result.fields.locked).toBe(false);
      expect(result.fields.readable).toEqual(expect.arrayContaining(["_id", "title", "body"]));
      expect(result.fields.writable).toEqual(["title"]);
      expect(result.fields.byField).toEqual({
        title: "editable",
        body: "read-only",
        internal_notes: "hidden",
      });
    });

    it("returns unrestricted policy for admin actors", () => {
      mockSettings.ACCESS_RULES = {
        posts: {
          editor: { read: { createdBy: "$user._id" } },
        },
      };
      mockSettings.FIELD_PERMISSIONS = {
        posts: {
          editor: { read: ["title"], locked: true },
        },
      };

      const result = evaluateEffectiveAccess({
        collectionKey: "posts",
        role: "editor",
        isAdmin: true,
        userId: "admin_1",
        schemaFields: ["title", "internal_notes"],
      });

      expect(result.isAdmin).toBe(true);
      expect(result.rowFilters).toEqual({
        read: null,
        create: null,
        update: null,
        delete: null,
      });
      expect(result.fields).toEqual({
        readable: null,
        writable: null,
        locked: false,
        byField: {
          title: "editable",
          internal_notes: "editable",
        },
      });
    });
  });
});
