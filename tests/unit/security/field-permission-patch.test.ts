/**
 * @file tests/unit/security/field-permission-patch.test.ts
 * @description Tests for ENTRY-13: fields without write permission are only rejected on PATCH if their value actually changed.
 */

import { describe, it, expect } from "vitest";
import { assertWriteAllowed } from "@src/services/security/field-permission-service";
import type { FieldInstance } from "@src/content/types";

const fields = [
  {
    db_fieldName: "title",
    label: "Title",
    widget: { Name: "Input", key: "Input" },
  },
  {
    db_fieldName: "secretNotes",
    label: "Secret Notes",
    widget: { Name: "Input", key: "Input" },
    permissions: {
      editor: { read: true, write: false },
    },
    writeRoles: ["admin"],
  },
] as unknown as FieldInstance[];

const editorUser = { _id: "user-1", role: "editor" };

describe("ENTRY-13: assertWriteAllowed on PATCH with unchanged read-only fields", () => {
  it("allows PATCH when a read-only field is present in body with the same value as existingEntry", async () => {
    await expect(
      assertWriteAllowed(
        fields,
        { title: "Updated Title", secretNotes: "unchanged" },
        editorUser,
        {
          collectionName: "posts",
          entryId: "entry-1",
          existingEntry: { title: "Old Title", secretNotes: "unchanged" },
        },
      ),
    ).resolves.toBeUndefined();
  });

  it("rejects PATCH when a read-only field's value actually changed", async () => {
    await expect(
      assertWriteAllowed(
        fields,
        { title: "Updated Title", secretNotes: "tampered" },
        editorUser,
        {
          collectionName: "posts",
          entryId: "entry-1",
          existingEntry: { title: "Old Title", secretNotes: "unchanged" },
        },
      ),
    ).rejects.toThrow();
  });
});
