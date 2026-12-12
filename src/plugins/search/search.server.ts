/**
 * @file src/plugins/search/search.server.ts
 * @description Server-side query engine for the Site Search plugin.
 *
 * Composes the existing content data layer instead of introducing a search
 * engine: one bounded `dbAdapter.crud.findMany` per allowlisted collection,
 * filtered to published rows and matched with the shared `$regex`/`$options`
 * query DSL (translated to LIKE/ILIKE/REGEXP by every adapter).
 *
 * ### Features:
 * - Requires a trimmed `q` of at least 2 characters (400 otherwise)
 * - Tenant scope comes from `locals`, never from the client
 * - Published rows only (`status: "publish"`); drafts, trash and deleted rows never match
 * - Collection allowlist + field allowlist from plugin settings
 * - `maxResults` clamped to the 1..50 hard cap and applied per collection
 * - Explicit five-field projection: `id`, `collection`, `title`, `slug`, `excerpt`
 * - Per-IP + tenant token bucket (fixed 60 s window) with `.unref()`-safe pruning
 */

import { json } from "@sveltejs/kit";
import type { RequestEvent } from "@sveltejs/kit";
import type { BaseEntity, DatabaseId } from "@content/types";
import type { DatabaseResult, FindOptions, QueryFilter } from "@databases/db-interface";
import { StatusTypes } from "@content/status";
import { getDb } from "@src/databases/db";
import { pluginRegistry } from "@src/plugins/registry";
import { logger } from "@utils/logger";
import {
  consumeToken,
  createBucket,
  type TokenBucketConfig,
  type TokenBucketState,
} from "@utils/rate-limit/token-bucket";
import {
  normalizeSearchSettings,
  SEARCH_MAX_QUERY_LENGTH,
  SEARCH_MIN_QUERY_LENGTH,
  SEARCH_PLUGIN_ID,
  type SearchSettings,
} from "./settings";
import { resolvePluginTenantKey } from "../tenant-key";

/** A content row as returned by the adapter. Extra columns are never exposed. */
export interface SearchRow extends BaseEntity {
  status?: string;
  title?: unknown;
  slug?: unknown;
  excerpt?: unknown;
  data?: Record<string, unknown>;
  [key: string]: unknown;
}

/** The exact public shape of one hit. */
export interface SearchResult {
  id: string;
  collection: string;
  title: string;
  slug: string;
  excerpt: string;
}

/**
 * Narrow reader injected by the handler (and by tests). Keeping the surface to
 * one method makes the query contract testable without a real adapter.
 */
export interface SearchCollectionReader {
  findMany(
    collection: string,
    query: QueryFilter<SearchRow>,
    options: FindOptions<SearchRow>,
  ): Promise<DatabaseResult<SearchRow[]>>;
}

export type SiteSearchOutcome =
  | { ok: true; results: SearchResult[] }
  | { ok: false; status: 400 | 503; message: string };

const MAX_TITLE_LENGTH = 300;
const MAX_SLUG_LENGTH = 300;
const MAX_EXCERPT_LENGTH = 500;

// --- Query construction -----------------------------------------------------

/** Escape regex metacharacters so user input matches literally. */
function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Trim and validate the raw query string. Returns `null` when the query is too
 * short or longer than the accepted maximum.
 */
export function normalizeSearchQuery(raw: string): string | null {
  const query = raw.trim();
  if (query.length < SEARCH_MIN_QUERY_LENGTH || query.length > SEARCH_MAX_QUERY_LENGTH) {
    return null;
  }
  return query;
}

/**
 * Build the published-only, case-insensitive filter shared by every collection.
 * Returns `null` when the query or the field list is unusable.
 */
export function buildSearchFilter(
  rawQuery: string,
  fields: readonly string[],
): QueryFilter<SearchRow> | null {
  const query = normalizeSearchQuery(rawQuery);
  if (!query || fields.length === 0) return null;

  const pattern = escapeRegex(query);
  const clauses: QueryFilter<SearchRow>[] = fields.map((field) => {
    const clause: Record<string, { $regex: string; $options: string }> = {};
    clause[field] = { $regex: pattern, $options: "i" };
    return clause;
  });

  return {
    status: StatusTypes.publish,
    $or: clauses,
  };
}

// --- Projection -------------------------------------------------------------

function readText(row: SearchRow, keys: readonly string[], maxLength: number): string {
  const containers: Array<Record<string, unknown>> = [row];
  if (row.data && typeof row.data === "object" && !Array.isArray(row.data)) {
    containers.push(row.data);
  }

  for (const container of containers) {
    for (const key of keys) {
      const value = container[key];
      if (typeof value === "string" && value.trim()) {
        return value.trim().slice(0, maxLength);
      }
    }
  }

  return "";
}

/**
 * Project one adapter row to the five public fields. This is an explicit
 * allowlist, not a spread: system columns (`tenantId`, `createdAt`, `status`,
 * `isDeleted`, …), private fields and any nested `data` payload never reach the
 * response.
 */
export function projectSearchResult(row: SearchRow, collection: string): SearchResult {
  const id = row._id === undefined || row._id === null ? "" : String(row._id);
  const slug = readText(row, ["slug"], MAX_SLUG_LENGTH);
  const title = readText(row, ["title", "name", "label"], MAX_TITLE_LENGTH) || slug;
  const excerpt = readText(row, ["excerpt", "description"], MAX_EXCERPT_LENGTH);

  return { id, collection, title, slug, excerpt };
}

// --- Execution --------------------------------------------------------------

export interface SiteSearchInput {
  reader: SearchCollectionReader;
  /** Resolved from `locals.tenantId` by the handler — never a client value. */
  tenantId: string;
  q: string;
  settings: SearchSettings;
}

/**
 * Run one search request. Queries each allowlisted collection with a bounded
 * limit, then concatenates and slices to the same bound so the total can never
 * exceed the hard cap even when many collections are enabled.
 */
export async function runSiteSearch(input: SiteSearchInput): Promise<SiteSearchOutcome> {
  const query = normalizeSearchQuery(input.q);
  if (!query) {
    return {
      ok: false,
      status: 400,
      message: `Search query must be between ${SEARCH_MIN_QUERY_LENGTH} and ${SEARCH_MAX_QUERY_LENGTH} characters`,
    };
  }

  // Re-normalise at the execution boundary: even a direct caller cannot widen
  // the field list or exceed the advertised result cap.
  const settings = normalizeSearchSettings(input.settings);
  const collections = settings.collections;
  const fields = settings.fields;
  const maxResults = settings.maxResults;

  if (collections.length === 0 || fields.length === 0) {
    return { ok: true, results: [] };
  }

  const filter = buildSearchFilter(query, fields);
  if (!filter) return { ok: true, results: [] };

  const batches = await Promise.all(
    collections.map(async (collection): Promise<SearchResult[]> => {
      try {
        const result = await input.reader.findMany(collection, filter, {
          tenantId: input.tenantId as DatabaseId,
          limit: maxResults,
        });
        if (!result.success) {
          logger.debug("[search] collection query failed", {
            collection,
            message: result.message,
          });
          return [];
        }
        return result.data
          .map((row) => projectSearchResult(row, collection))
          .filter((hit) => hit.id.length > 0);
      } catch (err) {
        logger.debug("[search] collection query threw", { collection, err });
        return [];
      }
    }),
  );

  return { ok: true, results: batches.flat().slice(0, maxResults) };
}

// --- Rate limiting ----------------------------------------------------------

const RATE_WINDOW_MS = 60_000;
const RATE_CAPACITY = 30;
const RATE_MAX_BUCKETS = 10_000;
const RATE_BUCKET_TTL_MS = 10 * 60_000;
const RATE_PRUNE_INTERVAL_MS = 5 * 60_000;

const SEARCH_RATE_CONFIG: TokenBucketConfig = {
  capacity: RATE_CAPACITY,
  refillPerSecond: 0,
  windowMs: RATE_WINDOW_MS,
};

/**
 * Shared across HMR re-evaluations so a reload cannot orphan buckets while the
 * guarded prune timer keeps pointing at the old map.
 */
const rateLimiterGlobal = globalThis as {
  __sveltySearchRateBuckets?: Map<string, TokenBucketState>;
  __sveltySearchRatePrune?: ReturnType<typeof setInterval>;
};

const rateBuckets =
  rateLimiterGlobal.__sveltySearchRateBuckets ??
  (rateLimiterGlobal.__sveltySearchRateBuckets = new Map<string, TokenBucketState>());

function pruneRateBuckets(now = Date.now()): void {
  for (const [key, state] of rateBuckets) {
    if (now - state.lastRefillMs > RATE_BUCKET_TTL_MS) rateBuckets.delete(key);
  }
}

if (!("__sveltySearchRatePrune" in globalThis)) {
  const timer = setInterval(() => pruneRateBuckets(), RATE_PRUNE_INTERVAL_MS);
  // Never keep the process alive for a prune tick; `.unref()` is Node-only.
  if (typeof timer.unref === "function") timer.unref();
  rateLimiterGlobal.__sveltySearchRatePrune = timer;
}

interface RateDecision {
  allowed: boolean;
  retryAfterSeconds: number;
}

function consumeSearchRateLimit(tenantId: string, address: string): RateDecision {
  const key = `${tenantId}|${address}`;
  const now = Date.now();

  let state = rateBuckets.get(key);
  if (!state) {
    if (rateBuckets.size >= RATE_MAX_BUCKETS) pruneRateBuckets(now);
    if (rateBuckets.size >= RATE_MAX_BUCKETS) {
      return { allowed: false, retryAfterSeconds: 60 };
    }
    state = createBucket(SEARCH_RATE_CONFIG, now);
  }

  const result = consumeToken(state, now, SEARCH_RATE_CONFIG);
  rateBuckets.set(key, result.state);
  return { allowed: result.allowed, retryAfterSeconds: result.retryAfterSeconds };
}

// --- Request handling -------------------------------------------------------

function readTenantId(event: RequestEvent): string {
  const locals = event.locals as { tenantId?: string | null };
  return resolvePluginTenantKey(locals.tenantId);
}

function readClientAddress(event: RequestEvent): string {
  try {
    return event.getClientAddress();
  } catch {
    // catch-allow: in-process/test adapters have no socket address; share one bucket.
    return "unknown";
  }
}

async function loadSearchSettings(tenantId: string): Promise<SearchSettings> {
  try {
    const raw = await pluginRegistry.getDecryptedSettings(SEARCH_PLUGIN_ID, tenantId);
    return normalizeSearchSettings(raw);
  } catch (err) {
    logger.debug("[search] settings unavailable; using fail-closed defaults", { err });
    return normalizeSearchSettings(null);
  }
}

/** `GET /api/plugins/search?q=…` — the single intentional public read. */
export async function handleSearchRequest(event: RequestEvent): Promise<Response> {
  const tenantId = readTenantId(event);
  const limit = consumeSearchRateLimit(tenantId, readClientAddress(event));

  if (!limit.allowed) {
    return json(
      {
        success: false,
        error: "RATE_LIMITED",
        message: "Too many search requests. Please retry shortly.",
      },
      {
        status: 429,
        headers: { "Retry-After": String(limit.retryAfterSeconds) },
      },
    );
  }

  const db = await getDb();
  if (!db) {
    return json(
      {
        success: false,
        error: "SERVICE_UNAVAILABLE",
        message: "Search is temporarily unavailable",
      },
      { status: 503 },
    );
  }

  const settings = await loadSearchSettings(tenantId);
  const outcome = await runSiteSearch({
    reader: {
      findMany: (collection, query, options) =>
        db.crud.findMany<SearchRow>(collection, query, options),
    },
    tenantId,
    q: event.url.searchParams.get("q") ?? "",
    settings,
  });

  if (!outcome.ok) {
    return json(
      {
        success: false,
        error: outcome.status === 400 ? "INVALID_QUERY" : "SERVICE_UNAVAILABLE",
        message: outcome.message,
      },
      { status: outcome.status },
    );
  }

  return json({ success: true, data: outcome.results });
}
