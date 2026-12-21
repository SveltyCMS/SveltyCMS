/**
 * @file src/routes/api/graphql/cost-analyzer.ts
 * @description GraphQL query cost analysis middleware.
 *
 * Walks the parsed GraphQL AST and assigns costs:
 * - Scalar fields = 1
 * - Connection/list fields = 10 × number of child selections
 *
 * Fragment spreads are expanded where they are used: a fragment spread N times
 * costs N times, and its fields count as children of the field that spreads it.
 * Expansion stops the moment the budget is exceeded, so a fragment bomb
 * (`F1 → 2×F2 → 2×F3 …`) cannot turn the analyzer itself into the DoS.
 *
 * Rejects queries exceeding a configurable budget (default: 1000).
 *
 * Features:
 * - AST-based cost calculation with fragment expansion + early budget exit
 * - Configurable max budget
 * - Descriptive over-budget error messages
 * - Shared parse cache + single-field matcher for the Yoga bypass
 */

import {
  Kind,
  parse,
  type DocumentNode,
  type FieldNode,
  type FragmentDefinitionNode,
  type SelectionSetNode,
} from "graphql";
import { clampPageSize } from "@utils/api-params";
import { isPureIntrospectionDocument } from "./introspection";

/** Default maximum query cost before rejection. */
export const DEFAULT_MAX_COST = 1000;

/** Dual-map sliding cache: O(1) eviction via window swap instead of O(N) iterator deletion. */
const MAX_CACHE_SIZE = 500;
let currentCache = new Map<string, CostAnalysisResult>();
let oldCache = new Map<string, CostAnalysisResult>();
const MAX_AST_CACHE = 1000;
const astCache = new Map<string, DocumentNode>();

/** Shared parse cache (comments stripped). Same DocumentNode → graphql-jit compile hits. */
export function getOrParseDocument(rawQuery: string): DocumentNode {
  const key = normalizeQueryString(rawQuery);
  let cached = astCache.get(key);
  if (cached) return cached;
  cached = parse(rawQuery);
  if (astCache.size >= MAX_AST_CACHE) {
    const oldestKey = astCache.keys().next().value;
    if (oldestKey !== undefined) astCache.delete(oldestKey);
  }
  astCache.set(key, cached);
  return cached;
}

export interface MatchedCollectionQuery {
  field: string;
  selections: string[];
  limit: number;
  page: number;
  sort?: string;
  sortDirection?: "asc" | "desc";
  filter?: Record<string, any>;
}

/**
 * Detect a single-root-field query (optional `query Name`) for the Yoga bypass.
 * Comments/whitespace are normalized first. Returns null for mutations / multi-field ops.
 */
export function matchSingleFieldQuery(
  rawQuery: string,
): { field: string; selections: string[] } | null {
  const normalized = normalizeQueryString(rawQuery);
  const match =
    /^(?:query(?:\s+[A-Za-z_][A-Za-z0-9_]*)?)?\s*\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:\{\s*([^}]*)\s*\})?\s*\}\s*$/.exec(
      normalized,
    );
  if (!match) return null;
  const field = match[1];
  const inner = (match[2] ?? "").trim();
  const selections = inner ? inner.split(/\s+/).filter(Boolean) : [];
  return { field, selections };
}

const MAX_COLLECTION_QUERY_CACHE = 256;
const collectionQueryCache = new Map<string, MatchedCollectionQuery | null>();

/**
 * Detect a single collection query with optional pagination/limit/page arguments.
 * Rejects nested selections (relations) or complex directives so they fall through to Yoga.
 */
export function matchCollectionQuery(
  rawQuery: string,
  variables?: Record<string, any>,
): MatchedCollectionQuery | null {
  const cacheable = !rawQuery.includes("$");
  if (cacheable) {
    const cached = collectionQueryCache.get(rawQuery);
    if (cached !== undefined) return cached;
  }

  const normalized = normalizeQueryString(rawQuery);
  const match =
    /^(?:query(?:\s+[A-Za-z_][A-Za-z0-9_]*(?:\s*\([^)]*\))?)?)?\s*\{\s*([A-Za-z_][A-Za-z0-9_]*)(?:\s*\(([^)]*)\))?\s*(?:\{\s*([^}]*)\s*\})?\s*\}\s*$/.exec(
      normalized,
    );
  if (!match) {
    if (cacheable) cacheCollectionQuery(rawQuery, null);
    return null;
  }
  const field = match[1];
  const rawArgs = (match[2] ?? "").trim();
  const inner = (match[3] ?? "").trim();

  // Nested sub-selections (relations) fall through to Yoga
  if (inner.includes("{") || inner.includes("}")) {
    if (cacheable) cacheCollectionQuery(rawQuery, null);
    return null;
  }

  const selections = inner ? inner.replace(/,/g, " ").split(/\s+/).filter(Boolean) : [];
  const result: MatchedCollectionQuery = { field, selections, limit: 50, page: 1 };

  if (rawArgs) {
    // API-07: an argument the shortcut does not implement (`take`, `where`,
    // `orderBy`, …) must fall through to the full Yoga resolver so results stay
    // consistent with the documented GraphQL API. `applyArgTokens` returns false
    // when it sees one.
    const handled = applyArgTokens(rawArgs, result, variables);
    if (!handled) {
      if (cacheable) cacheCollectionQuery(rawQuery, null);
      return null;
    }
  }

  if (cacheable) cacheCollectionQuery(rawQuery, result);
  return result;
}

function cacheCollectionQuery(rawQuery: string, value: MatchedCollectionQuery | null): void {
  if (collectionQueryCache.size >= MAX_COLLECTION_QUERY_CACHE) {
    const oldest = collectionQueryCache.keys().next().value;
    if (oldest !== undefined) collectionQueryCache.delete(oldest);
  }
  collectionQueryCache.set(rawQuery, value);
}

/**
 * Scans a single-level argument token string and folds recognized pagination
 * keys into `result`. Nested object values (e.g. `pagination: { limit: 10 }`)
 * are recursed into so shorthand pagination keeps working on the fast path.
 */
function applyArgTokens(
  rawArgs: string,
  result: MatchedCollectionQuery,
  variables?: Record<string, any>,
): boolean {
  const argRegex =
    /([A-Za-z0-9_]+)\s*:\s*(?:\$([A-Za-z0-9_]+)|"([^"]*)"|([0-9.]+)|(true|false)|\{([^}]*)\})/g;
  let handled = true;
  let m: RegExpExecArray | null;
  while ((m = argRegex.exec(rawArgs)) !== null) {
    const key = m[1];
    const varName = m[2];
    const strVal = m[3];
    const numVal = m[4];
    const boolVal = m[5];
    const objVal = m[6];

    // Recurse into object-typed arguments (pagination, filter, …)
    if (objVal !== undefined) {
      if (key === "filter" && !objVal.includes("{") && !objVal.includes("}")) {
        result.filter = parseFlatObject(objVal);
      } else if (key === "pagination") {
        handled = applyArgTokens(objVal, result, variables) && handled;
      } else {
        // Object argument the shortcut does not implement (e.g. `where: {…}`).
        handled = false;
      }
      continue;
    }

    const val: any =
      varName && variables
        ? variables[varName]
        : strVal !== undefined
          ? strVal
          : numVal !== undefined
            ? Number(numVal)
            : boolVal !== undefined
              ? boolVal === "true"
              : undefined;

    if (key === "limit" && typeof val === "number") result.limit = clampPageSize(val, 50);
    else if (key === "page" && typeof val === "number") result.page = val;
    else if (key === "sort" && typeof val === "string") {
      if (val.startsWith("-")) {
        result.sortDirection = "desc";
        result.sort = val.slice(1);
      } else {
        result.sort = val;
      }
    } else if (key === "sortDirection" && typeof val === "string") {
      const d = val.toLowerCase();
      if (d === "desc" || d === "asc") result.sortDirection = d;
    } else if (key === "filter") {
      if (varName && variables && typeof variables[varName] === "object") {
        result.filter = variables[varName];
      }
    } else {
      // Unrecognized scalar argument (take, where, orderBy, …) — Yoga handles it.
      handled = false;
    }
  }
  return handled;
}

/** Parses `limit: 10, page: 2`-style flat object tokens into a plain object. */
function parseFlatObject(objVal: string): Record<string, any> {
  const filterObj: Record<string, any> = {};
  const pairRegex = /([A-Za-z0-9_]+)\s*:\s*(?:"([^"]*)"|([0-9.]+)|(true|false))/g;
  let pm: RegExpExecArray | null;
  while ((pm = pairRegex.exec(objVal)) !== null) {
    filterObj[pm[1]] =
      pm[2] !== undefined ? pm[2] : pm[3] !== undefined ? Number(pm[3]) : pm[4] === "true";
  }
  return filterObj;
}

export interface CostAnalysisResult {
  /** Total computed cost of the query */
  cost: number;
  /** Whether the query is within the allowed budget */
  allowed: boolean;
  /** List of top-level field names requested */
  fields: string[];
  /** Parsed document from the single parse used for cost analysis (reuse on the request path). */
  document?: DocumentNode;
}

/** Normalizes a GraphQL query string by stripping comments and collapsing whitespace for fast cache matching */
function normalizeQueryString(str: string): string {
  if (!str) return "";
  // Strip single-line comments (# to newline) and collapse multiple whitespace
  return str
    .replace(/#[^\r\n]*/g, "")
    .trim()
    .replace(/\s+/g, " ");
}

/** Thrown internally to abort expansion as soon as the budget is exceeded. */
class CostBudgetExceeded extends Error {}

interface CostContext {
  cost: number;
  max: number;
  names: string[];
  fragments: Map<string, FragmentDefinitionNode>;
  /** Fragments on the current expansion path — a cycle is skipped (validation rejects it later). */
  active: Set<string>;
}

function charge(ctx: CostContext, amount: number): void {
  ctx.cost += amount;
  if (ctx.cost > ctx.max) throw new CostBudgetExceeded();
}

/**
 * Flattens a selection set into its fields, expanding inline fragments and
 * fragment spreads at the point of use. Every collected field costs at least 1,
 * so exceeding the budget in the collected count already proves the query is
 * over budget — that bound is what keeps a fragment bomb from running away.
 */
function collectFields(set: SelectionSetNode, ctx: CostContext, out: FieldNode[]): void {
  for (const selection of set.selections) {
    if (selection.kind === Kind.FIELD) {
      out.push(selection);
      if (ctx.cost + out.length > ctx.max) throw new CostBudgetExceeded();
    } else if (selection.kind === Kind.INLINE_FRAGMENT) {
      collectFields(selection.selectionSet, ctx, out);
    } else {
      const name = selection.name.value;
      const definition = ctx.fragments.get(name);
      if (!definition || ctx.active.has(name)) continue;
      ctx.active.add(name);
      try {
        collectFields(definition.selectionSet, ctx, out);
      } finally {
        ctx.active.delete(name);
      }
    }
  }
}

function walkFields(fields: FieldNode[], depth: number, ctx: CostContext): void {
  for (const field of fields) {
    if (depth <= 2) ctx.names.push(field.name.value);
    const set = field.selectionSet;
    if (set && set.selections.length > 0) {
      const children: FieldNode[] = [];
      collectFields(set, ctx, children);
      // Connection/object field: cost = 10 × number of child fields (fragments expanded).
      charge(ctx, 10 * Math.max(1, children.length));
      walkFields(children, depth + 1, ctx);
    } else {
      charge(ctx, 1);
    }
  }
}

/**
 * Analyzes a raw GraphQL query string and computes its cost.
 *
 * Cost model:
 * - Scalar leaf fields (no sub-selections): cost = 1
 * - Object/connection fields (with sub-selections): cost = 10 × child count
 *
 * @param queryString - The raw GraphQL query or mutation string
 * @param maxCost - Maximum allowed cost (defaults to DEFAULT_MAX_COST)
 * @returns Cost analysis result with cost, allowed flag, and field list
 */
export interface CostAnalysisOptions {
  /** Exempt pure introspection documents (`__schema` / `__type`) from cost budgeting (dev only). */
  exemptIntrospection?: boolean;
}

export function analyzeQueryCost(
  queryString: string,
  maxCost: number = DEFAULT_MAX_COST,
  options: CostAnalysisOptions = {},
): CostAnalysisResult {
  const exemptIntrospection = options.exemptIntrospection ?? false;
  const normalized = normalizeQueryString(queryString);
  const cacheKey = `${maxCost}:${exemptIntrospection ? 1 : 0}:${normalized}`;
  // Dual-map cache: check current → old → promote → compute
  let cached = currentCache.get(cacheKey);
  if (cached) return cached;

  cached = oldCache.get(cacheKey);
  if (cached) {
    // Promote to fresh window
    currentCache.set(cacheKey, cached);
    return cached;
  }

  let document: DocumentNode;

  try {
    document = getOrParseDocument(queryString);
  } catch {
    // If parsing fails, return a safe result — the GraphQL engine will
    // provide its own validation error downstream.
    return { cost: 0, allowed: true, fields: [] };
  }

  // GraphiQL's schema-fetch query is fixed-size; only exempt it when the caller
  // explicitly allows introspection (dev playground). Production keeps full costing.
  if (exemptIntrospection && isPureIntrospectionDocument(document)) {
    return { cost: 0, allowed: true, fields: [], document };
  }

  const ctx: CostContext = {
    cost: 0,
    max: maxCost,
    names: [],
    fragments: new Map(),
    active: new Set(),
  };
  for (const definition of document.definitions) {
    if (definition.kind === Kind.FRAGMENT_DEFINITION) {
      ctx.fragments.set(definition.name.value, definition);
    }
  }

  let overBudget = false;
  try {
    for (const definition of document.definitions) {
      if (definition.kind !== Kind.OPERATION_DEFINITION) continue;
      const roots: FieldNode[] = [];
      collectFields(definition.selectionSet, ctx, roots);
      walkFields(roots, 1, ctx);
    }
  } catch (error) {
    if (!(error instanceof CostBudgetExceeded)) throw error;
    overBudget = true;
  }

  const totalCost = overBudget ? Math.max(ctx.cost, maxCost + 1) : ctx.cost;
  const fields = ctx.names;

  const result: CostAnalysisResult = {
    cost: totalCost,
    allowed: totalCost <= maxCost,
    fields,
    document,
  };

  // O(1) sliding window: when current fills, swap — no iterator allocation
  if (currentCache.size >= MAX_CACHE_SIZE) {
    oldCache = currentCache;
    currentCache = new Map();
  }
  currentCache.set(cacheKey, result);

  return result;
}

/**
 * Returns a descriptive error message for an over-budget query.
 *
 * @param cost - The computed query cost
 * @param maxCost - The maximum allowed budget
 * @returns Human-readable error message
 */
export function formatCostError(cost: number, maxCost: number): string {
  return (
    `GraphQL query cost (${cost}) exceeds the maximum allowed budget (${maxCost}). ` +
    `Reduce the number of requested fields, limit nesting depth, ` +
    `or use pagination for connection fields.`
  );
}
