/**
 * @file src/services/cache/response-cache.ts
 * @description
 * High-performance pre-stringified API Response Cache service.
 * Supports synchronous L1 Map lookups (bounded, TTL-aware) + L2 cache
 * fallback with user-scoped isolation and tenant-scoped invalidation.
 *
 * ### Features:
 * - FNV-1a 64-bit query hashing (zero-allocation, no 32-bit collision space)
 * - size-gated content ETags (FNV-1a up to 1 KiB, native SHA-256 `"s256|…"` above)
 * - bounded list/GraphQL L1 + dedicated point-read L1 (FIFO, first set admits)
 * - tenant-scoped L1/L2 invalidation
 * - collection-epoch fence on L2 refills and L1 hits (point reads exempt)
 * - surgical L1 drop (written doc + lists/GraphQL; sibling findById stays)
 * - pre-computed compression variants for TURBO-HIT serving
 */

import * as nodeCrypto from "node:crypto";
import { cacheService } from "@src/databases/cache/cache-service";
import {
  MAX_STALE_WINDOW_MS,
  shouldServeStale,
  type StaleWindowPolicy,
} from "@src/services/cache/stale-window";
import { versionTokenString } from "@utils/optimistic-lock";
import { testWorkerContext } from "@src/utils/test-worker-context";
import { isAutomatedTestHarness } from "@utils/private-config-policy";
import { getHardwareProfile } from "@utils/hardware-profile";
import { getFlacPolicyRev } from "@src/services/security/field-permission-service";

/** One-time harness check — `getStore()` is an ALS call that is always empty in prod. */
let testHarnessChecked = false;
let testHarnessActive = false;

function isTestWorkerContextActive(): boolean {
  if (!testHarnessChecked) {
    testHarnessChecked = true;
    testHarnessActive = isAutomatedTestHarness();
  }
  return testHarnessActive;
}

/**
 * Test-only cache namespace.
 *
 * Every E2E worker owns a separate SQLite file, but the response cache is a
 * process-global Map. After a failed test Playwright restarts the worker with a
 * new index while the server keeps running, so a list body cached for worker 0
 * was replayed to worker 2 — whose database has different entry ids. Clicking a
 * row then logged `[Edit] Could not load entry …: Entry not found`.
 *
 * The namespace also keeps these bodies out of shared L2: the L2 key has no
 * worker segment, so skipping it entirely is the honest isolation boundary.
 */
function testWorkerSuffix(): string {
  if (!isTestWorkerContextActive()) return "";
  const worker = testWorkerContext.getStore();
  return worker ? `:w${worker}` : "";
}

export interface CachedResponseEntry {
  body: string;
  etag: string;
  buffer?: Uint8Array;
  byteLength?: number;
  /** Pre-computed compression variants (br/gzip/zstd) for TURBO-HIT serving. */
  compressed?: Record<string, Uint8Array>;
  /** L1/L2 expiration timestamp in ms — persisted so promoted entries expire too. */
  expiresAt?: number;
  /**
   * List/GraphQL turbo body kept after a write so opt-in SWR readers stay on the
   * HIT path. Point-reads of the written id are still dropped (not marked stale).
   */
  stale?: boolean;
  /** Epoch-invalidation timestamp (ms) used to evaluate bounded SWR windows. */
  invalidatedAt?: number;
  /**
   * Collection generation captured when the body was written (never set on
   * point-reads). A list/GraphQL body can outlive its L1 slot — capacity-gated
   * admission rejects the key, or FIFO eviction drops it — while the shared L2
   * copy survives and is no longer reachable through `listIndex`/`graphqlIndex`.
   * Comparing this against the live collection epoch on every L1 hit and on L2
   * refill is what stops a superseded list from being served or resurrected.
   */
  gen?: number;
  /**
   * Queued scalar/array field updates attached by an in-process `update` on a
   * plain collection. Avoids evicting warm `pointL1` entries and avoids eager
   * JSON parse/stringify on write-heavy bursts — applied lazily on the next hit.
   */
  pendingPatch?: Record<string, unknown>;
}

/** 31-bit zero-allocation positive Smi hash for point admission tracking. */
function hashKey31(key: string, tenantId?: string | null): number {
  let h = 0x811c9dc5;
  const t = tenantId || "default";
  for (let i = 0; i < t.length; i++) {
    h = Math.imul(h ^ t.charCodeAt(i), 0x01000193);
  }
  h = Math.imul(h ^ 0x3a /* ':' */, 0x01000193);
  for (let i = 0; i < key.length; i++) {
    h = Math.imul(h ^ key.charCodeAt(i), 0x01000193);
  }
  return (h ^ (h >>> 16)) & 0x3fffffff;
}

/** Module-scoped UTF-8 encoder (prefers native Node/Bun `Buffer` for zero-copy socket writes). */
const textEncoder = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;
function encodeUtf8Buffer(body: string): Uint8Array | null {
  if (typeof Buffer !== "undefined") return Buffer.from(body, "utf8");
  return textEncoder ? textEncoder.encode(body) : null;
}
const MAX_L1_ENTRIES = 2000;
/** Point-reads (findById / findByIdRandom) — separate FIFO so a scan cannot evict lists. */
const MAX_POINT_L1_ENTRIES = 2000;
/** Bounded FIFO holding superseded list/GraphQL bodies for opt-in SWR callers. */
const MAX_STALE_L1_ENTRIES = 256;
const DEFAULT_STALE_WINDOW_POLICY: StaleWindowPolicy = {
  windowMs: MAX_STALE_WINDOW_MS,
  enabled: true,
  source: "default",
};
/**
 * Bound for the point tier's admission filter (2-touch): ids seen once but not twice are
 * remembered here until the oldest entry falls out, so a cold random scan costs at most
 * one Set insert per id and never takes a response slot.
 */
const MAX_POINT_ADMISSION = 8192;
/** Bound for the list tier's capacity-gated admission filter (see `admitListRead`). */
const MAX_LIST_ADMISSION = 8192;
/**
 * Byte budgets per L1 tier (env-tunable, `SVELTY_L1_MAX_MB` / `SVELTY_L1_POINT_MAX_MB`).
 *
 * Precedence: explicit env → the hardware profile's memory tier → absolute floor.
 * Resolved through `l1BudgetEnvMb`, which re-reads the raw env value when it
 * changes — an operator (or a test) can retune the ceiling without a reboot,
 * and the parse cost stays a string compare per enforcement call.
 *
 * The point tier is entry-capped (`MAX_POINT_L1_ENTRIES`): at typical ~1.5 KB
 * documents, 2,000 entries occupy ~3 MB, so its byte budget is a safety ceiling
 * for large documents, not a resident-memory figure. The list tier is the one
 * that actually fills its budget (50–100 KB bodies).
 */
const FLOOR_L1_MB = 16;
const FLOOR_POINT_L1_MB = 8;

interface L1TierBudget {
  raw: string | undefined;
  mb: number;
  resolved: boolean;
}

const _listTier: L1TierBudget = { raw: undefined, mb: 0, resolved: false };
const _pointTier: L1TierBudget = { raw: undefined, mb: 0, resolved: false };

/**
 * Env wins → hardware profile memory tier → absolute floor. The floors (16/8 MB)
 * are deliberately NOT zero: a misconfigured profile must never disable the
 * cache tier, only shrink it.
 */
function l1BudgetEnvMb(pointReads: boolean): number {
  const tier = pointReads ? _pointTier : _listTier;
  const raw = pointReads ? process.env.SVELTY_L1_POINT_MAX_MB : process.env.SVELTY_L1_MAX_MB;
  if (tier.resolved && raw === tier.raw) return tier.mb;

  const parsed = Number(raw);
  const byEnv = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  const profileMb = pointReads
    ? getHardwareProfile().l1PointCacheMb
    : getHardwareProfile().l1CacheMb;
  tier.raw = raw;
  tier.mb = byEnv || profileMb || (pointReads ? FLOOR_POINT_L1_MB : FLOOR_L1_MB);
  tier.resolved = true;
  return tier.mb;
}

/**
 * Exact FNV-1a 64-bit hash over UTF-16 code units, rendered as 16 lowercase
 * hex chars. Emulated with two 32-bit lanes (offset basis 0xcbf29ce484222325,
 * prime 0x100000001b3 = 0x100 * 2^32 + 0x1b3) so the multiply step stays
 * within the safe-integer range — no BigInt, no allocations per character.
 *
 * Non-security cache discriminator only (HTTP ETags / GraphQL cache keys) —
 * never applied to secrets, tokens, or passwords.
 */
function fnv1a64Hex(input: string): string {
  const FNV_PRIME_LO = 0x1b3; // low 32 bits of the FNV-1a 64-bit prime
  const FNV_PRIME_HI = 0x100; // high 32 bits of the FNV-1a 64-bit prime
  const TWO_32 = 0x100000000; // 2^32 (exact float divisor)
  let hi = 0xcbf29ce4; // offset basis high lane
  let lo = 0x84222325; // offset basis low lane

  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    // Fold the code unit two bytes at a time (low, then high).
    lo = (lo ^ (code & 0xff)) >>> 0;
    const m1 = lo * FNV_PRIME_LO; // < 2^41, exact
    const lo1 = m1 >>> 0; // low 32 bits
    const carry1 = (m1 - lo1) / TWO_32;
    hi = (hi * FNV_PRIME_LO + lo * FNV_PRIME_HI + carry1) >>> 0;
    lo = lo1;

    lo = (lo ^ (code >>> 8)) >>> 0;
    const m2 = lo * FNV_PRIME_LO;
    const lo2 = m2 >>> 0;
    const carry2 = (m2 - lo2) / TWO_32;
    hi = (hi * FNV_PRIME_LO + lo * FNV_PRIME_HI + carry2) >>> 0;
    lo = lo2;
  }

  return hi.toString(16).padStart(8, "0") + lo.toString(16).padStart(8, "0");
}

/**
 * Payload size (chars) from which the ETag switches from the JS FNV fold to the
 * native SHA-256 digest.
 *
 * Measured 2026-09-28 (`tests/benchmarks/probe-list-compression-ab.test.ts`, Node 24,
 * ~380 KB list body): the JS fold is 7.9 ms at that size — it *is* the lane's whole
 * `build` mark (6.4 ms measured in-server) — and no arithmetic rewrite helps
 * (int-limb 1.03x, reciprocal-multiply 1.00x: FNV-1a is a serial
 * multiply-accumulate chain, so the multiplications are the critical path).
 * The native digest is 0.10–0.21 ms at the same size and already faster at 1 KiB,
 * so this gate only protects small payloads from native-call churn and keeps their
 * existing validators byte-identical.
 */
const NATIVE_HASH_MIN_CHARS = 1024;

/** One-shot native SHA-256 (OpenSSL, SHA-NI accelerated) over the body — hex, no Buffer copy. */
type NativeHash = (algorithm: string, data: string, encoding: "hex") => string;
function nativeSha256Hex(body: string): string {
  // `crypto.hash` is Node 20.12+/21.7+; fall back to createHash on runtimes
  // without the one-shot API (older Node, some Bun builds).
  const oneShot = (nodeCrypto as { hash?: NativeHash }).hash;
  return typeof oneShot === "function"
    ? oneShot("sha256", body, "hex")
    : nodeCrypto.createHash("sha256").update(body).digest("hex");
}

/**
 * Deterministic Content-Based ETag calculation.
 *
 * Up to `NATIVE_HASH_MIN_CHARS`: FNV-1a 64-bit over UTF-16 code units (quoted
 * 16 hex) — allocation-free, byte-identical to every existing validator.
 * Above: `"s256|<sha256-hex>"` — the T15 contract is unchanged (the validator
 * still covers the full body, so any content change flips it); only the hash
 * engine moves out of the JS loop, which is what makes large list/GraphQL
 * bodies cheap to revalidate.
 */
export function generateContentEtag(body: string): string {
  if (body.length >= NATIVE_HASH_MIN_CHARS) return `"s256|${nativeSha256Hex(body)}"`;
  return `"${fnv1a64Hex(body)}"`;
}

/**
 * Fast cache-key hash (FNV-1a 64-bit, 16 lowercase hex chars).
 *
 * Replaces the former SHA-256 slice: the 64-bit output keeps the same
 * collision space as before while being allocation-free on hot GraphQL
 * cache-key paths. Feeds response-cache keys only — never secrets or tokens.
 */
export function hashStr(s: string): string {
  return fnv1a64Hex(s);
}

/**
 * Recursively sort object keys for deterministic JSON stringification.
 */
export function deepSortKeys(val: unknown): unknown {
  if (val === null || typeof val !== "object") {
    return val;
  }
  if (Array.isArray(val)) {
    return val.map(deepSortKeys);
  }
  const obj = val as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length <= 1) {
    if (keys.length === 0) return {};
    const k = keys[0]!;
    return { [k]: deepSortKeys(obj[k]) };
  }
  keys.sort();
  const sorted: Record<string, unknown> = {};
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    sorted[k] = deepSortKeys(obj[k]);
  }
  return sorted;
}

/**
 * Bounded memo for {@link buildGraphQLResponseCacheKey}.
 *
 * GraphQL clients replay the same document + variables on every poll/refetch;
 * re-parsing variables, recursively sorting keys, and hashing the query is pure
 * work for identical raw inputs. The memo key is the *raw* request tuple (query,
 * variables as submitted, publication filter, normalized user id) so string-
 * different but semantically equal variable objects still normalise correctly
 * (they simply take the compute path and produce the same output). Only the
 * normalization result is cached — never an authorization decision.
 */
export const GRAPHQL_RESPONSE_KEY_MEMO_MAX = 2000;
const graphqlResponseKeyMemo = new Map<string, string>();
let graphqlResponseKeyMemoHits = 0;
let graphqlResponseKeyMemoMisses = 0;

/** Test/diagnostic view of the GraphQL key memo. */
export function getGraphQLResponseKeyMemoStats(): {
  size: number;
  max: number;
  hits: number;
  misses: number;
} {
  return {
    size: graphqlResponseKeyMemo.size,
    max: GRAPHQL_RESPONSE_KEY_MEMO_MAX,
    hits: graphqlResponseKeyMemoHits,
    misses: graphqlResponseKeyMemoMisses,
  };
}

/** Optional canonical root-field → collection `_id` mapper supplied by GraphQL runtime. */
let graphqlCollectionResolver:
  | ((rootField: string, tenantId?: string | null) => string | null | undefined)
  | null = null;

/**
 * Register a runtime mapper from GraphQL root field name (e.g. `Posts` /
 * `Posts_collec`) to canonical collection `_id` (`posts` / `collection_posts`).
 * Clears the key memo so subsequent lookups emit consistent `&c=` scopes.
 */
export function setGraphqlCollectionResolver(
  resolver: ((rootField: string, tenantId?: string | null) => string | null | undefined) | null,
): void {
  graphqlCollectionResolver = resolver;
  clearGraphQLResponseKeyMemo();
}

const EXCLUDED_GRAPHQL_ROOTS = new Set(["allCollections"]);

function skipGraphqlTrivia(src: string, start: number): number {
  const n = src.length;
  let i = start;
  while (i < n) {
    const ch = src.charCodeAt(i);
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 44) {
      i++;
      continue;
    }
    if (ch === 35 /* '#' */) {
      const nl = src.indexOf("\n", i + 1);
      i = nl < 0 ? n : nl + 1;
      continue;
    }
    break;
  }
  return i;
}

function skipGraphqlString(src: string, start: number): number {
  const n = src.length;
  // Block string """..."""
  if (src.charCodeAt(start + 1) === 34 && src.charCodeAt(start + 2) === 34) {
    let i = start + 3;
    while (i < n) {
      if (src.charCodeAt(i) === 92 /* '\\' */) {
        i += 2;
        continue;
      }
      if (
        src.charCodeAt(i) === 34 &&
        src.charCodeAt(i + 1) === 34 &&
        src.charCodeAt(i + 2) === 34
      ) {
        return i + 3;
      }
      i++;
    }
    return n;
  }
  let i = start + 1;
  while (i < n) {
    const ch = src.charCodeAt(i);
    if (ch === 92 /* '\\' */) {
      i += 2;
      continue;
    }
    if (ch === 34 /* '"' */ || ch === 10 || ch === 13) return i + 1;
    i++;
  }
  return n;
}

function readGraphqlName(src: string, start: number): { name: string; next: number } | null {
  const n = src.length;
  if (start >= n) return null;
  const first = src.charCodeAt(start);
  const isFirstOk = first === 95 || (first >= 65 && first <= 90) || (first >= 97 && first <= 122);
  if (!isFirstOk) return null;
  let i = start + 1;
  while (i < n) {
    const ch = src.charCodeAt(i);
    if (ch === 95 || (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || (ch >= 48 && ch <= 57)) {
      i++;
      continue;
    }
    break;
  }
  return { name: src.slice(start, i), next: i };
}

const MAX_GRAPHQL_ROOT_COLLECTION_CACHE = 512;
const graphqlRootCollectionCache = new Map<string, string | null>();

/**
 * Extract the single top-level GraphQL collection root field when a query cleanly
 * touches only one root selection with flat field leaves.
 *
 * Returns `null` conservatively for mutations, multi-root queries, nested
 * selection sets (potential cross-collection relations), fragment spreads,
 * introspection (`__schema`/`__type`), or unparseable syntax so callers fall back
 * to the global `__graphql__` scope.
 */
export function extractGraphqlRootCollection(query: string): string | null {
  if (!query) return null;
  const cached = graphqlRootCollectionCache.get(query);
  if (cached !== undefined) return cached;
  const result = computeGraphqlRootCollection(query);
  if (graphqlRootCollectionCache.size >= MAX_GRAPHQL_ROOT_COLLECTION_CACHE) {
    const oldest = graphqlRootCollectionCache.keys().next().value;
    if (oldest !== undefined) graphqlRootCollectionCache.delete(oldest);
  }
  graphqlRootCollectionCache.set(query, result);
  return result;
}

function computeGraphqlRootCollection(query: string): string | null {
  const n = query.length;
  let i = skipGraphqlTrivia(query, 0);
  if (i >= n) return null;

  if (query.charCodeAt(i) !== 123 /* '{' */) {
    const op = readGraphqlName(query, i);
    if (!op || op.name !== "query") return null;
    i = skipGraphqlTrivia(query, op.next);
    // Optional operation name
    if (
      i < n &&
      query.charCodeAt(i) !== 40 &&
      query.charCodeAt(i) !== 64 &&
      query.charCodeAt(i) !== 123
    ) {
      const opName = readGraphqlName(query, i);
      if (!opName) return null;
      i = skipGraphqlTrivia(query, opName.next);
    }
    // Optional variable definitions (...) / operation directives until '{'
    let headerParen = 0;
    while (i < n) {
      i = headerParen === 0 ? skipGraphqlTrivia(query, i) : i;
      if (i >= n) return null;
      const ch = query.charCodeAt(i);
      if (ch === 34) {
        i = skipGraphqlString(query, i);
        continue;
      }
      if (ch === 40 /* '(' */) {
        headerParen++;
        i++;
        continue;
      }
      if (ch === 41 /* ')' */) {
        headerParen--;
        if (headerParen < 0) return null;
        i++;
        continue;
      }
      if (headerParen === 0 && ch === 123 /* '{' */) break;
      i++;
    }
    if (i >= n || headerParen !== 0 || query.charCodeAt(i) !== 123) return null;
  }

  // Enter root selection set `{` (braceDepth = 1)
  i++;
  let rootField: string | null = null;
  let parenDepth = 0;
  let braceDepth = 1;

  while (i < n) {
    i = skipGraphqlTrivia(query, i);
    if (i >= n) return null;
    const ch = query.charCodeAt(i);
    if (ch === 125 /* '}' */) {
      i++;
      braceDepth = 0;
      break;
    }
    // A second root selection or fragment spread cannot be scoped to one collection.
    if (rootField !== null || ch === 46 /* '.' */) return null;

    const tok1 = readGraphqlName(query, i);
    if (!tok1) return null;
    i = skipGraphqlTrivia(query, tok1.next);
    let fieldName = tok1.name;
    if (i < n && query.charCodeAt(i) === 58 /* ':' */) {
      i = skipGraphqlTrivia(query, i + 1);
      const tok2 = readGraphqlName(query, i);
      if (!tok2) return null;
      fieldName = tok2.name;
      i = skipGraphqlTrivia(query, tok2.next);
    }
    if (fieldName.startsWith("__") || EXCLUDED_GRAPHQL_ROOTS.has(fieldName)) {
      return null;
    }
    rootField = fieldName;

    // Scan root field's arguments/directives and optional selection set.
    let enteredSelection = false;
    while (i < n) {
      const c = query.charCodeAt(i);
      if (c === 34 /* '"' */) {
        i = skipGraphqlString(query, i);
        continue;
      }
      if (c === 35 /* '#' */) {
        const nl = query.indexOf("\n", i + 1);
        i = nl < 0 ? n : nl + 1;
        continue;
      }
      if (c === 40 /* '(' */) {
        parenDepth++;
        i++;
        continue;
      }
      if (c === 41 /* ')' */) {
        parenDepth--;
        if (parenDepth < 0) return null;
        i++;
        continue;
      }
      if (parenDepth === 0) {
        if (c === 46 && query.charCodeAt(i + 1) === 46 && query.charCodeAt(i + 2) === 46) {
          return null;
        }
        if (c === 123 /* '{' */) {
          braceDepth++;
          if (braceDepth >= 3) {
            // Nested selection set (e.g. inverse relation `author { name }`)
            return null;
          }
          enteredSelection = true;
          i++;
          continue;
        }
        if (c === 125 /* '}' */) {
          if (enteredSelection) {
            braceDepth--;
            i++;
            if (braceDepth === 1) break;
            continue;
          }
          // Root field had no `{ ... }` selection set; this '}' closes root `{`.
          break;
        }
      }
      i++;
    }
    if (parenDepth !== 0 || braceDepth !== 1) return null;
  }

  if (braceDepth !== 0 || !rootField) return null;
  const rest = skipGraphqlTrivia(query, i);
  return rest >= n ? rootField : null;
}

/** Clear the memo — used by tests and tenant-aware invalidation tooling. */
export function clearGraphQLResponseKeyMemo(): void {
  graphqlResponseKeyMemo.clear();
  graphqlRootCollectionCache.clear();
  graphqlResponseKeyMemoHits = 0;
  graphqlResponseKeyMemoMisses = 0;
}

function graphqlMemoKey(
  rawQuery: string,
  rawVariables: string,
  publicationFilter: string,
  normalizedUserId: string | null,
  scopeKey: string,
): string {
  // NUL is not valid in a GraphQL document, so it is a safe tuple separator.
  return `${rawQuery}\u0000${rawVariables}\u0000${publicationFilter}\u0000${normalizedUserId ?? ""}\u0000${scopeKey}`;
}

function hasAnyProperty(obj: Record<string, unknown>): boolean {
  for (const _ in obj) {
    if (obj) return true;
  }
  return false;
}

function resolveEffectiveGraphqlScope(
  query: string,
  collectionScope: string | null | undefined,
  tenantId: string | null | undefined,
): string | null {
  if (collectionScope === null) return null;
  if (typeof collectionScope === "string") {
    return collectionScope && collectionScope !== GRAPHQL_CACHE_SCOPE ? collectionScope : null;
  }
  const rootField = extractGraphqlRootCollection(query);
  if (!rootField) return null;
  if (graphqlCollectionResolver) {
    const resolved = graphqlCollectionResolver(rootField, tenantId);
    if (resolved !== undefined) {
      return resolved && resolved !== GRAPHQL_CACHE_SCOPE ? resolved : null;
    }
  }
  return rootField;
}

export interface UserResponseCacheKeyContext {
  role?: string | null;
  permRev?: number | null;
  flacPolicyRev?: number;
}

export function buildGraphQLResponseCacheKey(
  query: string,
  variables?: unknown,
  publicationFilter = "all",
  userId?: unknown,
  collectionScope?: string | null,
  tenantId?: string | null,
  authContext?: UserResponseCacheKeyContext,
): string {
  const normalizedUserId = userId ? String(userId) : null;
  const rawVariables =
    typeof variables === "string"
      ? variables
      : variables &&
          typeof variables === "object" &&
          hasAnyProperty(variables as Record<string, unknown>)
        ? JSON.stringify(variables)
        : "";

  const resolvedScope = resolveEffectiveGraphqlScope(query, collectionScope, tenantId);
  const scopeSegment = resolvedScope ?? "";
  const flacRev =
    typeof authContext?.flacPolicyRev === "number" && Number.isFinite(authContext.flacPolicyRev)
      ? authContext.flacPolicyRev
      : getFlacPolicyRev();
  const authSegment = `${authContext?.role ?? ""}|${
    typeof authContext?.permRev === "number" && Number.isFinite(authContext.permRev)
      ? authContext.permRev
      : ""
  }|${flacRev}`;
  const memoKey = `${graphqlMemoKey(
    query,
    rawVariables,
    publicationFilter,
    normalizedUserId,
    scopeSegment,
  )}\x1f${authSegment}`;
  const memoized = graphqlResponseKeyMemo.get(memoKey);
  if (memoized !== undefined) {
    graphqlResponseKeyMemoHits++;
    return memoized;
  }
  graphqlResponseKeyMemoMisses++;

  let varsObj: Record<string, unknown> = {};
  let varsStr = "";
  if (typeof variables === "string" && variables.trim()) {
    try {
      varsObj = JSON.parse(variables);
    } catch {
      varsObj = {};
    }
  } else if (variables && typeof variables === "object" && variables !== null) {
    varsObj = variables as Record<string, unknown>;
  }

  if (hasAnyProperty(varsObj)) {
    varsStr = JSON.stringify(deepSortKeys(varsObj));
  }
  const queryHash = hashStr(`${query}:${varsStr}:${publicationFilter}`);
  const search = resolvedScope
    ? `?q=${queryHash}&c=${encodeURIComponent(resolvedScope)}`
    : `?q=${queryHash}`;
  const key = buildUserResponseCacheKey("/api/graphql", search, normalizedUserId, {
    role: authContext?.role,
    permRev: authContext?.permRev,
    flacPolicyRev: flacRev,
  });

  if (graphqlResponseKeyMemo.size >= GRAPHQL_RESPONSE_KEY_MEMO_MAX) {
    const oldest = graphqlResponseKeyMemo.keys().next().value;
    if (oldest !== undefined) graphqlResponseKeyMemo.delete(oldest);
  }
  graphqlResponseKeyMemo.set(memoKey, key);
  return key;
}

/**
 * Single Shared User-Scoped Cache Key Builder.
 * Ensures write paths (base.ts) and read paths (handle-turbo-get.ts) use identical keys.
 * Folds `role`, `permRev`, and `flacPolicyRev` into the prefix so role downgrades
 * or FLAC policy changes immediately miss stale cached entries.
 */
export function buildUserResponseCacheKey(
  pathname: string,
  search: string,
  userId?: unknown,
  context?: UserResponseCacheKeyContext,
): string {
  const userSegment = userId ? `u:${String(userId)}` : "anon";
  const rolePart = context?.role ? `:r:${String(context.role)}` : "";
  const permPart =
    typeof context?.permRev === "number" && Number.isFinite(context.permRev)
      ? `:p:${context.permRev}`
      : "";
  const flacRev =
    typeof context?.flacPolicyRev === "number" && Number.isFinite(context.flacPolicyRev)
      ? context.flacPolicyRev
      : getFlacPolicyRev();
  return `${userSegment}${rolePart}${permPart}:f:${flacRev}:${pathname}${search}`;
}

/** Path segments that are collection actions, not document ids. */
export const COLLECTION_ACTION_SEGMENTS = new Set([
  "list",
  "search",
  "batch",
  "bulk",
  "increment",
  "reorder",
  "warm-cache",
]);

export interface TurboKeyClass {
  graphql: boolean;
  collection?: string;
  entryId?: string;
}

/**
 * Classify a turbo cache key (or a raw pathname) into list / point-read / GraphQL.
 * Used to index L1 so a single-entry write does not evict sibling findById hits.
 */
export function classifyTurboKey(key: string): TurboKeyClass | null {
  const apiIdx = key.indexOf("/api/");
  if (apiIdx < 0) return null;
  const q = key.indexOf("?", apiIdx);
  const end = q < 0 ? key.length : q;

  if (
    key.startsWith("/api/graphql", apiIdx) &&
    (apiIdx + 12 === end || key.charCodeAt(apiIdx + 12) === 47)
  ) {
    if (q >= 0) {
      let cIdx = key.indexOf("&c=", q);
      if (cIdx < 0) cIdx = key.indexOf("?c=", q);
      if (cIdx >= 0) {
        const valStart = cIdx + 3;
        const amp = key.indexOf("&", valStart);
        const rawCol = amp < 0 ? key.slice(valStart) : key.slice(valStart, amp);
        const col = rawCol.includes("%") ? decodeURIComponent(rawCol) : rawCol;
        if (col && col !== GRAPHQL_CACHE_SCOPE) {
          return { graphql: true, collection: col };
        }
      }
    }
    return { graphql: true };
  }

  let pos = apiIdx + 5;
  while (pos < end && key.charCodeAt(pos) === 47) pos++;
  if (pos >= end) return null;

  let slash = key.indexOf("/", pos);
  let segEnd = slash < 0 || slash > end ? end : slash;
  let seg = key.slice(pos, segEnd);

  if (seg === "local") {
    pos = segEnd + 1;
    while (pos < end && key.charCodeAt(pos) === 47) pos++;
    if (pos >= end) return null;
    slash = key.indexOf("/", pos);
    segEnd = slash < 0 || slash > end ? end : slash;
    seg = key.slice(pos, segEnd);
  }

  if (seg !== "collections" && seg !== "content") {
    // Any other API namespace (`/api/website-tokens`, `/api/roles`, …) is still a
    // cacheable list surface. Treat it as a namespace-scoped collection so a
    // mutation bumps its generation, evicts its L1 entries, and clears its L2
    // tags — without inventing a per-entry point tier for its sub-paths.
    return seg ? { graphql: false, collection: seg } : null;
  }

  pos = segEnd + 1;
  while (pos < end && key.charCodeAt(pos) === 47) pos++;
  if (pos >= end) return null;
  slash = key.indexOf("/", pos);
  segEnd = slash < 0 || slash > end ? end : slash;
  const collection = key.slice(pos, segEnd);
  if (!collection) return null;

  pos = segEnd + 1;
  while (pos < end && key.charCodeAt(pos) === 47) pos++;
  if (pos >= end) {
    return { graphql: false, collection };
  }
  slash = key.indexOf("/", pos);
  segEnd = slash < 0 || slash > end ? end : slash;
  const entry = key.slice(pos, segEnd);
  if (!entry || COLLECTION_ACTION_SEGMENTS.has(entry)) {
    return { graphql: false, collection };
  }
  return { graphql: false, collection, entryId: entry };
}

/**
 * L2 tags for a collection GET. Point-reads carry only `doc:` so a list/count
 * invalidation cannot evict sibling findById turbo entries.
 */
export function collectionResponseCacheTags(
  collection: string | null,
  entryId: string | null,
): { tags: string[]; skipSharedL1: boolean } {
  const tags = ["res:all"];
  if (!collection) return { tags, skipSharedL1: false };
  if (entryId) {
    tags.push(`doc:${collection}:${entryId}`);
    return { tags, skipSharedL1: true };
  }
  tags.push(`collection:${collection}`, `res:${collection}`);
  return { tags, skipSharedL1: false };
}

export interface PointEntryPatch {
  patch: Record<string, unknown>;
  updatedAt?: string;
}

const POINT_PATCH_DROP_ALWAYS = new Set<string>([
  "_collection",
  "tenantId",
  "createdAt",
  "updatedAt",
  "isDeleted",
]);

const POINT_PATCH_DROP_WHEN_NULL = new Set<string>(["collection", "locale", "publishedAt"]);

export interface InvalidateLocalOpts {
  /**
   * The documents actually written. Lists and GraphQL bodies are ALWAYS evicted
   * (a List body embeds the written row, and any PATCH may touch a field its
   * sort or filter reads); `entryIds` only narrows the point tier so sibling
   * `findById` turbo hits survive a single-row write. Omit it to drop the whole
   * collection point tier (bulk/unknown write).
   */
  entryIds?: Iterable<string>;
  /**
   * Optional per-id field patches to merge lazily into already-resident
   * `pointL1` entries instead of evicting them. Only supplied for safe plain
   * updates (no hooks/encryption/relations/status-transition/nested objects).
   */
  entryPatches?: Record<string, PointEntryPatch>;
}

export interface ResponseCacheGetOptions {
  /**
   * Bounded SWR policy parsed from HTTP `Cache-Control`. Strict Read-After-Write
   * (disabled) stays the default when omitted.
   */
  stalePolicy?: StaleWindowPolicy;
  /** Convenience shorthand when a caller wants the default bounded stale window. */
  allowStale?: boolean;
}

/**
 * Fallback epoch scope for multi-collection or unparsed GraphQL queries.
 * Single-collection GraphQL queries are scoped by their canonical collection ID
 * so writes to unrelated collections never evict them.
 */
const GRAPHQL_CACHE_SCOPE = "__graphql__";

class ResponseCacheService {
  private localL1 = new Map<string, CachedResponseEntry>();
  /** Dedicated FIFO for `/:entryId` turbo keys — first set admits (if body then HIT). */
  private pointL1 = new Map<string, CachedResponseEntry>();
  /** Bounded FIFO retaining recently invalidated list/GraphQL bodies for opt-in SWR callers. */
  private staleL1 = new Map<string, CachedResponseEntry>();
  /** Single-flight set of `fullKey`s currently running background SWR refreshes. */
  private swrRevalidating = new Set<string>();
  /** Monotonic sequence to guarantee unique ETags on same-ms in-place point patches. */
  private pointPatchSeq = 0;
  /**
   * Admission filter (2-touch) for the point tier: an id must be seen twice before it
   * takes a slot.
   *
   * With 100k uniform random ids and 2000 slots, admitting on the first touch made every
   * cold read insert a full-body entry — `putEntry` + byte accounting + `enforceL1Capacity`
   * + `indexKey`, plus a second encoded buffer — that was evicted ~2000 reads later having
   * never been read once. That is pure overhead on the lane the competitive harness
   * measures (`findByIdRandom`), and it also churned genuinely hot entries out of the
   * tier. A first sighting now costs one Set insert; from the second sighting the entry is
   * cached as before. Generational nursery + mature rotation completely avoids iterator churn.
   */
  private pointAdmissionNursery = new Set<number>();
  private pointAdmissionMature = new Set<number>();
  /**
   * Capacity-gated 2-touch filter for the LIST tier with generational rotation.
   */
  private listAdmissionNursery = new Set<string>();
  private listAdmissionMature = new Set<string>();
  /** fullKey → classification, so FIFO eviction and surgical invalidation stay O(touched). */
  private l1Meta = new Map<
    string,
    { tenant: string; graphql: boolean; collection?: string; entryId?: string }
  >();
  private listIndex = new Map<string, Set<string>>();
  private entryIndex = new Map<string, Set<string>>();
  /** Secondary index: `${tenant}\0${collection}` → Set of entry keys (`${tenant}\0${collection}\0${id}`). Enables O(1) collection purges. */
  private collectionEntriesIndex = new Map<string, Set<string>>();
  private graphqlIndex = new Map<string, Set<string>>();
  /**
   * Tenants that have written a GraphQL body to shared L2. `invalidateLocal`
   * only bumps the synthetic GraphQL epoch when it can actually fence such a
   * body, so write-only workloads (no GraphQL readers) pay no extra cache write.
   */
  private graphqlL2Tenants = new Set<string>();
  /**
   * Exact byte usage per tier (entries ↔ L1 stores). Every insert/delete path
   * goes through `putEntry` / `removeEntry`, so the counters cannot drift:
   * a drifted counter means the byte budget is silently not enforced.
   *
   * Fixed 2026-09-22: the L2-refill paths (`get`/`getAsync`) inserted entries
   * without accounting, so a tier filled by refills reported ~0 bytes and grew
   * to the entry cap (2000 × body) unchecked by the byte budget; deletes
   * (`invalidate`, `invalidateAll`, index drops, TTL expiry) never decremented.
   * `getL1ByteStats()` exposes a recount for diagnostics/tests.
   */
  private l1Bytes = 0;
  private pointL1Bytes = 0;

  /**
   * The encoded buffer is a second copy of the body. Skip it when the tier
   * is already at its byte budget — the string is enough to serve the hit,
   * and a random id that is about to be evicted must not double its cost.
   */
  private maybeAttachBuffer(entry: CachedResponseEntry, pointReads: boolean): void {
    if (entry.buffer || !entry.body) return;
    const budget = this.l1ByteBudget(pointReads);
    const bytes = pointReads ? this.pointL1Bytes : this.l1Bytes;
    // ASCII JSON: byte length equals char length. Skip the encode when the
    // tier is already full; multibyte bodies are checked again after encode.
    if (bytes + entry.body.length > budget) return;
    const encoded = encodeUtf8Buffer(entry.body);
    if (!encoded || bytes + encoded.byteLength > budget) return;
    entry.buffer = encoded;
    this.addL1Bytes(pointReads, encoded.byteLength);
  }

  private addL1Bytes(pointReads: boolean, delta: number): void {
    if (pointReads) this.pointL1Bytes = Math.max(0, this.pointL1Bytes + delta);
    else this.l1Bytes = Math.max(0, this.l1Bytes + delta);
  }

  /**
   * True when this point-tier key may take a slot (second sighting). Generational
   * nursery + mature rotation with Smi hashing completely avoids string allocation
   * and eviction churn on cold sweeps.
   *
   * Measured 2026-10-26: accepting a first sighting while the tier had room looked
   * attractive for uniform random reads, but it lost 12 % on `findByIdRandom` and
   * ~17 % on `update` (whose response is also point-cached) — the insert/index cost
   * per cold miss outweighs the extra hits. Keep the two-touch gate.
   */
  private admitPointRead(key: string, tenantId?: string | null): boolean {
    const hash = hashKey31(key, tenantId);
    if (this.pointAdmissionMature.has(hash) || this.pointAdmissionNursery.has(hash)) {
      return true;
    }
    this.pointAdmissionNursery.add(hash);
    if (this.pointAdmissionNursery.size >= MAX_POINT_ADMISSION) {
      this.pointAdmissionMature = this.pointAdmissionNursery;
      this.pointAdmissionNursery = new Set<number>();
    }
    return false;
  }

  /**
   * True when this LIST-tier key may take a slot. Below capacity every key is
   * admitted (first touch caches — lists are re-read); at capacity the tier
   * switches to 2-touch admission so a flood of unique list URLs cannot churn
   * the store. Replacements of an already-admitted key always pass.
   */
  private admitListRead(fullKey: string, store: Map<string, CachedResponseEntry>): boolean {
    if (store.has(fullKey)) return true;
    const atCapacity = store.size >= MAX_L1_ENTRIES || this.l1Bytes >= this.l1ByteBudget(false);
    if (!atCapacity) return true;
    if (this.listAdmissionMature.has(fullKey) || this.listAdmissionNursery.has(fullKey)) {
      return true;
    }
    this.listAdmissionNursery.add(fullKey);
    if (this.listAdmissionNursery.size >= MAX_LIST_ADMISSION) {
      this.listAdmissionMature = this.listAdmissionNursery;
      this.listAdmissionNursery = new Set<string>();
    }
    return false;
  }

  /**
   * Insert-or-replace with byte accounting — the ONLY writer to the L1 stores.
   */
  private putEntry(
    store: Map<string, CachedResponseEntry>,
    fullKey: string,
    entry: CachedResponseEntry,
  ): void {
    const pointReads = store === this.pointL1;
    const replaced = store.get(fullKey);
    if (replaced) this.addL1Bytes(pointReads, -this.entryBytes(replaced));
    store.set(fullKey, entry);
    this.addL1Bytes(pointReads, this.entryBytes(entry));
  }

  /** Delete with byte accounting — the ONLY remover from the L1 stores. */
  private removeEntry(store: Map<string, CachedResponseEntry>, fullKey: string): boolean {
    const existing = store.get(fullKey);
    if (!existing) return false;
    store.delete(fullKey);
    this.addL1Bytes(store === this.pointL1, -this.entryBytes(existing));
    return true;
  }

  private storeForUserKey(userKey: string): Map<string, CachedResponseEntry> {
    return classifyTurboKey(userKey)?.entryId != null ? this.pointL1 : this.localL1;
  }

  private buildKey(key: string, tenantId?: string | null): string {
    return `${tenantId || "default"}${testWorkerSuffix()}:res:${key}`;
  }

  /** Epoch scope a classified key belongs to, or null when it is not fenced. */
  private generationScope(
    slot: { graphql: boolean; collection?: string; entryId?: string } | null,
  ): string | null {
    if (!slot || slot.entryId) return null;
    if (slot.collection) return slot.collection;
    return slot.graphql ? GRAPHQL_CACHE_SCOPE : null;
  }

  /**
   * True when a body refilled from shared L2 still belongs to the live
   * collection generation. Entries written before this fence existed carry no
   * `gen` and are accepted — they expire within the API TTL.
   */
  private generationMatches(
    entry: CachedResponseEntry,
    key: string,
    tenantId?: string | null,
  ): boolean {
    if (entry.gen === undefined) return true;
    const scope = this.generationScope(classifyTurboKey(key));
    if (scope === null) return true;
    return entry.gen === cacheService.getCollectionEpoch(scope, tenantId);
  }

  /**
   * L1 flavour of {@link generationMatches}. The scope is read from the index
   * meta written with the entry, so a list/GraphQL hit costs one `l1Meta` lookup
   * instead of re-parsing the key (no string slicing, no object allocation).
   *
   * Point reads carry no `gen` and return on the first property read, so the
   * point-hit path is unchanged.
   */
  private l1GenerationMatches(
    entry: CachedResponseEntry,
    fullKey: string,
    key: string,
    tenantId?: string | null,
  ): boolean {
    if (entry.gen === undefined) return true;
    const meta = this.l1Meta.get(fullKey);
    // Not indexed (a pre-fence entry, or a key the index never classified): fall
    // back to the key shape rather than silently skipping the fence. Never taken
    // by a body that was stamped through `set()`.
    if (!meta) return this.generationMatches(entry, key, tenantId);
    const scope = this.generationScope(meta);
    if (scope === null) return true;
    return entry.gen === cacheService.getCollectionEpoch(scope, tenantId);
  }

  /**
   * Drop a shared-L2 list body whose collection generation has moved on. The key
   * is absent from `listIndex`/`graphqlIndex` when admission rejected it or FIFO
   * eviction unindexed it, so `invalidateLocal` could not reach it — the read
   * epoch check is the only thing that can delete it.
   */
  private dropSupersededL2(key: string, tenantId?: string | null): void {
    void cacheService.delete(`res:${key}`, tenantId).catch(() => {});
  }

  private indexKey(
    fullKey: string,
    userKey: string,
    tenantId?: string | null,
    precomputedSlot?: ReturnType<typeof classifyTurboKey>,
  ): void {
    this.unindexKey(fullKey);
    const tenant = tenantId || "default";
    const slot = precomputedSlot !== undefined ? precomputedSlot : classifyTurboKey(userKey);
    if (!slot) return;
    const meta = {
      tenant,
      graphql: slot.graphql,
      collection: slot.collection,
      entryId: slot.entryId,
    };
    this.l1Meta.set(fullKey, meta);
    if (slot.graphql) {
      const gk = `${tenant}\0${slot.collection ?? GRAPHQL_CACHE_SCOPE}`;
      let set = this.graphqlIndex.get(gk);
      if (!set) {
        set = new Set();
        this.graphqlIndex.set(gk, set);
      }
      set.add(fullKey);
      return;
    }
    if (!slot.collection) return;
    if (slot.entryId) {
      const k = `${tenant}\0${slot.collection}\0${slot.entryId}`;
      let set = this.entryIndex.get(k);
      if (!set) {
        set = new Set();
        this.entryIndex.set(k, set);
      }
      set.add(fullKey);

      const colKey = `${tenant}\0${slot.collection}`;
      let colSet = this.collectionEntriesIndex.get(colKey);
      if (!colSet) {
        colSet = new Set();
        this.collectionEntriesIndex.set(colKey, colSet);
      }
      colSet.add(k);
      return;
    }
    const k = `${tenant}\0${slot.collection}`;
    let set = this.listIndex.get(k);
    if (!set) {
      set = new Set();
      this.listIndex.set(k, set);
    }
    set.add(fullKey);
  }

  private indexPointKey(
    fullKey: string,
    tenantId: string | null | undefined,
    collection: string,
    entryId: string,
  ): void {
    this.unindexKey(fullKey);
    const tenant = tenantId || "default";
    const meta = {
      tenant,
      graphql: false,
      collection,
      entryId,
    };
    this.l1Meta.set(fullKey, meta);
    const k = `${tenant}\0${collection}\0${entryId}`;
    let set = this.entryIndex.get(k);
    if (!set) {
      set = new Set();
      this.entryIndex.set(k, set);
    }
    set.add(fullKey);

    const colKey = `${tenant}\0${collection}`;
    let colSet = this.collectionEntriesIndex.get(colKey);
    if (!colSet) {
      colSet = new Set();
      this.collectionEntriesIndex.set(colKey, colSet);
    }
    colSet.add(k);
  }

  private unindexKey(fullKey: string): void {
    const meta = this.l1Meta.get(fullKey);
    if (!meta) return;
    this.l1Meta.delete(fullKey);
    if (meta.graphql) {
      const gk = `${meta.tenant}\0${meta.collection ?? GRAPHQL_CACHE_SCOPE}`;
      const set = this.graphqlIndex.get(gk);
      if (set) {
        set.delete(fullKey);
        if (set.size === 0) this.graphqlIndex.delete(gk);
      }
      return;
    }
    if (!meta.collection) return;
    if (meta.entryId) {
      const k = `${meta.tenant}\0${meta.collection}\0${meta.entryId}`;
      const set = this.entryIndex.get(k);
      if (set) {
        set.delete(fullKey);
        if (set.size === 0) {
          this.entryIndex.delete(k);
          const colKey = `${meta.tenant}\0${meta.collection}`;
          const colSet = this.collectionEntriesIndex.get(colKey);
          if (colSet) {
            colSet.delete(k);
            if (colSet.size === 0) this.collectionEntriesIndex.delete(colKey);
          }
        }
      }
      return;
    }
    const k = `${meta.tenant}\0${meta.collection}`;
    const set = this.listIndex.get(k);
    if (set) {
      set.delete(fullKey);
      if (set.size === 0) this.listIndex.delete(k);
    }
  }

  private dropIndexSet(index: Map<string, Set<string>>, key: string): void {
    const set = index.get(key);
    if (!set) return;
    index.delete(key);
    if (index === this.entryIndex) {
      const lastNull = key.lastIndexOf("\0");
      if (lastNull > 0) {
        const colKey = key.slice(0, lastNull);
        const colSet = this.collectionEntriesIndex.get(colKey);
        if (colSet) {
          colSet.delete(key);
          if (colSet.size === 0) this.collectionEntriesIndex.delete(colKey);
        }
      }
    }
    for (const fullKey of set) {
      this.removeEntry(this.localL1, fullKey);
      this.removeEntry(this.pointL1, fullKey);
      this.unindexKey(fullKey);
    }
  }

  private putStaleEntry(fullKey: string, entry: CachedResponseEntry): void {
    this.staleL1.delete(fullKey);
    this.staleL1.set(fullKey, {
      body: entry.body,
      etag: entry.etag,
      buffer: entry.buffer,
      byteLength: entry.byteLength,
      compressed: entry.compressed,
      expiresAt: entry.expiresAt,
      stale: true,
      invalidatedAt: entry.invalidatedAt ?? Date.now(),
    });
    while (this.staleL1.size > MAX_STALE_L1_ENTRIES) {
      const oldestKey = this.staleL1.keys().next().value;
      if (oldestKey === undefined) break;
      this.staleL1.delete(oldestKey);
    }
  }

  /** Acquire single-flight background SWR refresh slot for a cache key. */
  public tryAcquireSwrRefresh(key: string, tenantId?: string | null): boolean {
    const fullKey = this.buildKey(key, tenantId);
    if (this.swrRevalidating.has(fullKey)) return false;
    this.swrRevalidating.add(fullKey);
    return true;
  }

  /** Release single-flight background SWR refresh slot for a cache key. */
  public releaseSwrRefresh(key: string, tenantId?: string | null): void {
    const fullKey = this.buildKey(key, tenantId);
    this.swrRevalidating.delete(fullKey);
  }

  /**
   * Evict a list/GraphQL index set from L1 AND its shared-L2 copies. `get()`
   * refills L1 from `cacheService.getSync("res:<key>")`, so dropping L1 alone
   * resurrected the superseded list on the very next read. `cacheService.delete`
   * removes its own L1 synchronously; the remote L2 delete runs detached.
   *
   * Also snapshots valid L1 bodies into the bounded `staleL1` store so HTTP
   * callers that explicitly opt into `Cache-Control: stale-while-revalidate`
   * can receive stale responses without relaxing default Read-After-Write.
   */
  private evictListSet(
    index: Map<string, Set<string>>,
    key: string,
    tenantId: string | null | undefined,
  ): void {
    const set = index.get(key);
    if (!set) return;
    const marker = ":res:";
    const now = Date.now();
    for (const fullKey of set) {
      const resident = this.localL1.get(fullKey);
      if (resident && (typeof resident.expiresAt !== "number" || now <= resident.expiresAt)) {
        this.putStaleEntry(fullKey, { ...resident, invalidatedAt: now });
      }
      const at = fullKey.indexOf(marker);
      if (at < 0) continue;
      const userKey = fullKey.slice(at + marker.length);
      void cacheService.delete(`res:${userKey}`, tenantId).catch(() => {});
    }
    this.dropIndexSet(index, key);
  }

  /**
   * Bounded L1: evict oldest entries when the entry count OR the byte budget is
   * exceeded (FIFO — cheap and sufficient for a short-TTL cache; LRU ordering
   * would add per-access bookkeeping on the hottest sync path).
   *
   * The byte budget matters: entry counts alone do not bound memory, because a
   * `list?limit=100` body is ~50-100 KB. Measured 2026-09-21: 2000 entries of that
   * shape is ~200 MB live heap, which left the bench container at its committed
   * high-water mark (671 MB) long after `heapUsed` fell back to 207 MB.
   *
   * The counters are maintained exactly by `putEntry`/`removeEntry` on every
   * mutation path, so this loop trusts them and never re-derives the total from
   * the store. The previous code recounted whenever the counter exceeded the
   * budget; with exact counters that guard would fire on nearly every insert once
   * a tier sits at its ceiling — exactly when the cache is hottest. The O(n)
   * recount stays available as `getL1ByteStats()`, diagnostics-only.
   */
  private entryBytes(entry: CachedResponseEntry): number {
    // V8 stores the body as UTF-16 (2 bytes per code unit) and the lazily
    // encoded buffer is a second, byte-sized copy. Both are resident.
    let bytes = (entry.body?.length ?? 0) * 2 + (entry.buffer?.byteLength ?? 0);
    // Compression variants are resident copies too (the stash attaches up to
    // three) — not counting them let the L1 budget drift past its ceiling.
    if (entry.compressed) {
      const compressed = entry.compressed;
      for (const k in compressed) {
        if (Object.hasOwn(compressed, k)) bytes += compressed[k]?.byteLength ?? 0;
      }
    }
    return bytes;
  }

  private l1ByteBudget(pointReads: boolean): number {
    return l1BudgetEnvMb(pointReads) * 1024 * 1024;
  }

  /**
   * Diagnostics (never on a hot path): the maintained counters plus an exact
   * O(#entries) recount of both stores, so drift is observable instead of silent.
   */
  public getL1ByteStats(): {
    listEntries: number;
    pointEntries: number;
    listBytes: number;
    pointBytes: number;
    recountListBytes: number;
    recountPointBytes: number;
    listBudgetBytes: number;
    pointBudgetBytes: number;
  } {
    let recountListBytes = 0;
    for (const entry of this.localL1.values()) recountListBytes += this.entryBytes(entry);
    let recountPointBytes = 0;
    for (const entry of this.pointL1.values()) recountPointBytes += this.entryBytes(entry);
    return {
      listEntries: this.localL1.size,
      pointEntries: this.pointL1.size,
      listBytes: this.l1Bytes,
      pointBytes: this.pointL1Bytes,
      recountListBytes,
      recountPointBytes,
      listBudgetBytes: this.l1ByteBudget(false),
      pointBudgetBytes: this.l1ByteBudget(true),
    };
  }

  private enforceL1Capacity(store: Map<string, CachedResponseEntry>, max: number): void {
    const isPoint = store === this.pointL1;
    const budget = this.l1ByteBudget(isPoint);
    let bytes = isPoint ? this.pointL1Bytes : this.l1Bytes;

    // Runs AFTER the insert, so the bound is strict (the previous pre-insert
    // ordering overshot by one entry — up to 100 KB for a list body — and the
    // size check needed an `insertingNew` flag to avoid evicting a replacement).
    while (store.size > max || bytes > budget) {
      const oldestKey = store.keys().next().value;
      if (oldestKey === undefined) break;
      const evicted = store.get(oldestKey);
      store.delete(oldestKey);
      this.unindexKey(oldestKey);
      if (evicted) bytes -= this.entryBytes(evicted);
    }

    if (isPoint) this.pointL1Bytes = Math.max(0, bytes);
    else this.l1Bytes = Math.max(0, bytes);
  }

  /** True when the entry is missing or its TTL has elapsed. */
  private isExpired(entry: CachedResponseEntry | undefined): boolean {
    return !entry || (typeof entry.expiresAt === "number" && Date.now() > entry.expiresAt);
  }

  /**
   * Apply any deferred field patch stored on a resident `pointL1` entry before
   * serving it. Keeps `pointL1Bytes` accounting exact and evicts cleanly if the
   * stored body is not a standard `{ data: { ... } }` envelope.
   */
  private applyPendingPatchIfPresent(fullKey: string, entry: CachedResponseEntry): boolean {
    const patch = entry.pendingPatch;
    if (!patch) return true;
    try {
      const parsed = JSON.parse(entry.body) as {
        success?: unknown;
        data?: unknown;
      };
      if (
        !parsed ||
        typeof parsed !== "object" ||
        !parsed.data ||
        typeof parsed.data !== "object" ||
        Array.isArray(parsed.data)
      ) {
        this.removeEntry(this.pointL1, fullKey);
        this.unindexKey(fullKey);
        return false;
      }
      const row = parsed.data as Record<string, unknown>;
      for (const fieldKey of Object.keys(patch)) {
        const val = patch[fieldKey];
        if (val === undefined) continue;
        if (val === null && POINT_PATCH_DROP_WHEN_NULL.has(fieldKey)) {
          delete row[fieldKey];
        } else {
          row[fieldKey] = val;
        }
      }
      const beforeBytes = this.entryBytes(entry);
      entry.body = JSON.stringify(parsed);
      entry.buffer = undefined;
      entry.compressed = undefined;
      entry.byteLength = undefined;
      entry.pendingPatch = undefined;
      this.addL1Bytes(true, this.entryBytes(entry) - beforeBytes);
      return true;
    } catch {
      this.removeEntry(this.pointL1, fullKey);
      this.unindexKey(fullKey);
      return false;
    }
  }

  /**
   * Fast synchronous point-read L1 lookup, bypassing classifyTurboKey and L2 check.
   */
  public getPoint(key: string, tenantId?: string | null): CachedResponseEntry | null {
    const fullKey = this.buildKey(key, tenantId);
    const local = this.pointL1.get(fullKey);
    if (!local) return null;
    if (typeof local.expiresAt === "number" && Date.now() > local.expiresAt) {
      this.removeEntry(this.pointL1, fullKey);
      this.unindexKey(fullKey);
      return null;
    }
    if (!this.applyPendingPatchIfPresent(fullKey, local)) return null;
    this.maybeAttachBuffer(local, true);
    return local;
  }

  /**
   * Synchronous L1 lookup for pre-stringified API response.
   */
  public get(
    key: string,
    tenantId?: string | null,
    isPoint?: boolean,
    opts?: ResponseCacheGetOptions,
  ): CachedResponseEntry | null {
    const fullKey = this.buildKey(key, tenantId);
    // `localL1` and `pointL1` are strictly disjoint: when `isPoint` is omitted,
    // probe both maps directly so warm L1 hits skip `classifyTurboKey(key)`.
    let point: boolean;
    let store: Map<string, CachedResponseEntry>;
    let local: CachedResponseEntry | undefined;
    if (isPoint !== undefined) {
      point = isPoint;
      store = point ? this.pointL1 : this.localL1;
      local = store.get(fullKey);
    } else {
      local = this.localL1.get(fullKey);
      if (local !== undefined) {
        point = false;
        store = this.localL1;
      } else {
        local = this.pointL1.get(fullKey);
        if (local !== undefined) {
          point = true;
          store = this.pointL1;
        } else {
          point = classifyTurboKey(key)?.entryId != null;
          store = point ? this.pointL1 : this.localL1;
        }
      }
    }
    const stalePolicy = !point
      ? (opts?.stalePolicy ?? (opts?.allowStale ? DEFAULT_STALE_WINDOW_POLICY : null))
      : null;

    if (local) {
      if (typeof local.expiresAt === "number" && Date.now() > local.expiresAt) {
        this.removeEntry(store, fullKey);
        this.unindexKey(fullKey);
      } else if (point || this.l1GenerationMatches(local, fullKey, key, tenantId)) {
        if (point && local.pendingPatch && !this.applyPendingPatchIfPresent(fullKey, local)) {
          return null;
        }
        this.maybeAttachBuffer(local, point);
        return local;
      } else {
        // The body was stamped in a collection generation that has since moved
        // on — typically a write on another node, whose propagation updates this
        // process's epoch map but cannot drop this L1 slot. Snapshot for opt-in
        // SWR if enabled, drop + unindex from strict L1, then continue lookup:
        // the L2 path re-checks the same fence, so strict callers never get stale.
        if (stalePolicy?.enabled) {
          this.putStaleEntry(fullKey, { ...local, invalidatedAt: Date.now() });
        }
        this.removeEntry(store, fullKey);
        this.unindexKey(fullKey);
      }
    }

    // Point reads are never written to shared L2 (bounded FIFO localL1 only)
    if (point) return null;
    // Worker-isolated test requests keep their bodies in the worker-keyed L1 only.
    if (!testWorkerContext.getStore()) {
      const entry = cacheService.getSync<CachedResponseEntry>(`res:${key}`, tenantId);
      if (entry && !this.isExpired(entry) && this.generationMatches(entry, key, tenantId)) {
        if (!entry.buffer && entry.body) {
          const encoded = encodeUtf8Buffer(entry.body);
          if (encoded) entry.buffer = encoded;
        }
        this.staleL1.delete(fullKey);
        this.putEntry(store, fullKey, entry);
        // Index before enforcement: `enforceL1Capacity` unindexes every evicted
        // key, including this entry when it alone exceeds the tier budget.
        this.indexKey(fullKey, key, tenantId);
        this.enforceL1Capacity(store, MAX_L1_ENTRIES);
        return entry;
      }
      // A superseded body must not stay in L2 where a later read could refill it.
      if (entry) this.dropSupersededL2(key, tenantId);
    }

    if (stalePolicy?.enabled) {
      const stale = this.staleL1.get(fullKey);
      if (stale) {
        const ageMs = Date.now() - (stale.invalidatedAt ?? 0);
        if (!this.isExpired(stale) && shouldServeStale(ageMs, stalePolicy)) {
          this.maybeAttachBuffer(stale, false);
          return stale;
        }
        this.staleL1.delete(fullKey);
      }
    }
    return null;
  }

  /**
   * Asynchronous L2 + L1 lookup.
   */
  public async getAsync(
    key: string,
    tenantId?: string | null,
    opts?: ResponseCacheGetOptions,
  ): Promise<CachedResponseEntry | null> {
    const syncRes = this.get(key, tenantId, undefined, opts);
    if (syncRes) return syncRes;
    if (testWorkerContext.getStore()) return null;

    const entry = await cacheService.get<CachedResponseEntry>(`res:${key}`, tenantId);
    if (entry && !this.isExpired(entry) && this.generationMatches(entry, key, tenantId)) {
      if (!entry.buffer && entry.body) {
        const encoded = encodeUtf8Buffer(entry.body);
        if (encoded) entry.buffer = encoded;
      }
      const fullKey = this.buildKey(key, tenantId);
      const store = this.storeForUserKey(key);
      const max = store === this.pointL1 ? MAX_POINT_L1_ENTRIES : MAX_L1_ENTRIES;
      this.staleL1.delete(fullKey);
      this.putEntry(store, fullKey, entry);
      this.indexKey(fullKey, key, tenantId);
      this.enforceL1Capacity(store, max);
      return entry;
    }
    if (entry) this.dropSupersededL2(key, tenantId);
    return null;
  }

  /**
   * Cache pre-stringified response tuple with user scoping.
   */
  public set(
    key: string,
    entry: CachedResponseEntry,
    ttlMs: number = 300_000,
    tenantId?: string | null,
    opts?: { skipSharedL1?: boolean; tags?: string[]; preserveStale?: boolean; point?: boolean },
  ): void {
    const fullKey = this.buildKey(key, tenantId);
    // A caller that already knows the tier skips the `classifyTurboKey` scan.
    const slot = opts?.point === undefined ? classifyTurboKey(key) : null;
    const inferredPointRead = opts?.point ?? slot?.entryId != null;
    const store = inferredPointRead ? this.pointL1 : this.localL1;
    entry.expiresAt = Date.now() + ttlMs;
    // Stamp the generation the body was produced in. Point-reads never reach L2,
    // so only list/GraphQL bodies need the fence.
    if (!inferredPointRead) {
      const scope = this.generationScope(slot);
      if (scope) entry.gen = cacheService.getCollectionEpoch(scope, tenantId);
    }
    // An update to an ALREADY-LIVE entry (the variant stash, `response-compression-stash.ts`)
    // must not clear a concurrent write's staleness mark — that would serve a
    // superseded body as fresh. Insert paths (option absent) keep the reset contract.
    entry.stale = opts?.preserveStale === true ? (store.get(fullKey)?.stale ?? false) : false;

    const max = inferredPointRead ? MAX_POINT_L1_ENTRIES : MAX_L1_ENTRIES;
    // 🔎 Point-tier admission: a cold id must not buy a slot (see `pointAdmission`).
    // List-tier admission is capacity-gated (see `admitListRead`). The shared L2
    // write below still happens for callers that opted into it — only the L1 slot,
    // its indexing and its byte budget are gated.
    const admitted = inferredPointRead
      ? this.admitPointRead(key, tenantId)
      : this.admitListRead(fullKey, store);
    if (admitted) {
      if (opts?.preserveStale !== true) {
        this.staleL1.delete(fullKey);
        this.swrRevalidating.delete(fullKey);
      }
      this.putEntry(store, fullKey, entry);
      this.indexKey(fullKey, key, tenantId, slot ?? undefined);
      this.enforceL1Capacity(store, max);
    }

    // High-cardinality per-entry GETs stay in the bounded FIFO localL1 only —
    // writing them to the shared cache makes every write's collection
    // invalidation an O(#docs) scan. Infer skipSharedL1 from the key so
    // callers cannot forget; an explicit `skipSharedL1: false` opts back in.
    if (opts?.skipSharedL1 === true || (inferredPointRead && opts?.skipSharedL1 !== false)) return;
    // Worker-isolated test requests never share L2 (see `testWorkerSuffix`).
    if (testWorkerContext.getStore()) return;

    const ttlSec = Math.max(1, Math.ceil(ttlMs / 1000));
    const tags = opts?.tags ? [...opts.tags] : ["res:all"];
    if (slot && !slot.graphql && slot.collection) {
      const collectionTag = `collection:${slot.collection}`;
      const resTag = `res:${slot.collection}`;
      if (!tags.includes(collectionTag)) tags.push(collectionTag);
      if (!tags.includes(resTag)) tags.push(resTag);
    }
    if (slot?.graphql) {
      if (slot.collection) {
        tags.push(`res:graphql:${slot.collection}`);
      } else {
        tags.push("res:graphql");
        this.graphqlL2Tenants.add(tenantId || "default");
      }
    }
    const compressedToPersist = entry.compressed ? { ...entry.compressed } : undefined;
    void cacheService.set(
      `res:${key}`,
      {
        body: entry.body,
        etag: entry.etag,
        expiresAt: entry.expiresAt,
        ...(entry.gen !== undefined ? { gen: entry.gen } : {}),
        ...(compressedToPersist ? { compressed: compressedToPersist } : {}),
      },
      ttlSec,
      tenantId,
      undefined,
      tags,
    );
  }

  /**
   * Fast-path cache set dedicated to point reads (`findById` / `findPointWireStream`).
   * Bails immediately on cold / first-touch reads when the admission filter rejects,
   * avoiding key classification, tag creation, L2 serialization, and map churn.
   */
  public setPoint(
    key: string,
    entry: CachedResponseEntry,
    ttlMs: number = 300_000,
    tenantId?: string | null,
    meta?: { collection: string; entryId: string },
  ): void {
    if (!this.admitPointRead(key, tenantId)) return;

    const fullKey = this.buildKey(key, tenantId);
    entry.expiresAt = Date.now() + ttlMs;
    entry.stale = false;
    this.putEntry(this.pointL1, fullKey, entry);
    if (meta?.collection && meta?.entryId) {
      this.indexPointKey(fullKey, tenantId, meta.collection, meta.entryId);
    } else {
      this.indexKey(fullKey, key, tenantId);
    }
    this.enforceL1Capacity(this.pointL1, MAX_POINT_L1_ENTRIES);
  }

  /**
   * Zero-allocation cache set dedicated to point reads.
   * Avoids allocating an entry object wrapper when the admission filter rejects.
   */
  public setPointDirect(
    key: string,
    body: string,
    etag: string,
    ttlMs: number = 300_000,
    tenantId?: string | null,
    meta?: { collection: string; entryId: string },
    compressed?: Record<string, Uint8Array>,
    byteLength?: number,
    buffer?: Uint8Array,
  ): void {
    if (!this.admitPointRead(key, tenantId)) return;

    const fullKey = this.buildKey(key, tenantId);
    const entry: CachedResponseEntry = {
      body,
      etag,
      expiresAt: Date.now() + ttlMs,
      stale: false,
      ...(buffer ? { buffer } : {}),
      ...(compressed ? { compressed } : {}),
      ...(byteLength !== undefined ? { byteLength } : {}),
    };
    this.putEntry(this.pointL1, fullKey, entry);
    if (meta?.collection && meta?.entryId) {
      this.indexPointKey(fullKey, tenantId, meta.collection, meta.entryId);
    } else {
      this.indexKey(fullKey, key, tenantId);
    }
    this.enforceL1Capacity(this.pointL1, MAX_POINT_L1_ENTRIES);
  }

  /**
   * Invalidate response entries matching specific tags or keys.
   */
  public async invalidate(key: string, tenantId?: string | null): Promise<void> {
    const fullKey = this.buildKey(key, tenantId);
    this.removeEntry(this.localL1, fullKey);
    this.removeEntry(this.pointL1, fullKey);
    this.unindexKey(fullKey);
    await cacheService.delete(`res:${key}`, tenantId);
  }

  /**
   * Clear all response cache entries in L1 memory and purge L2 cacheService
   * entries — scoped to the given tenant only (multi-tenant isolation).
   */
  public async invalidateAll(tenantId?: string | null): Promise<void> {
    const tenant = tenantId || "default";
    const prefix = `${tenant}:`;
    for (const store of [this.localL1, this.pointL1]) {
      for (const k of Array.from(store.keys())) {
        if (k.startsWith(prefix)) {
          this.removeEntry(store, k);
          this.unindexKey(k);
        }
      }
    }
    await cacheService.clearByTags(["res:all", "res:graphql"], tenantId || undefined);
    await cacheService.clearByPattern("res:*", tenantId || undefined);
  }

  /**
   * Queue a lazy scalar/array field patch onto all resident full-document `pointL1`
   * keys for `id`. Returns `false` when the patch contains a nested plain object
   * that may deep-merge differently in SQL `json_patch`, letting `invalidateLocal`
   * fall back to eviction for strict byte-identity.
   */
  private tryQueuePointEntryPatch(
    id: string,
    indexedKeys: Set<string>,
    patchInfo: PointEntryPatch,
  ): boolean {
    const sanitized: Record<string, unknown> = {};
    let hasField = false;
    const rawPatch = patchInfo.patch;
    for (const k of Object.keys(rawPatch)) {
      if (POINT_PATCH_DROP_ALWAYS.has(k)) continue;
      const v = rawPatch[k];
      if (v === undefined) continue;
      if (v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date)) {
        return false;
      }
      sanitized[k] = v instanceof Date ? v.toISOString() : v;
      hasField = true;
    }

    const nextToken = patchInfo.updatedAt
      ? versionTokenString(patchInfo.updatedAt)
      : String(++this.pointPatchSeq);
    for (const fullKey of Array.from(indexedKeys)) {
      if (fullKey.includes("fields=") || fullKey.includes("populate=")) {
        this.removeEntry(this.pointL1, fullKey);
        this.unindexKey(fullKey);
        continue;
      }
      const cached = this.pointL1.get(fullKey);
      if (!cached) {
        this.unindexKey(fullKey);
        continue;
      }
      if (cached.buffer || cached.compressed || cached.byteLength !== undefined) {
        const beforeBytes = this.entryBytes(cached);
        cached.buffer = undefined;
        cached.compressed = undefined;
        cached.byteLength = undefined;
        this.addL1Bytes(true, this.entryBytes(cached) - beforeBytes);
      }
      if (hasField) {
        cached.pendingPatch = cached.pendingPatch
          ? Object.assign(cached.pendingPatch, sanitized)
          : { ...sanitized };
      }
      const candidateEtag = `"${id}-${nextToken}"`;
      cached.etag =
        candidateEtag === cached.etag
          ? `"${id}-${nextToken}-${++this.pointPatchSeq}"`
          : candidateEtag;
    }
    return true;
  }

  /**
   * Synchronous in-memory purge of cached response tuples for a collection.
   *
   * Every write evicts the collection's list and GraphQL bodies: a cached list
   * embeds the written row, and any PATCH can change a field the list sorts or
   * filters on (the caller cannot know which queries a field participates in).
   * Keeping lists warm for a "point" write is therefore only safe until someone
   * sorts by the field being written — the one cache state this service must
   * never serve. `entryIds` narrows the POINT tier only: the written documents
   * are dropped while sibling `findById` turbo hits stay warm; when `entryPatches`
   * is supplied for a safe plain update, already-resident `pointL1` entries are
   * lazily patched in place instead of evicted. Without `entryIds` the whole
   * collection point tier is dropped (bulk/unknown write).
   */
  public invalidateLocal(
    collectionName: string,
    tenantId?: string | null,
    opts?: InvalidateLocalOpts,
  ): void {
    const tenant = tenantId || "default";

    this.evictListSet(this.listIndex, `${tenant}\0${collectionName}`, tenantId);
    this.evictListSet(this.graphqlIndex, `${tenant}\0${collectionName}`, tenantId);
    this.evictListSet(this.graphqlIndex, `${tenant}\0${GRAPHQL_CACHE_SCOPE}`, tenantId);
    if (this.graphqlL2Tenants.has(tenant)) {
      cacheService.bumpCollectionEpoch(GRAPHQL_CACHE_SCOPE, tenantId);
    }

    if (opts?.entryIds) {
      for (const id of opts.entryIds) {
        const idxKey = `${tenant}\0${collectionName}\0${id}`;
        const patchInfo = opts.entryPatches?.[id];
        if (patchInfo) {
          const indexedKeys = this.entryIndex.get(idxKey);
          if (indexedKeys && indexedKeys.size > 0) {
            if (this.tryQueuePointEntryPatch(id, indexedKeys, patchInfo)) {
              continue;
            }
          }
        }
        this.dropIndexSet(this.entryIndex, idxKey);
      }
      return;
    }

    const colKey = `${tenant}\0${collectionName}`;
    const entryKeys = this.collectionEntriesIndex.get(colKey);
    if (entryKeys) {
      const keysToDrop = Array.from(entryKeys);
      for (const k of keysToDrop) {
        this.dropIndexSet(this.entryIndex, k);
      }
      this.collectionEntriesIndex.delete(colKey);
    }
  }

  /**
   * Invalidate response cache entries associated with a specific collection
   * mutation — scoped to the given tenant only.
   */
  public async invalidateCollection(
    collectionName: string,
    tenantId?: string | null,
    opts?: {
      debounceL2Ms?: number;
      entryIds?: Iterable<string>;
      entryPatches?: Record<string, PointEntryPatch>;
    },
  ): Promise<void> {
    cacheService.bumpCollectionEpoch(collectionName, tenantId);
    this.invalidateLocal(
      collectionName,
      tenantId,
      opts?.entryIds || opts?.entryPatches
        ? { entryIds: opts.entryIds, entryPatches: opts.entryPatches }
        : undefined,
    );
    const tags = [
      `res:${collectionName}`,
      `res:graphql:${collectionName}`,
      "res:graphql",
      `collection:${collectionName}`,
    ];
    if (opts?.debounceL2Ms && opts.debounceL2Ms > 0) {
      await cacheService.clearByTags(tags, tenantId || undefined, {
        debounceMs: opts.debounceL2Ms,
      });
    } else {
      await cacheService.clearByTags(tags, tenantId || undefined);
    }
  }

  /**
   * Clear local in-memory Map and purge L2 cacheService entries.
   */
  public async clearLocal(): Promise<void> {
    this.trimLocal();
    this.graphqlL2Tenants.clear();
    await cacheService.clearByPattern("res:*");
  }

  /**
   * Drop the in-memory tiers only — no L2 purge. The memory governor's last
   * resort when the live heap is over the cap: synchronous, so the caller can
   * measure the effect immediately, and Redis `SCAN`/`DEL` is the wrong cost
   * for a purely local memory action.
   */
  public trimLocal(): void {
    this.localL1.clear();
    this.pointL1.clear();
    this.staleL1.clear();
    this.swrRevalidating.clear();
    this.l1Bytes = 0;
    this.pointL1Bytes = 0;
    this.l1Meta.clear();
    this.listIndex.clear();
    this.entryIndex.clear();
    this.collectionEntriesIndex.clear();
    this.graphqlIndex.clear();
    this.pointAdmissionNursery.clear();
    this.pointAdmissionMature.clear();
    this.listAdmissionNursery.clear();
    this.listAdmissionMature.clear();
  }
}

const RESPONSE_CACHE_KEY = "__RESPONSE_CACHE_INSTANCE__";

export const responseCache: ResponseCacheService =
  (globalThis as any)[RESPONSE_CACHE_KEY] ||
  ((globalThis as any)[RESPONSE_CACHE_KEY] = new ResponseCacheService());
