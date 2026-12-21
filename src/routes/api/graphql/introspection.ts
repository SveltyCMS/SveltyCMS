/**
 * @file src/routes/api/graphql/introspection.ts
 * @description Introspection-query detection shared by the parse-time guards.
 */

import { Kind, type DocumentNode } from "graphql";

const INTROSPECTION_ROOT_FIELDS = new Set(["__schema", "__type"]);

/**
 * True when every root selection of every operation is `__schema` or `__type`
 * (GraphiQL's schema-fetch query). Fragments/spreads at the root, mutations,
 * and mixed introspection + data queries return false so they stay fully
 * depth/cost checked.
 */
export function isPureIntrospectionDocument(document?: DocumentNode | null): boolean {
  if (!document) return false;
  let sawIntrospection = false;
  for (const definition of document.definitions) {
    if (definition.kind !== Kind.OPERATION_DEFINITION) continue;
    if (definition.operation !== "query") return false;
    for (const selection of definition.selectionSet.selections) {
      if (selection.kind !== Kind.FIELD) return false;
      if (!INTROSPECTION_ROOT_FIELDS.has(selection.name.value)) return false;
      sawIntrospection = true;
    }
  }
  return sawIntrospection;
}
