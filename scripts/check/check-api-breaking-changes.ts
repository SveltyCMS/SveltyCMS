#!/usr/bin/env bun
/**
 * @file scripts/check/check-api-breaking-changes.ts
 * @description Automated API & GraphQL breaking-change gate for SveltyCMS.
 *
 * Scans REST `+server.ts` routes under `src/routes/api/`, `ENDPOINT_PERMISSIONS`
 * keys, and GraphQL root queries/mutations/subscriptions/types under
 * `src/routes/api/graphql/`, then compares them against a tracked baseline.
 *
 * Features:
 * - Extracts REST route paths and exported HTTP methods (GET, POST, PUT, PATCH, DELETE)
 * - Extracts `ENDPOINT_PERMISSIONS` namespace keys
 * - Extracts GraphQL root Query/Mutation/Subscription fields and named types
 * - Fails (exit 1) on breaking removals; passes with info on non-breaking additions
 * - Supports `--update` flag to refresh `scripts/check/baselines/api-contract-baseline.json`
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];

export interface GraphQLContract {
  queries: string[];
  mutations: string[];
  subscriptions: string[];
  types: string[];
}

export interface ApiContract {
  version: 1;
  generatedAt: string;
  restRoutes: Record<string, HttpMethod[]>;
  endpointPermissions: string[];
  graphql: GraphQLContract;
}

export type ChangeCategory =
  | "rest-route"
  | "rest-method"
  | "endpoint-permission"
  | "graphql-query"
  | "graphql-mutation"
  | "graphql-subscription"
  | "graphql-type";

export interface ContractChange {
  category: ChangeCategory;
  target: string;
  detail: string;
}

export interface ComparisonResult {
  breaking: ContractChange[];
  nonBreaking: ContractChange[];
}

export const DEFAULT_BASELINE_PATH = "scripts/check/baselines/api-contract-baseline.json";
export const DEFAULT_API_DIR = "src/routes/api";
export const DEFAULT_PERMISSIONS_PATH = "src/routes/api/[...path]/endpoint-permissions.ts";
export const DEFAULT_GRAPHQL_DIR = "src/routes/api/graphql";

const HTTP_METHOD_SET = new Set<string>(HTTP_METHODS);

/** Recursively collects all files matching a predicate. */
function collectFiles(dir: string, predicate: (name: string) => boolean): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFiles(fullPath, predicate));
    } else if (entry.isFile() && predicate(entry.name)) {
      results.push(fullPath);
    }
  }
  return results;
}

/** Extracts exported HTTP methods from a SvelteKit `+server.ts` source string. */
export function extractHttpMethodsFromSource(source: string): HttpMethod[] {
  const found = new Set<HttpMethod>();

  const declRegex =
    /\bexport\s+(?:(?:const|let|var)\s+|(?:async\s+)?function\s+)(GET|POST|PUT|PATCH|DELETE)\b/g;
  for (const match of source.matchAll(declRegex)) {
    const method = match[1];
    if (method && HTTP_METHOD_SET.has(method)) {
      found.add(method as HttpMethod);
    }
  }

  const reExportRegex = /\bexport\s*\{([^}]+)\}/g;
  for (const match of source.matchAll(reExportRegex)) {
    const body = match[1] ?? "";
    for (const part of body.split(",")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const asMatch = /\bas\s+(\w+)$/.exec(trimmed);
      const exportedName = asMatch ? asMatch[1] : trimmed;
      if (exportedName && HTTP_METHOD_SET.has(exportedName)) {
        found.add(exportedName as HttpMethod);
      }
    }
  }

  return Array.from(found).sort() as HttpMethod[];
}

/** Scans all `+server.ts` files under `apiDir` and maps route paths to sorted HTTP methods. */
export function extractRestRoutes(apiDir: string): Record<string, HttpMethod[]> {
  const files = collectFiles(apiDir, (name) => name === "+server.ts");
  const routes: Record<string, HttpMethod[]> = {};

  for (const filePath of files) {
    const relDir = relative(apiDir, dirname(filePath)).replace(/\\/g, "/");
    const routePath = relDir ? `/api/${relDir}` : "/api";
    const source = readFileSync(filePath, "utf8");
    routes[routePath] = extractHttpMethodsFromSource(source);
  }

  const sorted: Record<string, HttpMethod[]> = {};
  for (const key of Object.keys(routes).sort()) {
    sorted[key] = routes[key] ?? [];
  }
  return sorted;
}

/** Extracts permissioned keys from an `API_ROUTE_TABLE` literal in `route-table.ts`. */
function extractRouteTablePermissionsFromSource(source: string): string[] {
  const declMatch = /\bconst\s+API_ROUTE_TABLE\b/.exec(source);
  if (!declMatch) return [];

  const eqIndex = source.indexOf("=", declMatch.index + declMatch[0].length);
  if (eqIndex === -1) return [];

  const openBrace = source.indexOf("{", eqIndex);
  if (openBrace === -1) return [];

  const keys = new Set<string>();
  let depth = 0;
  let i = openBrace;
  let currentKey: string | null = null;
  let entryStart = -1;

  while (i < source.length) {
    const ch = source[i];
    if (ch === "{") {
      depth += 1;
      if (depth === 2) {
        // Look backwards on the current line for the entry key
        const lineStart = source.lastIndexOf("\n", i) + 1;
        const prefix = source.slice(lineStart, i).trim();
        const keyMatch = /^(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+))\s*:$/.exec(prefix);
        currentKey = keyMatch?.[1] ?? keyMatch?.[2] ?? keyMatch?.[3] ?? null;
        entryStart = i;
      }
    } else if (ch === "}") {
      if (depth === 2 && currentKey && entryStart !== -1) {
        const entryBody = source.slice(entryStart, i + 1);
        if (/\bpermission\s*:/.test(entryBody)) {
          keys.add(currentKey);
          const aliasesMatch = /\baliases\s*:\s*\[([^\]]*)\]/.exec(entryBody);
          if (aliasesMatch?.[1]) {
            for (const m of aliasesMatch[1].matchAll(/["']([^"']+)["']/g)) {
              if (m[1]) keys.add(m[1]);
            }
          }
        }
        currentKey = null;
        entryStart = -1;
      }
      depth -= 1;
      if (depth === 0) break;
    }
    i += 1;
  }

  return Array.from(keys).sort();
}

/** Extracts top-level keys from `ENDPOINT_PERMISSIONS` in `endpoint-permissions.ts` (or `API_ROUTE_TABLE` in `route-table.ts`). */
export function extractEndpointPermissionsFromSource(source: string): string[] {
  const marker = source.indexOf("ENDPOINT_PERMISSIONS");
  if (marker !== -1) {
    const eqIndex = source.indexOf("=", marker);
    if (eqIndex !== -1) {
      const openBrace = source.indexOf("{", eqIndex);
      if (openBrace !== -1) {
        const keys = new Set<string>();
        let depth = 0;
        let i = openBrace;
        let lineStart = openBrace + 1;

        while (i < source.length) {
          const ch = source[i];
          if (ch === "{") {
            depth += 1;
          } else if (ch === "}") {
            depth -= 1;
            if (depth === 0) break;
          } else if (ch === "\n" && depth === 1) {
            const line = source.slice(lineStart, i).trim();
            lineStart = i + 1;
            if (!line || line.startsWith("//") || line.startsWith("/*") || line.startsWith("*")) {
              i += 1;
              continue;
            }
            const keyMatch = /^(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*:/.exec(line);
            const key = keyMatch?.[1] ?? keyMatch?.[2] ?? keyMatch?.[3];
            if (key) keys.add(key);
          }
          i += 1;
        }

        if (keys.size > 0) return Array.from(keys).sort();
      }
    }
  }

  return extractRouteTablePermissionsFromSource(source);
}

/** Extracts field names from a GraphQL type block body (Query, Mutation, or Subscription). */
function extractFieldsFromBlock(block: string): string[] {
  const fields: string[] = [];
  for (const rawLine of block.split("\n")) {
    const line = rawLine.trim();
    if (
      !line ||
      line.startsWith("#") ||
      line.startsWith("//") ||
      line.startsWith("${") ||
      line.startsWith('"""')
    ) {
      continue;
    }
    const fieldMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s*(?:\([^)]*\))?\s*:/.exec(line);
    const fieldName = fieldMatch?.[1];
    if (fieldName && fieldName !== "_empty") {
      fields.push(fieldName);
    }
  }
  return fields;
}

/** Extracts GraphQL root Query/Mutation/Subscription fields and type names from TS source. */
export function extractGraphQLFromSource(source: string): GraphQLContract {
  const queries = new Set<string>();
  const mutations = new Set<string>();
  const subscriptions = new Set<string>();
  const types = new Set<string>();

  const rootBlockRegex = /(?:extend\s+)?type\s+(Query|Mutation|Subscription)\s*\{([^}]*)\}/g;
  for (const match of source.matchAll(rootBlockRegex)) {
    const rootKind = match[1];
    const body = match[2] ?? "";
    const fields = extractFieldsFromBlock(body);
    for (const field of fields) {
      if (rootKind === "Query") queries.add(field);
      else if (rootKind === "Mutation") mutations.add(field);
      else if (rootKind === "Subscription") subscriptions.add(field);
    }
  }

  const queryFieldsVarRegex = /export\s+const\s+\w+QueryFields\s*=\s*`([^`]*)`/g;
  for (const match of source.matchAll(queryFieldsVarRegex)) {
    for (const field of extractFieldsFromBlock(match[1] ?? "")) {
      queries.add(field);
    }
  }

  const mutationFieldsVarRegex = /export\s+const\s+\w+MutationFields\s*=\s*`([^`]*)`/g;
  for (const match of source.matchAll(mutationFieldsVarRegex)) {
    for (const field of extractFieldsFromBlock(match[1] ?? "")) {
      mutations.add(field);
    }
  }

  const typeDeclRegex =
    /(?:^|\n)\s*(?:type|input|enum|interface|union|scalar)\s+([A-Z][A-Za-z0-9_]*)\b/g;
  for (const match of source.matchAll(typeDeclRegex)) {
    const typeName = match[1];
    if (
      typeName &&
      typeName !== "Query" &&
      typeName !== "Mutation" &&
      typeName !== "Subscription"
    ) {
      types.add(typeName);
    }
  }

  return {
    queries: Array.from(queries).sort(),
    mutations: Array.from(mutations).sort(),
    subscriptions: Array.from(subscriptions).sort(),
    types: Array.from(types).sort(),
  };
}

/** Scans all TypeScript files under `graphqlDir` to build the aggregated GraphQL contract. */
export function extractGraphQLContract(graphqlDir: string): GraphQLContract {
  const files = collectFiles(graphqlDir, (name) => name.endsWith(".ts"));
  const queries = new Set<string>();
  const mutations = new Set<string>();
  const subscriptions = new Set<string>();
  const types = new Set<string>();

  for (const filePath of files) {
    const source = readFileSync(filePath, "utf8");
    const partial = extractGraphQLFromSource(source);
    for (const q of partial.queries) queries.add(q);
    for (const m of partial.mutations) mutations.add(m);
    for (const s of partial.subscriptions) subscriptions.add(s);
    for (const t of partial.types) types.add(t);
  }

  return {
    queries: Array.from(queries).sort(),
    mutations: Array.from(mutations).sort(),
    subscriptions: Array.from(subscriptions).sort(),
    types: Array.from(types).sort(),
  };
}

/** Extracts the complete API & GraphQL contract from the workspace. */
export function extractApiContract(options?: {
  rootDir?: string;
  apiDir?: string;
  permissionsPath?: string;
  graphqlDir?: string;
}): ApiContract {
  const rootDir = options?.rootDir ?? process.cwd();
  const apiDir = resolve(rootDir, options?.apiDir ?? DEFAULT_API_DIR);
  const permissionsPath = resolve(rootDir, options?.permissionsPath ?? DEFAULT_PERMISSIONS_PATH);
  const graphqlDir = resolve(rootDir, options?.graphqlDir ?? DEFAULT_GRAPHQL_DIR);

  const restRoutes = extractRestRoutes(apiDir);
  let endpointPermissions = existsSync(permissionsPath)
    ? extractEndpointPermissionsFromSource(readFileSync(permissionsPath, "utf8"))
    : [];
  if (endpointPermissions.length === 0) {
    const routeTablePath = join(dirname(permissionsPath), "route-table.ts");
    if (existsSync(routeTablePath)) {
      endpointPermissions = extractEndpointPermissionsFromSource(
        readFileSync(routeTablePath, "utf8"),
      );
    }
  }
  const graphql = extractGraphQLContract(graphqlDir);

  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    restRoutes,
    endpointPermissions,
    graphql,
  };
}

/** Compares two string lists, recording removals as breaking and additions as non-breaking. */
function diffStringLists(
  category: ChangeCategory,
  baselineItems: string[],
  currentItems: string[],
  result: ComparisonResult,
): void {
  const baselineSet = new Set(baselineItems);
  const currentSet = new Set(currentItems);

  for (const item of baselineItems) {
    if (!currentSet.has(item)) {
      result.breaking.push({
        category,
        target: item,
        detail: `Removed ${category}: ${item}`,
      });
    }
  }

  for (const item of currentItems) {
    if (!baselineSet.has(item)) {
      result.nonBreaking.push({
        category,
        target: item,
        detail: `Added ${category}: ${item}`,
      });
    }
  }
}

/** Compares a current API contract against a baseline contract. */
export function compareApiContracts(baseline: ApiContract, current: ApiContract): ComparisonResult {
  const result: ComparisonResult = { breaking: [], nonBreaking: [] };

  // 1. REST routes and HTTP methods
  for (const [route, baseMethods] of Object.entries(baseline.restRoutes)) {
    const currMethods = current.restRoutes[route];
    if (!currMethods) {
      result.breaking.push({
        category: "rest-route",
        target: route,
        detail: `Removed REST route: ${route}`,
      });
      continue;
    }

    const currSet = new Set(currMethods);
    for (const method of baseMethods) {
      if (!currSet.has(method)) {
        result.breaking.push({
          category: "rest-method",
          target: `${method} ${route}`,
          detail: `Removed HTTP method ${method} from ${route}`,
        });
      }
    }

    const baseSet = new Set(baseMethods);
    for (const method of currMethods) {
      if (!baseSet.has(method)) {
        result.nonBreaking.push({
          category: "rest-method",
          target: `${method} ${route}`,
          detail: `Added HTTP method ${method} to ${route}`,
        });
      }
    }
  }

  for (const [route, currMethods] of Object.entries(current.restRoutes)) {
    if (!(route in baseline.restRoutes)) {
      result.nonBreaking.push({
        category: "rest-route",
        target: route,
        detail: `Added REST route: ${route} [${currMethods.join(", ")}]`,
      });
    }
  }

  // 2. ENDPOINT_PERMISSIONS keys
  diffStringLists(
    "endpoint-permission",
    baseline.endpointPermissions,
    current.endpointPermissions,
    result,
  );

  // 3. GraphQL schema surface
  diffStringLists("graphql-query", baseline.graphql.queries, current.graphql.queries, result);
  diffStringLists(
    "graphql-mutation",
    baseline.graphql.mutations,
    current.graphql.mutations,
    result,
  );
  diffStringLists(
    "graphql-subscription",
    baseline.graphql.subscriptions,
    current.graphql.subscriptions,
    result,
  );
  diffStringLists("graphql-type", baseline.graphql.types, current.graphql.types, result);

  return result;
}

function main(): void {
  const args = process.argv.slice(2);
  const update = args.includes("--update");
  const baselineArg = args.find((a) => a.startsWith("--baseline="));
  const baselinePath = resolve(
    process.cwd(),
    baselineArg ? baselineArg.slice("--baseline=".length) : DEFAULT_BASELINE_PATH,
  );

  const current = extractApiContract();

  if (update) {
    mkdirSync(dirname(baselinePath), { recursive: true });
    writeFileSync(baselinePath, `${JSON.stringify(current, null, 2)}\n`, "utf8");
    console.log(
      `Updated API contract baseline at ${relative(process.cwd(), baselinePath)} ` +
        `(${Object.keys(current.restRoutes).length} REST routes, ` +
        `${current.endpointPermissions.length} permission namespaces, ` +
        `${current.graphql.queries.length} GraphQL queries, ` +
        `${current.graphql.mutations.length} mutations, ` +
        `${current.graphql.types.length} types).`,
    );
    process.exit(0);
  }

  if (!existsSync(baselinePath)) {
    console.error(
      `API contract baseline not found at ${relative(process.cwd(), baselinePath)}.\n` +
        `Run: bun run scripts/check/check-api-breaking-changes.ts --update`,
    );
    process.exit(1);
  }

  const baseline = JSON.parse(readFileSync(baselinePath, "utf8")) as ApiContract;
  const { breaking, nonBreaking } = compareApiContracts(baseline, current);

  if (nonBreaking.length > 0) {
    console.log(`Non-breaking API additions (${nonBreaking.length}):`);
    for (const change of nonBreaking) {
      console.log(`  + ${change.detail}`);
    }
  }

  if (breaking.length > 0) {
    console.error(`\nBreaking API changes detected (${breaking.length}):`);
    for (const change of breaking) {
      console.error(`  - ${change.detail}`);
    }
    console.error(
      `\nIf these breaking changes are intentional for a major release, refresh the baseline with:\n` +
        `  bun run scripts/check/check-api-breaking-changes.ts --update`,
    );
    process.exit(1);
  }

  console.log(
    `API & GraphQL breaking-change check passed ` +
      `(${Object.keys(current.restRoutes).length} REST routes, ` +
      `${current.endpointPermissions.length} permission namespaces, ` +
      `${current.graphql.queries.length} GraphQL queries, ` +
      `${current.graphql.mutations.length} mutations, ` +
      `${current.graphql.types.length} types).`,
  );
  process.exit(0);
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  main();
}
