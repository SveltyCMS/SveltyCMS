/**
 * @file src/content/increment-field.ts
 * @description Validation for the atomic-increment field surface.
 *
 * The increment route bypasses the normal write pipeline, so it must not accept
 * physical/system columns (`data`, `tenantId`, `status`, `isDeleted`, timestamps)
 * or non-numeric schema fields. Only a declared, writable numeric field is valid.
 */

import { raise } from "@utils/error-handling";

export interface IncrementableFieldSchema {
  fields?: readonly unknown[];
}

interface IncrementableFieldDefinition {
  db_fieldName?: string;
  type?: string;
  encrypt?: boolean;
}

/** Columns whose mutation is never an "increment". */
const INCREMENT_FORBIDDEN_FIELDS = new Set([
  "_id",
  "id",
  "tenantId",
  "status",
  "isDeleted",
  "deletedAt",
  "deletedBy",
  "createdAt",
  "updatedAt",
  "collection",
  "data",
  "_collection",
]);

/**
 * Throws `400 INVALID_INCREMENT_FIELD` unless `field` is a schema-declared,
 * unencrypted numeric field and is not a reserved physical/system column.
 */
export function assertIncrementableField(schema: IncrementableFieldSchema, field: string): void {
  if (!field || INCREMENT_FORBIDDEN_FIELDS.has(field)) {
    raise(400, `Field "${field}" is not incrementable`, "INVALID_INCREMENT_FIELD");
  }

  const definition = schema.fields?.find((candidate): candidate is IncrementableFieldDefinition => {
    return (
      typeof candidate === "object" &&
      candidate !== null &&
      (candidate as IncrementableFieldDefinition).db_fieldName === field
    );
  });
  if (!definition) {
    raise(400, `Unknown field "${field}"`, "INVALID_INCREMENT_FIELD");
  }
  if (definition.encrypt === true) {
    raise(400, `Field "${field}" is encrypted`, "INVALID_INCREMENT_FIELD");
  }
  if (definition.type !== "number" && definition.type !== "integer") {
    raise(400, `Field "${field}" is not numeric`, "INVALID_INCREMENT_FIELD");
  }
}
