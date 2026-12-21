/**
 * @file src/utils/api-playground/graphql-query.ts
 * @description Pure builders for the GraphQL request shown by the admin API
 * playground's visual query builder (`/config/api`).
 *
 * Kept in sync with the schema registered by `resolvers/collections.ts`:
 * - Root field: PascalCase collection type name (`createCleanTypeName`), e.g.
 *   `post` collection → `Post`, not `post`.
 * - Arguments: `where` (JSON), `orderBy` ("field:asc|desc"), `limit`, `skip`,
 *   `page`, `pagination`, `take`. There are no `filter`/`sort` args.
 * - `where` accepts plain operator names (`eq`, `ne`, `contains`, `gt`, `lt`,
 *   `in`) which the SDK normalizes to `$`-prefixed operators; `in` takes an
 *   array.
 */

import type { PlaygroundFilterRow } from "./rest-query-url";

const GRAPHQL_NAME = /^[_A-Za-z][_0-9A-Za-z]*$/;

const isGraphqlName = (value: string): boolean => GRAPHQL_NAME.test(value);

/**
 * Creates a clean GraphQL type name from collection info.
 * Uses collection name (PascalCase) plus an optional short id suffix for
 * uniqueness. Shared with `src/routes/api/graphql/resolvers/collections.ts` so
 * the playground's generated root field always matches the registered schema.
 */
export function createCleanTypeName(collection: { _id?: string; name?: string | unknown }): string {
  const rawName =
    typeof collection.name === "string" ? collection.name : String(collection._id || "Collection");

  // 1. Convert to PascalCase (handle underscores and hyphens)
  const baseName = rawName.split("/").pop() || rawName;
  const cleanName = baseName
    .split(/[^a-zA-Z0-9]/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join("");

  // GraphQL identifiers cannot start with a digit
  if (/^[0-9]/.test(cleanName)) {
    return "_" + cleanName;
  }

  const id = collection._id ?? "";
  const normalizedId = id.replace(/[^a-zA-Z0-9]/g, "").toLowerCase();
  const normalizedClean = cleanName.toLowerCase();

  // 2. If the cleanName is essentially the same as the ID, return it directly
  if (normalizedClean === normalizedId || normalizedId.startsWith(normalizedClean)) {
    return cleanName;
  }

  // 3. Fallback: Append suffix for uniqueness
  const idSuffix = id.length <= 6 ? id : id.substring(0, 6);
  return `${cleanName}_${idSuffix}`;
}

export interface CollectionGraphqlQueryInput {
  collectionId: string;
  collectionName?: string;
  filters?: readonly PlaygroundFilterRow[];
  sortField?: string;
  sortOrder?: "asc" | "desc";
  limit?: number;
  skip?: number;
}

function toGraphqlLiteral(value: string, operator: PlaygroundFilterRow["operator"]): string {
  if (operator === "in") {
    const items = value
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    return `[${items.map((item) => JSON.stringify(item)).join(", ")}]`;
  }
  return JSON.stringify(value);
}

/**
 * Builds the "Equivalent GraphQL" query for the current builder state. The
 * returned text parses and validates against the registered collection schema.
 */
export function buildCollectionGraphqlQuery(input: CollectionGraphqlQueryInput): string {
  const rootField = createCleanTypeName({ _id: input.collectionId, name: input.collectionName });
  const opName = `Get${rootField.replace(/[^A-Za-z0-9_]/g, "")}Entries`;

  const whereFields: string[] = [];
  const seenFilters = new Set<string>();
  for (const row of input.filters ?? []) {
    const field = row.field.trim();
    const value = row.value.trim();
    if (!field || !value || !isGraphqlName(field)) continue;
    const dedupeKey = `${field}:${row.operator}`;
    if (seenFilters.has(dedupeKey)) continue;
    seenFilters.add(dedupeKey);
    whereFields.push(`${field}: { ${row.operator}: ${toGraphqlLiteral(value, row.operator)} }`);
  }

  const args: string[] = [];
  if (whereFields.length > 0) {
    args.push(`where: { ${whereFields.join(", ")} }`);
  }
  const sortField = input.sortField?.trim();
  if (sortField && isGraphqlName(sortField)) {
    const direction = input.sortOrder === "asc" ? "asc" : "desc";
    args.push(`orderBy: ${JSON.stringify(`${sortField}:${direction}`)}`);
  }
  const limit = Number.isFinite(input.limit) ? Math.max(1, Math.trunc(input.limit as number)) : 20;
  const skip = Number.isFinite(input.skip) ? Math.max(0, Math.trunc(input.skip as number)) : 0;
  args.push(`limit: ${limit}`, `skip: ${skip}`);

  const argBlock = args.map((arg) => `    ${arg}`).join("\n");

  return `query ${opName} {
  ${rootField}(
${argBlock}
  ) {
    _id
    status
    createdAt
    updatedAt
  }
}`;
}
