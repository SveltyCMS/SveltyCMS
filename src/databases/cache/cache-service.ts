/**
 * @file src/databases/cache/cache-service.ts
 * @description High-performance hybrid L1/L2 caching service for SveltyCMS.
 *
 * Coordinates L1 (in-memory LRU) and L2 (Redis) caching layers with stampede protection,
 * negative Bloom caching, micro-batch write pipelines, and edge invalidation synchronization.
 *
 * ### Features:
 * - Sub-microsecond L1 LRU hits
 * - 2-Level namespace buckets for O(1) prefix invalidation
 * - Single-flight query coalescing and distributed NX/PX stampede locking
 * - Micro-batch Redis write pipelines
 * - Tenant-partitioned tag indexes
 */

import { logger } from "@utils/logger";
import { isTransientPlatformError } from "@utils/transient-error";
import { FastLRU, generateUUID, getGlobal, setGlobal } from "@utils/native-utils";
import { getHardwareProfile } from "@utils/hardware-profile";
import { CacheCategory, type CacheStats } from "./types";
import { buildCollectionCacheTags } from "../core/collection-name";
import { cacheMetrics } from "./cache-metrics";
import { CacheLockManager, LOCK_ERROR } from "./cache-locks";
import { NegativeCacheManager } from "./negative-cache";
import { RedisWriteBatcher, serializeL2Value, deserializeL2Value } from "./redis-pipeline";
import {
  PUBSUB_REDIS_CHANNEL,
  handleRemotePubSubMessage,
  registerPubSubRemoteTransport,
} from "@src/services/background/pub-sub";
import { lazyModule } from "@utils/lazy-module";

// Read once at module load so the L1-hit hot path pays a single boolean check
// instead of a process.env lookup (and zero clock syscalls when sampling is off).
const ENABLE_HOOK_TIMING = process.env.ENABLE_HOOK_TIMING === "1";

const loadDbModule = /* @__PURE__ */ lazyModule(() => import("@src/databases/db"));

const MB = 1024 * 1024;
const FALLBACK_L1_MAX_BYTES = 64 * MB;
const DEFAULT_L1_MAX_ENTRY_BYTES = 16 * MB;
const MAX_SIZE_WALK_NODES = 250_000;

function finitePositive(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * Resolve the shared L1 byte budget. Precedence:
 * 1. `CACHE_L1_MAX_BYTES` (explicit byte override)
 * 2. `SVELTY_L1_MAX_MB` (the documented memory-tier env knob)
 * 3. `HardwareProfile.l1CacheMb` (memory-tier derived)
 * 4. conservative fallback
 */
function resolveL1MaxBytes(): number {
  const byBytes = finitePositive(process.env.CACHE_L1_MAX_BYTES);
  if (byBytes > 0) return byBytes;
  const byMb = finitePositive(process.env.SVELTY_L1_MAX_MB);
  if (byMb > 0) return Math.round(byMb * MB);
  try {
    const profileMb = finitePositive(getHardwareProfile().l1CacheMb);
    if (profileMb > 0) return Math.round(profileMb * MB);
  } catch (err) {
    logger.debug("[cache-service] hardware profile unavailable for L1 budget", err);
  }
  return FALLBACK_L1_MAX_BYTES;
}

/**
 * Estimate retained bytes for any cache value without allocating a serialized
 * copy. Strings are exact UTF-16; structured values are walked with a visited
 * set (cycles/shared references are safe) and a bounded node/byte budget. If
 * the walk exceeds `capBytes` the caller receives `capBytes + 1`, which makes
 * an oversized entry fail the FastLRU `maxEntrySize` gate instead of being
 * undercounted and retained.
 */
function estimateEntryBytes(value: unknown, key: string, capBytes: number): number {
  let size = (typeof key === "string" ? key.length * 2 : 16) + 64;
  if (value === null || value === undefined) return size + 8;
  if (typeof value === "string") return size + value.length * 2 + 16;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return size + 16;
  }
  if (typeof value === "function" || typeof value === "symbol") return size + 32;

  // Hot path: serialized cache entries carry their payload in `body`. Sizing the
  // string + attached buffers/variants directly avoids allocating a WeakSet +
  // traversal stack on every API/response cache write.
  const record = value as Record<string, unknown>;
  const body = record.body;
  if (typeof body === "string") {
    size += 128 + body.length * 2 + 16;
    const buffer = record.buffer;
    if (buffer && typeof buffer === "object" && "byteLength" in buffer) {
      const bytes = Number((buffer as { byteLength?: unknown }).byteLength);
      if (Number.isFinite(bytes) && bytes > 0) size += bytes;
    }
    const compressed = record.compressed;
    if (compressed && typeof compressed === "object" && !Array.isArray(compressed)) {
      const variants = compressed as Record<string, unknown>;
      for (const keyName of Object.keys(variants)) {
        const variant = variants[keyName];
        if (variant && typeof variant === "object" && "byteLength" in variant) {
          const bytes = Number((variant as { byteLength?: unknown }).byteLength);
          if (Number.isFinite(bytes) && bytes > 0) size += bytes;
        }
      }
    }
    // Metadata allowance for headers/etag/expiry fields.
    size += 512;
    return size > capBytes ? capBytes + 1 : size;
  }

  const seen = new WeakSet<object>();
  const stack: unknown[] = [value];
  const nodeCap = Math.min(MAX_SIZE_WALK_NODES, Math.max(4096, Math.ceil(capBytes / 16)));
  let nodes = 0;

  while (stack.length > 0) {
    if (size > capBytes) return capBytes + 1;
    if (++nodes > nodeCap) return capBytes + 1;
    const current = stack.pop();
    if (current === null || current === undefined) {
      size += 8;
      continue;
    }
    const kind = typeof current;
    if (kind === "string") {
      size += (current as string).length * 2 + 16;
      continue;
    }
    if (kind === "number" || kind === "boolean" || kind === "bigint") {
      size += 16;
      continue;
    }
    if (kind === "function" || kind === "symbol") {
      size += 32;
      continue;
    }

    const obj = current as object;
    if (seen.has(obj)) {
      size += 8;
      continue;
    }
    seen.add(obj);

    if (obj instanceof ArrayBuffer) {
      size += obj.byteLength + 64;
      continue;
    }
    if (ArrayBuffer.isView(obj)) {
      size += obj.byteLength + 64;
      continue;
    }
    if (obj instanceof Date) {
      size += 64;
      continue;
    }
    if (Array.isArray(obj)) {
      size += 32 + obj.length * 8;
      if (size > capBytes) return capBytes + 1;
      for (let i = 0; i < obj.length; i++) stack.push(obj[i]);
      continue;
    }
    if (obj instanceof Map) {
      size += 32 + obj.size * 16;
      if (size > capBytes) return capBytes + 1;
      for (const [k, v] of obj) {
        stack.push(k);
        stack.push(v);
      }
      continue;
    }
    if (obj instanceof Set) {
      size += 32 + obj.size * 16;
      if (size > capBytes) return capBytes + 1;
      for (const v of obj) stack.push(v);
      continue;
    }

    size += 32;
    let keys: string[];
    try {
      keys = Object.keys(obj);
    } catch {
      return capBytes + 1;
    }
    size += keys.length * 16;
    if (size > capBytes) return capBytes + 1;
    const record = obj as Record<string, unknown>;
    for (let i = 0; i < keys.length; i++) {
      const property = keys[i];
      size += property.length * 2;
      if (size > capBytes) return capBytes + 1;
      let child: unknown;
      try {
        child = record[property];
      } catch {
        return capBytes + 1;
      }
      stack.push(child);
    }
  }

  return size > 0 ? size : 1;
}

export const API_CACHE_TTL_S = 300;
export const SESSION_CACHE_TTL_MS = 86400000;
export const USER_PERM_CACHE_TTL_MS = 3600000;
export const USER_PERM_CACHE_TTL_S = 3600;
export const USER_COUNT_CACHE_TTL_MS = 3600000;
export const USER_COUNT_CACHE_TTL_S = 3600;

// 🚀 ADAPTIVE TTL: Per-category TTL profiles for L1 cache.
export const CATEGORY_TTL_SECONDS: Record<string, number> = {
  schema: 3600, // 1 hour  — rarely changes between deploys
  setting: 1800, // 30 min  — config changes are deliberate
  theme: 1800, // 30 min
  session: 900, // 15 min  — security-sensitive
  system: 600, // 10 min
  collection: 300, // 5 min   — default
  widget: 300, // 5 min
  content: 120, // 2 min   — frequently stale
  entry: 60, // 1 min   — content changes often
  user: 300, // 5 min
  media: 300, // 5 min
  api: 30, // 30 sec  — API responses change fast
  auth: 300, // 5 min
  general: 300, // 5 min   — fallback
};

// 🚀 Hoisted zero-allocation options for L1 get and set hot paths.
const L1_GET_OPTS_DEFAULT = Object.freeze({ updateAgeOnGet: true, updateRecencyOnGet: true });
const L1_GET_OPTS_COLD = Object.freeze({ updateAgeOnGet: false, updateRecencyOnGet: false });
const L1_GET_OPTS_SYNC = Object.freeze({ updateAgeOnGet: false });

const CATEGORY_TTL_OPTS: Record<string, { ttl: number }> = Object.freeze(
  Object.fromEntries(
    Object.entries(CATEGORY_TTL_SECONDS).map(([k, sec]) => [k, Object.freeze({ ttl: sec * 1000 })]),
  ),
);

/** How long collection-generation epochs live in L1/L2 (weak ETag 304). */
export const COLLECTION_EPOCH_TTL_S = 7 * 24 * 3600;

function collectionEpochCacheKey(collection: string): string {
  return `col-epoch:${collection}`;
}

export interface FallbackInvalidationTransport {
  publish(payload: string): Promise<void>;
  close?(): Promise<void>;
}

export class CacheService {
  private l1: FastLRU<string, unknown>;
  private l2: any = null;
  private subscriber: any = null;
  private fallbackTransport: FallbackInvalidationTransport | null = null;
  private nodeId: string;
  private readonly INVALIDATION_CHANNEL = "svelty:cache:invalidation";

  // Reverse Tag Indexing
  private tagMap: Map<string, Set<string>> = new Map();
  private keyToTags: Map<string, Set<string>> = new Map();

  // 🚀 Lean 2-Level Namespace Bucket (replaces 8-level prefixMap)
  private prefixMap: Map<string, Set<string>> = new Map();
  private _isBulkClearing = false;

  // Subsystem Managers
  private locks = new CacheLockManager();
  private negative = new NegativeCacheManager();
  private batcher = new RedisWriteBatcher();

  private bootstrapping = false;
  private _cdnResolved = false;
  private _cdnActive = false;

  /** Collection write epochs for fencing race conditions between background warm and user writes. */
  private collectionEpochs = new Map<string, number>();

  /** Optional heap-snapshot escape hatch timer (must not keep HMR instances alive). */
  private heapSnapshotTimer: ReturnType<typeof setTimeout> | null = null;

  /** Coalesced L2 tag clears keyed by tenant bucket (`__wildcard__` or normalized tenant). */
  private pendingL2TagClears = new Map<
    string,
    {
      tenantId: string | null;
      tags: Set<string>;
      timer: ReturnType<typeof setTimeout>;
      flushPromise?: Promise<void>;
    }
  >();

  constructor() {
    // The L1 was bounded only by entry count (500k). A read-heavy workload on a
    // large collection caches ~one entry per distinct document, so the cache
    // could grow to hundreds of MB of heap before the count cap ever engaged —
    // pure runtime RAM with no ceiling. `maxSize` adds a hard byte budget derived
    // from the node's hardware profile (env override wins) so the L1's memory
    // footprint is bounded regardless of entry count; whichever cap (entries or
    // bytes) is hit first drives eviction. `sizeCalculation` walks structured
    // values with a bounded estimator so large objects are charged their real
    // approximate size instead of a flat 512-byte guess.
    const maxBytes = resolveL1MaxBytes();
    const configuredEntryCap =
      finitePositive(process.env.CACHE_L1_MAX_ENTRY_BYTES) || DEFAULT_L1_MAX_ENTRY_BYTES;
    // Never let a single entry exceed the whole byte budget: FastLRU evicts
    // existing entries before inserting, so an entry larger than maxSize would
    // otherwise pin the cache over budget.
    const maxEntryBytes = Math.min(configuredEntryCap, maxBytes);

    this.l1 = new FastLRU<string, unknown>({
      max: Number(process.env.CACHE_L1_MAX_ENTRIES) || 50000,
      maxSize: maxBytes,
      // A single value larger than this is not cached (a safe no-op in
      // lru-cache v11 — never throws) so one pathological entry can't evict the
      // whole L1. Clamped to maxSize above.
      maxEntrySize: maxEntryBytes,
      sizeCalculation: (value: unknown, key: string) => {
        try {
          return estimateEntryBytes(value, key, maxEntryBytes);
        } catch (err) {
          // A throwing getter/proxy must never break a cache write — reject the
          // entry from L1 instead of guessing a small size or throwing.
          logger.debug("[cache-service] L1 size estimation failed; rejecting entry", err);
          return maxEntryBytes + 1;
        }
      },
      ttl: 1000 * 60 * 5,
      dispose: (_value: unknown, key: string) => {
        if (!this._isBulkClearing) {
          cacheMetrics.recordEviction();
          this.cleanupTagsForKey(key);
          this.removeFromPrefixMap(key);
          this.negative.invalidate(key);
        }
      },
    });

    this.nodeId = generateUUID();

    // 🔍 Heap-leak triage: write a V8 heap snapshot after a delay when the
    // operator requests it via env. Benchmark-only escape hatch; no effect
    // unless HEAP_SNAPSHOT_PATH is set.
    if (process.env.HEAP_SNAPSHOT_PATH) {
      const afterMs = Number(process.env.HEAP_SNAPSHOT_AFTER_MS || 300000);
      const t = setTimeout(async () => {
        try {
          const { writeHeapSnapshot } = await import("node:v8");
          writeHeapSnapshot(process.env.HEAP_SNAPSHOT_PATH!);
          process.stderr.write(`[heap-snapshot] wrote ${process.env.HEAP_SNAPSHOT_PATH}\n`);
        } catch (e) {
          process.stderr.write(`[heap-snapshot] failed: ${String(e)}\n`);
        }
      }, afterMs);
      this.heapSnapshotTimer = t;
      if (typeof (t as unknown as { unref?: () => void })?.unref === "function") {
        (t as unknown as { unref: () => void }).unref();
      }
    }
  }

  // ── Tag & Prefix Management ─────────────────────────────────────────────

  private cleanupTagsForKey(key: string) {
    if (this._isBulkClearing || this.keyToTags.size === 0) return;
    const tags = this.keyToTags.get(key);
    if (tags) {
      for (const tag of tags) {
        const keySet = this.tagMap.get(tag);
        if (keySet) {
          keySet.delete(key);
          if (keySet.size === 0) this.tagMap.delete(tag);
        }
      }
      this.keyToTags.delete(key);
    }
  }

  private normalizeTenantId(tenantId?: string | null): string {
    if (tenantId === undefined || tenantId === null || tenantId === "") return "default";
    return String(tenantId);
  }

  private registerTagsForKey(fullKey: string, tags: string[], tenantId?: string | null): void {
    const len = tags.length;
    if (len === 0) return;
    let tagSet = this.keyToTags.get(fullKey);
    if (!tagSet) {
      tagSet = new Set<string>();
      this.keyToTags.set(fullKey, tagSet);
    }
    const prefix = `${this.normalizeTenantId(tenantId)}:`;
    for (let i = 0; i < len; i++) {
      const scoped = `${prefix}${tags[i]}`;
      let keys = this.tagMap.get(scoped);
      if (!keys) {
        keys = new Set<string>();
        this.tagMap.set(scoped, keys);
      }
      keys.add(fullKey);
      tagSet.add(scoped);
    }
  }

  /**
   * Extracts the 2-level namespace bucket for O(1) pattern clearing.
   * e.g. "tenant:default:collection:posts:1" -> "tenant:default:collection"
   * Flat keys (no third colon, e.g. "tenant:global:theme:x") bucket under the
   * tenant namespace — otherwise each becomes its own bucket and every
   * clearByPattern misses, falling back to a full L1 scan.
   */
  private getNamespaceBucketKey(key: string): string {
    const firstColon = key.indexOf(":");
    if (firstColon === -1) return key;
    const secondColon = key.indexOf(":", firstColon + 1);
    if (secondColon === -1) return key;
    const thirdColon = key.indexOf(":", secondColon + 1);
    if (thirdColon === -1) return key.slice(0, secondColon);
    return key.slice(0, thirdColon);
  }

  private addToPrefixMap(key: string) {
    const bucketKey = this.getNamespaceBucketKey(key);
    let bucket = this.prefixMap.get(bucketKey);
    if (!bucket) {
      bucket = new Set();
      this.prefixMap.set(bucketKey, bucket);
    }
    bucket.add(key);
  }

  private removeFromPrefixMap(key: string) {
    if (this._isBulkClearing) return;
    const bucketKey = this.getNamespaceBucketKey(key);
    const bucket = this.prefixMap.get(bucketKey);
    if (bucket) {
      bucket.delete(key);
      if (bucket.size === 0) this.prefixMap.delete(bucketKey);
    }
  }

  /**
   * Store a value in L1 and report whether it stayed resident. FastLRU silently
   * rejects entries larger than `maxEntrySize` (deleting any previous value), so
   * callers must only touch the prefix/tag indexes when this returns true.
   */
  private setL1(fullKey: string, value: unknown, ttlOpts?: { ttl?: number }): boolean {
    this.l1.set(fullKey, value, ttlOpts);
    return this.l1.has(fullKey);
  }

  /**
   * Evict TTL-expired entries, then LRU-oldest entries until the current entry
   * count and byte budgets hold. Synchronous and safe for the memory governor's
   * trim path; never touches L2.
   */
  public trimLocal(): void {
    // FastLRU purges TTL-expired entries lazily while iterating keys.
    const purge = this.l1.keys();
    while (!purge.next().done) {
      // Drain the iterator so expired entries are disposed.
    }

    const maxEntries = this.l1.max;
    const maxBytes = this.l1.maxSize;
    while (
      this.l1.size > 0 &&
      (this.l1.size > maxEntries || (maxBytes > 0 && this.l1.calculatedSize > maxBytes))
    ) {
      const oldest = this.l1.keys().next();
      if (oldest.done) break;
      this.l1.delete(oldest.value);
    }
  }

  // ── L2 Redis Lifecycle & Edge Sync ──────────────────────────────────────

  private isL2Ready(): boolean {
    return Boolean(this.l2 && this.l2.isOpen);
  }

  private logL2Failure(message: string, err: unknown): void {
    if (isTransientPlatformError(err)) {
      logger.debug(message, err);
    } else {
      logger.error(message, err);
    }
  }

  /**
   * Raw L2 Redis client (WAF rate limiters + security counters).
   * Returns null when Redis is not configured/connected.
   */
  getRedisClient() {
    return this.l2;
  }

  /**
   * Global per-tenant cache version — bumped by incrementGlobalVersion so
   * monitoring/health surfaces can detect cache-wide invalidations.
   */
  async getGlobalVersion(tenantId: string | null = "global"): Promise<number> {
    const key = `cms:${tenantId || "global"}:version`;
    const cached = await this.get<number>(key, tenantId);
    return cached || 1;
  }

  async incrementGlobalVersion(tenantId: string | null = "global"): Promise<number> {
    const key = `cms:${tenantId || "global"}:version`;
    // Atomic monotonic bump (INCRBY on L2, cooperative L1 otherwise) — the old
    // read + 1 + write lost concurrent bumps.
    const next = await this.increment(key, 1, tenantId);
    await this.publishInvalidation(key, tenantId);
    return next;
  }

  async initialize(config?: any) {
    if (config === true || !config) {
      const { loadPrivateConfig } = await loadDbModule();
      config = await loadPrivateConfig();
    }
    return this.initializeL2(config);
  }

  async reconfigure(config?: any) {
    if (config?.USE_REDIS) {
      await this.initializeL2(config);
    } else {
      await this.cleanup();
    }
    return true;
  }

  async initializeL2(config: any) {
    const { isBenchmarkRedisDisabled } = await import("@utils/benchmark-runtime");
    if (isBenchmarkRedisDisabled() || !config?.USE_REDIS) {
      await this.cleanup();
      return;
    }

    try {
      const { createClient } = await import("redis");
      const redisUrl = `redis://${config.REDIS_HOST}:${config.REDIS_PORT}`;
      const redisOptions: any = {
        url: redisUrl,
        password: config.REDIS_PASSWORD,
        socket: {
          connectTimeout: 5000,
          noDelay: true,
          keepAlive: 5000,
          reconnectStrategy: (retries: number) =>
            retries > 3 ? new Error("Redis connection failed") : 1000,
        },
        disableOfflineQueue: true,
      };

      // Tear down any previous clients first and clear the fields so concurrent
      // boot consumers (theme sync, behavioral cache, locks, batcher) never see
      // a non-null client whose `connect()` is still in flight.
      if (this.subscriber) {
        const previousSubscriber = this.subscriber;
        this.subscriber = null;
        await previousSubscriber.destroy().catch(() => {});
      }
      if (this.l2) {
        const previousL2 = this.l2;
        this.l2 = null;
        await previousL2.destroy().catch(() => {});
      }

      const client = createClient(redisOptions);
      client.on("error", (err: any) => logger.error("Redis L2 Error:", err.message));
      try {
        await client.connect();
      } catch (err: any) {
        logger.error("❌ L2 Cache Connection Failed", err?.message ?? String(err));
        try {
          client.destroy();
        } catch (destroyErr) {
          logger.debug("Redis L2 destroy after failed connect", destroyErr);
        }
        return;
      }
      // Publish only after a successful connect — `isL2Ready()` / getRedisClient()
      // must never observe an offline client.
      this.l2 = client;

      const subscriber = createClient(redisOptions);
      subscriber.on("error", (err: any) => logger.error("Redis Subscriber Error:", err.message));
      try {
        await subscriber.connect();
      } catch (err: any) {
        logger.error("❌ Redis Subscriber Failed", err?.message ?? String(err));
        try {
          subscriber.destroy();
        } catch (destroyErr) {
          logger.debug("Redis subscriber destroy after failed connect", destroyErr);
        }
        return;
      }
      this.subscriber = subscriber;

      await this.subscribeToInvalidations();
      logger.info("📡 L2 Cache (Redis) & Edge-Sync subscriber initialized");
    } catch (err) {
      logger.error("❌ L2 Cache Initialization Failed", err);
      await this.cleanup();
    }
  }

  async connectL2ForTest(l2Client: any, subscriberClient?: any): Promise<void> {
    await this.cleanup();
    this.l2 = l2Client;
    this.subscriber = subscriberClient ?? l2Client;
    await this.subscribeToInvalidations();
  }

  /**
   * Test-only: await the pending batched L2 writes so cross-instance assertions
   * are deterministic without fixed sleeps (the write batcher flushes on its own
   * interval, which under load made `L2 contract` assertions flaky).
   * Mirrors the flush `cleanup()` performs — without tearing the clients down.
   */
  async flushL2WritesForTest(): Promise<void> {
    await this.batcher.flush(this.l2);
  }

  /**
   * Register a secondary cross-node invalidation transport (such as PostgreSQL
   * `LISTEN`/`NOTIFY`) used when Redis L2 is unavailable. Pass `null` on shutdown.
   */
  public registerFallbackInvalidationTransport(
    transport: FallbackInvalidationTransport | null,
  ): void {
    this.fallbackTransport = transport;
  }

  /**
   * Process a serialized invalidation / collection-epoch payload arriving from
   * either Redis Pub/Sub or the PostgreSQL LISTEN fallback channel.
   */
  public handleInvalidationPayload(message: string): void {
    try {
      const { pattern, tags, tenantId, nodeId, collectionEpoch } = JSON.parse(message);
      if (nodeId === this.nodeId) return;
      // Epoch propagation (M2 residual): `bumpCollectionEpoch` persists the
      // new value to L2, but a peer only hydrates it through `getSync` (L1),
      // so it would keep serving list/GraphQL bodies stamped with its old
      // local epoch until TTL. Apply the published value to the local map
      // (monotonic — never regress on an out-of-order message).
      if (collectionEpoch && typeof collectionEpoch === "object") {
        const {
          collection,
          tenantId: epochTenantId,
          value,
        } = collectionEpoch as {
          collection?: unknown;
          tenantId?: unknown;
          value?: unknown;
        };
        if (
          typeof collection === "string" &&
          collection.length > 0 &&
          typeof value === "number" &&
          Number.isFinite(value)
        ) {
          const key = `${this.normalizeTenantId(
            typeof epochTenantId === "string" ? epochTenantId : null,
          )}:${collection}`;
          const current = this.collectionEpochs.get(key) ?? 0;
          if (value > current) this.collectionEpochs.set(key, value);
        }
      }
      if (Array.isArray(tags) && tags.length > 0) {
        this.negative.invalidateByTags(tags);
        this.clearLocalL1ByTags(tags, tenantId);
      }
      if (pattern) this.clearLocalL1ByPattern(pattern, tenantId);
    } catch (err) {
      logger.error("[CacheSync] Failed to process invalidation message:", err);
    }
  }

  private async subscribeToInvalidations() {
    if (!this.subscriber || !this.subscriber.isOpen) return;
    try {
      await this.subscriber.subscribe(this.INVALIDATION_CHANNEL, (message: string) => {
        this.handleInvalidationPayload(message);
      });
      await this.subscriber.subscribe(PUBSUB_REDIS_CHANNEL, (message: string) => {
        handleRemotePubSubMessage(message);
      });
      registerPubSubRemoteTransport((payload) => {
        if (this.isL2Ready()) {
          return this.l2.publish(PUBSUB_REDIS_CHANNEL, payload);
        }
      });
    } catch (err) {
      logger.error("[CacheSync] Failed to subscribe to invalidation channel:", err);
    }
  }

  /**
   * Publish a collection epoch bump to peer nodes on the invalidation channel.
   *
   * Kept separate from `publishInvalidation` on purpose: the epoch message must
   * not carry a `pattern`/`tags` payload, or peers would treat it as a CDN/L1
   * purge (`publishInvalidation(null, …)` purges everything on the CDN).
   * Fire-and-forget: a failed publish only leaves the peer on the L2-hydrated
   * value, never blocks the write path.
   */
  public async publishCollectionEpoch(
    collection: string,
    tenantId: string | null | undefined,
    value: number,
  ): Promise<void> {
    const l2Ready = this.isL2Ready();
    if (!l2Ready && !this.fallbackTransport) return;
    try {
      const message = JSON.stringify({
        pattern: null,
        tenantId: this.normalizeTenantId(tenantId),
        nodeId: this.nodeId,
        timestamp: Date.now(),
        collectionEpoch: {
          collection,
          tenantId: this.normalizeTenantId(tenantId),
          value,
        },
      });
      if (l2Ready) {
        await this.l2.publish(this.INVALIDATION_CHANNEL, message);
      } else if (this.fallbackTransport) {
        await this.fallbackTransport.publish(message);
      }
    } catch (err) {
      this.logL2Failure("[CacheSync] Failed to publish collection epoch:", err);
    }
  }

  public async publishInvalidation(
    pattern: string | null,
    tenantId: string | null = "*",
    tags?: string[],
  ) {
    const l2Ready = this.isL2Ready();
    if (!l2Ready && !this.fallbackTransport) {
      this.triggerCdnPurge(pattern, tags);
      return;
    }
    try {
      const message = JSON.stringify({
        pattern,
        tags,
        tenantId,
        nodeId: this.nodeId,
        timestamp: Date.now(),
      });
      if (l2Ready) {
        await this.l2.publish(this.INVALIDATION_CHANNEL, message);
      } else if (this.fallbackTransport) {
        await this.fallbackTransport.publish(message);
      }
      this.triggerCdnPurge(pattern, tags);
    } catch (err) {
      this.logL2Failure("[CacheSync] Failed to publish invalidation:", err);
    }
  }

  private async triggerCdnPurge(pattern: string | null, tags?: string[]) {
    if (this._cdnResolved && !this._cdnActive) return;
    try {
      if (!this._cdnResolved) {
        const { CdnService: CdnSvc } = await import("@src/services/cdn/cdn-service");
        const cdnInst = await CdnSvc.getInstance();
        this._cdnActive = (cdnInst as any).active === true;
        this._cdnResolved = true;
        if (!this._cdnActive) return;
      }
      const { CdnService } = await import("@src/services/cdn/cdn-service");
      const cdn = await CdnService.getInstance();
      if (tags && tags.length > 0) {
        const expanded = new Set<string>(tags);
        for (const tag of tags) {
          if (tag.startsWith("collection:")) expanded.add(`c:${tag.slice("collection:".length)}`);
          else if (tag.startsWith("doc:")) {
            const lastColon = tag.lastIndexOf(":");
            if (lastColon > 4) expanded.add(`e:${tag.slice(lastColon + 1)}`);
          }
        }
        await cdn.purge({ tags: Array.from(expanded) });
      } else if (pattern) await cdn.purge({ everything: true });
    } catch (err) {
      this._cdnResolved = true;
      this._cdnActive = false;
      logger.trace("[CacheSync] CDN purge skipped or failed:", err);
    }
  }

  // ── Core Read Operations ────────────────────────────────────────────────

  setBootstrapping(val: boolean) {
    this.bootstrapping = val;
  }

  isBootstrapping(): boolean {
    return this.bootstrapping;
  }

  public generateKey(key: string, tenantId?: string | null): string {
    return this.buildKey(key, tenantId);
  }

  private buildKey(key: string, tenantId?: string | null): string {
    if (key.charCodeAt(0) === 116 && key.charCodeAt(6) === 58 && key.startsWith("tenant:")) {
      return key;
    }
    if (!tenantId || tenantId === "default") {
      return "tenant:default:" + key;
    }
    return "tenant:" + tenantId + ":" + key;
  }

  public isNegativeHit(key: string, tenantId?: string | null): boolean {
    const fullKey = this.generateKey(key, tenantId);
    return this.negative.isNegativeHit(fullKey);
  }

  public recordMiss(key: string, tenantId?: string | null, tags?: readonly string[]) {
    const fullKey = this.generateKey(key, tenantId);
    this.negative.recordMiss(fullKey, tags);
    if (this.locks.hasActiveLock(fullKey)) {
      this.locks.releaseLock(this.l2, fullKey).catch(() => {});
    }
  }

  getSync<T>(key: string, tenantId?: string | null): T | null {
    const fullKey = this.generateKey(key, tenantId);
    const start = ENABLE_HOOK_TIMING ? performance.now() : 0;
    const l1Value = this.l1.get(fullKey, L1_GET_OPTS_SYNC);
    if (l1Value !== undefined) {
      cacheMetrics.recordHit(fullKey, CacheCategory.GENERAL, tenantId, 0, "l1");
      if (ENABLE_HOOK_TIMING) cacheMetrics.recordLatency(performance.now() - start);
      return l1Value as T;
    }
    return null;
  }

  async get<T = unknown>(
    key: string,
    tenantId?: string | null,
    _category?: CacheCategory,
  ): Promise<T | null | undefined> {
    const fullKey = this.generateKey(key, tenantId);

    // 1. Fast Path: L1 Cache Hit (Sync)
    // For single random docs (ENTRY) accessed uniformly at random over 100k rows,
    // "peek" without promoting recency or refreshing the TTL so random point reads
    // can't evict hot collection lists. Query/list results (CONTENT) are high-traffic
    // pages and must be promoted + kept warm on every hit.
    const l1Start = ENABLE_HOOK_TIMING ? performance.now() : 0;
    const coldCategory = _category === CacheCategory.ENTRY;
    const l1Value = this.l1.get(fullKey, coldCategory ? L1_GET_OPTS_COLD : L1_GET_OPTS_DEFAULT);
    if (l1Value !== undefined) {
      cacheMetrics.recordHit(fullKey, _category || CacheCategory.GENERAL, tenantId, 0, "l1");
      if (ENABLE_HOOK_TIMING) cacheMetrics.recordLatency(performance.now() - l1Start);
      return l1Value as T;
    }

    // 2. Negative Cache Hit
    if (this.negative.isNegativeHit(fullKey)) {
      cacheMetrics.recordHit(fullKey, _category || CacheCategory.GENERAL, tenantId, 0);
      return null;
    }

    // 3. Single-flight Coalescing
    return this.locks.coalesce(fullKey, async () => {
      let lockOwner: string | null = null;
      if (this.isL2Ready()) {
        try {
          const start = performance.now();
          const l2Value = await this.l2.get(fullKey);
          if (l2Value) {
            const parsed = deserializeL2Value(l2Value);
            const responseTime = performance.now() - start;
            cacheMetrics.recordLatency(responseTime);
            if (this.setL1(fullKey, parsed)) {
              // Keep the namespace bucket index consistent with L1 so pattern
              // clears don't silently miss L2-hydrated entries (and fall back to
              // a full L1 scan).
              this.addToPrefixMap(fullKey);
            }
            cacheMetrics.recordHit(
              fullKey,
              _category || CacheCategory.GENERAL,
              tenantId,
              responseTime,
              "l2",
            );
            return parsed as T;
          }
        } catch (err) {
          this.logL2Failure(`L2 Cache Get Failure: ${fullKey}`, err);
        }
      }

      cacheMetrics.recordMiss(fullKey, _category || CacheCategory.GENERAL, tenantId);

      // 4. Distributed Stampede Lock Coordination
      if (this.isL2Ready()) {
        lockOwner = await this.locks.acquireLock(this.l2, fullKey, 500);
        if (lockOwner === LOCK_ERROR) {
          // 🔴 FIX 6: L2 error, not a held lock. There is no winner populating the
          // key — polling waitForCache would just burn 1000ms against a dead Redis
          // and still return undefined. Fail open immediately (caller recomputes).
          return undefined;
        }
        if (!lockOwner) {
          await this.locks.waitForCache(
            this.l1,
            this.l2,
            fullKey,
            1000,
            deserializeL2Value,
            (k) => {
              if (this.l1.has(k)) this.addToPrefixMap(k);
            },
          );
          const recheckVal = this.l1.get(fullKey);
          if (recheckVal !== undefined) return recheckVal as T;
        }
      }

      return undefined;
    });
  }

  getCollectionEpoch(collection: string, tenantId?: string | null): number {
    const key = `${this.normalizeTenantId(tenantId)}:${collection}`;
    const local = this.collectionEpochs.get(key);
    if (local !== undefined) return local;
    const persisted = this.getSync<number>(collectionEpochCacheKey(collection), tenantId);
    const epoch = typeof persisted === "number" && persisted > 0 ? persisted : 0;
    this.collectionEpochs.set(key, epoch);
    return epoch;
  }

  bumpCollectionEpoch(collection: string, tenantId?: string | null): number {
    const key = `${this.normalizeTenantId(tenantId)}:${collection}`;
    const next = this.getCollectionEpoch(collection, tenantId) + 1;
    this.collectionEpochs.set(key, next);
    // Sync L1 + fire-and-forget L2 so other processes can hydrate on miss.
    // Untagged so invalidateCollection's collection-tag clear cannot drop the epoch.
    void this.set(
      collectionEpochCacheKey(collection),
      next,
      COLLECTION_EPOCH_TTL_S,
      tenantId,
      CacheCategory.COLLECTION,
    );
    // ...and push it to peers now: their local map is process memory, so a pure
    // L2 persist is invisible to `getCollectionEpoch` until they reload the key
    // (which `getSync` never does). This is what fences a peer's list/GraphQL
    // body at refill time instead of leaving it stale until TTL.
    void this.publishCollectionEpoch(collection, tenantId, next);
    return next;
  }

  async coalesceQuery<T>(key: string, queryFn: () => Promise<T>): Promise<T> {
    return this.locks.coalesce(key, queryFn);
  }

  async getMany<T>(keys: string[], tenantId?: string | null): Promise<(T | null)[]> {
    const count = keys.length;
    if (count === 0) return [];
    const fullKeys = keys.map((k) => this.generateKey(k, tenantId));
    const results: (T | null)[] = Array.from({ length: count }, () => null);
    const missingIndices: number[] = [];
    const missingKeys: string[] = [];

    for (let i = 0; i < count; i++) {
      const l1Value = this.l1.get(fullKeys[i]);
      if (l1Value !== undefined) {
        results[i] = l1Value as T;
        cacheMetrics.recordHit(fullKeys[i], CacheCategory.GENERAL, tenantId, 0, "l1");
      } else {
        missingIndices.push(i);
        missingKeys.push(fullKeys[i]);
        results[i] = null;
      }
    }

    if (missingKeys.length === 0 || !this.isL2Ready()) return results;

    const start = performance.now();
    try {
      const l2Values = await this.l2.mGet(missingKeys);
      for (let i = 0; i < l2Values.length; i++) {
        const val = l2Values[i];
        if (val) {
          const parsed = deserializeL2Value(val);
          results[missingIndices[i]] = parsed as T;
          if (this.setL1(missingKeys[i], parsed)) {
            this.addToPrefixMap(missingKeys[i]);
          }
          cacheMetrics.recordHit(missingKeys[i], CacheCategory.GENERAL, tenantId, undefined, "l2");
        } else {
          cacheMetrics.recordMiss(missingKeys[i], CacheCategory.GENERAL, tenantId);
        }
      }
      cacheMetrics.recordLatency(performance.now() - start);
    } catch (err) {
      this.logL2Failure("[CacheService] L2 mGet Failure:", err);
    }

    return results;
  }

  // ── Core Write Operations ───────────────────────────────────────────────

  async set<T = unknown>(
    key: string,
    value: T,
    ttl = 0,
    tenantId?: string | null,
    _category = CacheCategory.GENERAL,
    tags: string[] = [],
  ): Promise<void> {
    const fullKey = this.generateKey(key, tenantId);
    const effectiveTTL =
      ttl > 0 ? ttl : (CATEGORY_TTL_SECONDS[_category] ?? CATEGORY_TTL_SECONDS.general ?? 300);
    const ttlOpts =
      ttl > 0 ? { ttl: ttl * 1000 } : (CATEGORY_TTL_OPTS[_category] ?? CATEGORY_TTL_OPTS.general);

    const stored = this.setL1(fullKey, value, ttlOpts);
    this.negative.invalidate(fullKey);
    cacheMetrics.recordSet(fullKey, _category, effectiveTTL, tenantId);

    if (stored) {
      this.addToPrefixMap(fullKey);
      if (tags.length > 0) {
        this.registerTagsForKey(fullKey, tags, tenantId);
      }
    }

    if (this.isL2Ready()) {
      try {
        const valStr = serializeL2Value(value);
        const tagPrefix = `${this.normalizeTenantId(tenantId)}:`;
        await this.batcher.bufferWrite(this.l2, {
          key: fullKey,
          val: valStr,
          ttl: effectiveTTL,
          tags,
          tagPrefix,
        });
      } catch (err) {
        this.logL2Failure(`L2 Cache Set Failure: ${fullKey}`, err);
      }
    }

    if (this.locks.hasActiveLock(fullKey)) {
      this.locks.releaseLock(this.l2, fullKey).catch(() => {});
    }
  }

  setSync<T = unknown>(
    key: string,
    value: T,
    ttl = 0,
    tenantId?: string | null,
    _category = CacheCategory.GENERAL,
    tags: string[] = [],
  ): void {
    const fullKey = this.generateKey(key, tenantId);
    const ttlOpts =
      ttl > 0 ? { ttl: ttl * 1000 } : (CATEGORY_TTL_OPTS[_category] ?? CATEGORY_TTL_OPTS.general);

    const stored = this.setL1(fullKey, value, ttlOpts);
    this.negative.invalidate(fullKey);
    if (stored) {
      this.addToPrefixMap(fullKey);
      if (tags.length > 0) {
        this.registerTagsForKey(fullKey, tags, tenantId);
      }
    }
  }

  /**
   * 🔴 FIX 5: Atomic increment for version counters.
   *
   * The previous RMW in cache-module.ts (`get` → +1 → `set`) was not atomic — two concurrent
   * mutation requests could read the same version and both write N+1, causing lost version bumps
   * and stale-content delivery (v>N + collection invalidation is the only signal that forces a
   * cache refresh). This performs a genuinely atomic `INCRBY` on L2 when Redis is available;
   * where Redis is unavailable a serialized cooperative counter on L1 is used so the version
   * still never goes backwards under a single-process deployment.
   */
  async increment(
    key: string,
    delta = 1,
    tenantId?: string | null,
    _category = CacheCategory.GENERAL,
  ): Promise<number> {
    const fullKey = this.generateKey(key, tenantId);

    if (this.isL2Ready()) {
      try {
        // Atomic on the server: INCRBY is a single command, no read-modify-write race.
        const next = await this.l2.incrBy(fullKey, delta);
        // Keep L1 coherent with L2 (version scans read via get()).
        if (this.setL1(fullKey, next, { ttl: (CATEGORY_TTL_SECONDS[_category] ?? 300) * 1000 })) {
          this.addToPrefixMap(fullKey);
        }
        cacheMetrics.recordHit(fullKey, _category, tenantId);
        return next as number;
      } catch (err) {
        this.logL2Failure(`[CacheService] L2 increment failure for ${fullKey}`, err);
        // fall through to L1 cooperative counter so a Redis blip doesn't lose the bump
      }
    }

    // L1 increment: get + set on the same synchronous tick is already atomic in
    // single-process JavaScript (no await between read and write), so a shared
    // `_coopCounters` map is unnecessary bookkeeping that only leaks keys.
    const current = (this.l1.get(fullKey) as number) || 0;
    const next = current + delta;
    if (this.setL1(fullKey, next, { ttl: (CATEGORY_TTL_SECONDS[_category] ?? 300) * 1000 })) {
      this.addToPrefixMap(fullKey);
    }
    return next;
  }

  /**
   * Check whether callers may rely on atomic increment (deterministic for tests).
   */
  isIncrementAtomic(): boolean {
    return this.isL2Ready();
  }

  async setMany(
    entries: { key: string; value: unknown; ttl?: number; tags?: string[] }[],
    tenantId?: string | null,
    category = CacheCategory.GENERAL,
  ): Promise<void> {
    const l2Ready = this.isL2Ready();
    const tagPrefix = `${this.normalizeTenantId(tenantId)}:`;
    for (const entry of entries) {
      this.setSync(entry.key, entry.value, entry.ttl, tenantId, category, entry.tags);
      if (l2Ready) {
        const fullKey = this.generateKey(entry.key, tenantId);
        const effectiveTTL =
          (entry.ttl ?? 0) > 0
            ? entry.ttl!
            : (CATEGORY_TTL_SECONDS[category] ?? CATEGORY_TTL_SECONDS.general ?? 300);
        await this.batcher.bufferWrite(this.l2, {
          key: fullKey,
          val: serializeL2Value(entry.value),
          ttl: effectiveTTL,
          tags: entry.tags || [],
          tagPrefix,
        });
      }
    }
  }

  // ── SWR (Stale-While-Revalidate) ─────────────────────────────────────────

  async getOrSet<T>(
    key: string,
    fetchFn: () => Promise<T>,
    ttl?: number,
    tenantId?: string | null,
    category?: CacheCategory,
    tags: string[] = [],
  ): Promise<T> {
    const cached = await this.get<T>(key, tenantId, category);
    if (cached !== undefined && cached !== null) return cached;

    return this.locks.coalesce(`fetch:${this.generateKey(key, tenantId)}`, async () => {
      const data = await fetchFn();
      if (data !== undefined && data !== null) {
        await this.set(key, data, ttl, tenantId, category, tags);
      } else {
        this.recordMiss(key, tenantId);
      }
      return data;
    });
  }

  /**
   * Persist an SWR entry to L2 **with its tag index**.
   *
   * Queuing through the write batcher is what makes the L2 copy invalidatable:
   * `clearByTags()` resolves victims via `tag:<tenant>:<tag>` → member keys.
   * Writing the value with a bare `l2.set` (what this replaced) left the L2 copy
   * invisible to every tag clear, so a mutation dropped L1 only, the next read
   * rehydrated the stale list from L2 and served it for the whole SWR window —
   * "the row is missing from the list until the cache expires".
   */
  private writeSwrEntryToL2(
    fullKey: string,
    entry: unknown,
    tags: string[],
    tenantId: string | null | undefined,
    ttlSeconds: number,
  ): void {
    if (!this.isL2Ready()) return;
    const tagPrefix = `${this.normalizeTenantId(tenantId)}:`;
    void this.batcher
      .bufferWrite(this.l2, {
        key: fullKey,
        val: JSON.stringify(entry),
        ttl: ttlSeconds,
        tags,
        tagPrefix,
      })
      .catch((err: unknown) => this.logL2Failure(`L2 SWR Set Failure: ${fullKey}`, err));
  }

  async getOrSetSWR<T>(
    key: string,
    fetchFn: () => Promise<T>,
    ttl = 60_000,
    staleTtl = 300_000,
    tenantId?: string | null,
    _category = CacheCategory.GENERAL,
    tags: string[] = [],
  ): Promise<T> {
    const fullKey = this.generateKey(key, tenantId);
    // One unit for both the L2 value TTL and its tag-set TTL: if the tag set
    // expired before the value, the tail of the stale window would be
    // un-invalidatable again.
    const l2TtlSeconds = Math.max(1, Math.ceil(staleTtl / 1000));
    let cachedEntry = this.l1.get(fullKey);

    // L2 Read-through for SWR
    if (!cachedEntry && this.isL2Ready()) {
      try {
        const l2Val = await this.l2.get(fullKey);
        if (l2Val) {
          cachedEntry = typeof l2Val === "string" ? JSON.parse(l2Val) : l2Val;
          if (this.setL1(fullKey, cachedEntry, { ttl: staleTtl * 2 })) {
            // A hydrated body must join the SAME tag index as a fetched one, else
            // `clearByTags` resolves no victim for this key and `clearLocalL1ByTags`
            // leaves the pre-write body in L1 for the whole SWR window. Cost is the
            // tag array we already hold: O(tags) map hits, no await, no serialization.
            if (tags.length > 0) this.registerTagsForKey(fullKey, tags, tenantId);
          }
        }
      } catch (error) {
        logger.debug("[cache-service] suppressed error", error);
      }
    }

    const isSwrEntry = (e: unknown): e is { value: unknown; storedAt: number } =>
      typeof e === "object" &&
      e !== null &&
      "storedAt" in e &&
      typeof (e as { storedAt: unknown }).storedAt === "number" &&
      "value" in e;

    if (isSwrEntry(cachedEntry)) {
      const age = Date.now() - cachedEntry.storedAt;
      if (age < ttl) {
        cacheMetrics.recordHit(fullKey, _category, tenantId, 0, "l1");
        return cachedEntry.value as T;
      }
      if (age < staleTtl) {
        cacheMetrics.recordHit(fullKey, _category, tenantId, 0, "l1");
        // Background SWR refresh
        this.locks.coalesce(`swr:refresh:${fullKey}`, async () => {
          try {
            const fresh = await fetchFn();
            if (fresh !== undefined && fresh !== null) {
              const entry = { value: fresh, storedAt: Date.now() };
              if (this.setL1(fullKey, entry, { ttl: staleTtl * 2 })) {
                // Same tag contract as the miss path below: the refreshed body
                // replaces the L1 copy, so it must stay evictable by tag.
                if (tags.length > 0) this.registerTagsForKey(fullKey, tags, tenantId);
              }
              this.writeSwrEntryToL2(fullKey, entry, tags, tenantId, l2TtlSeconds);
            }
          } catch (error) {
            logger.debug("[cache-service] suppressed error", error);
          }
        });
        return cachedEntry.value as T;
      }
    }

    return this.locks.coalesce(`swr:miss:${fullKey}`, async () => {
      const data = await fetchFn();
      if (data !== undefined && data !== null) {
        const entry = { value: data, storedAt: Date.now() };
        if (this.setL1(fullKey, entry, { ttl: staleTtl * 2 })) {
          this.addToPrefixMap(fullKey);
          if (tags.length > 0) this.registerTagsForKey(fullKey, tags, tenantId);
        }
        this.writeSwrEntryToL2(fullKey, entry, tags, tenantId, l2TtlSeconds);
      } else {
        this.recordMiss(key, tenantId);
      }
      return data;
    });
  }

  // ── Deletion & Invalidation ─────────────────────────────────────────────

  async delete(key: string, tenantId?: string | null): Promise<boolean> {
    const fullKey = this.generateKey(key, tenantId);
    this.l1.delete(fullKey);
    // Cancel any buffered L2 write for this key so a deferred 15ms flush cannot
    // resurrect the just-deleted value (stale read-after-write).
    this.batcher.cancelPending(fullKey);
    this.cleanupTagsForKey(fullKey);
    this.removeFromPrefixMap(fullKey);
    this.negative.invalidate(fullKey);
    cacheMetrics.recordDelete(fullKey, CacheCategory.GENERAL, tenantId);

    if (this.isL2Ready()) {
      try {
        // Publish the key as a PATTERN (peer L1 clears the exact key), not as a
        // tag. `del` + `publish` share one pipeline to halve the round trips.
        const message = JSON.stringify({
          pattern: key,
          tags: undefined,
          tenantId,
          nodeId: this.nodeId,
          timestamp: Date.now(),
        });
        if (typeof this.l2.multi === "function") {
          const multi = this.l2.multi();
          multi.del(fullKey);
          multi.publish(this.INVALIDATION_CHANNEL, message);
          await multi.exec();
        } else {
          await this.l2.del(fullKey);
          await this.l2.publish(this.INVALIDATION_CHANNEL, message);
        }
        // Preserve the existing CDN purge-by-tag semantics (the pub/sub message
        // is now a pattern, but the CDN side still keys on the raw cache key).
        this.triggerCdnPurge(key, [key]);
      } catch (err) {
        this.logL2Failure(`L2 Cache Delete Failure: ${fullKey}`, err);
      }
    } else if (this.fallbackTransport) {
      await this.publishInvalidation(key, tenantId);
    }
    return true;
  }

  /**
   * Clears every L1 key registered under any of `tags`.
   *
   * Tag resolution is DEDUPED and single-pass: callers pass supersets (as-passed
   * + physical + bare spellings from `buildCollectionCacheTags`), so repeated or
   * empty tags are dropped before the index is touched, and the wildcard-tenant
   * case walks the reverse index ONCE for the whole tag set instead of restarting
   * a full index walk per tag (the per-tag walk multiplied with the superset).
   */
  private clearLocalL1ByTags(tags: string[], tenantId: string | null) {
    if (this.tagMap.size === 0) return;
    const isWildcard =
      tenantId === "*" || tenantId === undefined || tenantId === null || tenantId === "";
    const tid = isWildcard ? null : this.normalizeTenantId(tenantId);
    const tenantKeyPrefix = tid ? `tenant:${tid}:` : null;

    // 1. Distinct, non-empty tags only — the superset builder can emit the same
    //    spelling twice (e.g. an already-bare collection id) and callers append
    //    buckets ("collection", "count") that may repeat one of them.
    const wanted = new Set<string>();
    for (let t = 0; t < tags.length; t++) {
      const tag = tags[t];
      if (tag) wanted.add(tag);
    }
    if (wanted.size === 0) return;

    if (tid) {
      // Scoped: two O(1) index lookups per tag (tenant-scoped + legacy unscoped).
      for (const tag of wanted) {
        const scopedTag = `${tid}:${tag}`;
        const keys1 = this.tagMap.get(scopedTag);
        if (keys1) this.processTagKeys(scopedTag, keys1, tenantKeyPrefix);
        if (scopedTag !== tag) {
          const keys2 = this.tagMap.get(tag);
          if (keys2) this.processTagKeys(tag, keys2, tenantKeyPrefix);
        }
      }
      return;
    }

    // 2. Wildcard tenant: ONE pass over the reverse index for all tags. Index
    //    keys are `<tenant>:<tag>`, so an exact hit is tried first and the
    //    suffix set covers the remaining (tag-anywhere) spellings.
    const suffixes: string[] = [];
    for (const tag of wanted) suffixes.push(`:${tag}`);
    for (const [indexKey, keys] of this.tagMap) {
      if (wanted.has(indexKey)) {
        this.processTagKeys(indexKey, keys, tenantKeyPrefix);
        continue;
      }
      for (let s = 0; s < suffixes.length; s++) {
        if (indexKey.endsWith(suffixes[s])) {
          this.processTagKeys(indexKey, keys, tenantKeyPrefix);
          break;
        }
      }
    }
  }

  private processTagKeys(scoped: string, keys: Set<string>, tenantKeyPrefix: string | null) {
    let keep: Set<string> | null = null;
    const prevBulk = this._isBulkClearing;
    this._isBulkClearing = true;
    try {
      for (const key of keys) {
        if (tenantKeyPrefix && !key.startsWith(tenantKeyPrefix)) {
          if (!keep) keep = new Set<string>();
          keep.add(key);
          continue;
        }
        this.l1.delete(key);
        this.keyToTags.delete(key);
        const bucketKey = this.getNamespaceBucketKey(key);
        const bucket = this.prefixMap.get(bucketKey);
        if (bucket) {
          bucket.delete(key);
          if (bucket.size === 0) this.prefixMap.delete(bucketKey);
        }
      }
    } finally {
      this._isBulkClearing = prevBulk;
    }
    if (!keep || keep.size === 0) {
      this.tagMap.delete(scoped);
    } else {
      this.tagMap.set(scoped, keep);
    }
  }

  private pendingClearBucketKey(tenantId: string | null | undefined): string {
    if (tenantId === "*" || tenantId === undefined || tenantId === null || tenantId === "") {
      return "__wildcard__";
    }
    return this.normalizeTenantId(tenantId);
  }

  private async flushPendingL2TagClear(bucketKey: string): Promise<void> {
    const entry = this.pendingL2TagClears.get(bucketKey);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pendingL2TagClears.delete(bucketKey);
    const drainedTags = Array.from(entry.tags);
    if (drainedTags.length === 0 || !this.isL2Ready()) return;
    await this.batcher.flush(this.l2);
    await this.executeClearByTagsL2(drainedTags, entry.tenantId);
  }

  private async executeClearByTagsL2(tags: string[], tenantId: string | null): Promise<void> {
    if (!this.isL2Ready() || tags.length === 0) return;
    try {
      const isWildcardTenant =
        tenantId === "*" || tenantId === undefined || tenantId === null || tenantId === "";
      if (isWildcardTenant) {
        const CHUNK_SIZE = 50;
        for (const tag of tags) {
          const match = `tag:*:${tag}`;
          let cursor = "0";
          do {
            const reply = await this.l2.scan(cursor, { MATCH: match, COUNT: 200 });
            cursor = reply.cursor;
            const found: string[] = reply.keys ?? [];
            for (let i = 0; i < found.length; i += CHUNK_SIZE) {
              const tagKeyChunk = found.slice(i, i + CHUNK_SIZE);
              const membersChunks = await Promise.all(
                tagKeyChunk.map((tagKey) => this.l2.sMembers(tagKey).catch(() => [] as string[])),
              );

              if (typeof this.l2.multi === "function") {
                const multi = this.l2.multi();
                for (let j = 0; j < tagKeyChunk.length; j++) {
                  const members = membersChunks[j];
                  if (members && members.length > 0) {
                    if (typeof multi.unlink === "function") multi.unlink(members);
                    else multi.del(members);
                  }
                  if (typeof multi.unlink === "function") multi.unlink(tagKeyChunk[j]);
                  else multi.del(tagKeyChunk[j]);
                }
                await multi.exec();
              } else {
                const allToDel: string[] = [...tagKeyChunk];
                for (let j = 0; j < membersChunks.length; j++) {
                  const members = membersChunks[j];
                  if (members && members.length > 0) allToDel.push(...members);
                }
                if (allToDel.length > 0) {
                  if (typeof this.l2.unlink === "function") await this.l2.unlink(allToDel);
                  else await this.l2.del(allToDel);
                }
              }
            }
          } while (cursor !== "0");
        }
      } else {
        const tagPrefix = `${this.normalizeTenantId(tenantId)}:`;
        const uniqueTags = [...new Set(tags)];
        const tagKeys = uniqueTags.map((t) => `tag:${tagPrefix}${t}`);

        if (typeof this.l2.multi === "function") {
          // Fetch every tag's members in ONE pipeline (1 round trip), then
          // delete members + tag keys in a second pipeline (2 RTs total instead
          // of one sMembers round trip per tag + one unlink per chunk).
          const fetchMulti = this.l2.multi();
          for (const tk of tagKeys) fetchMulti.sMembers(tk);
          const replies = await fetchMulti.exec();
          const membersChunks = (replies ?? []).map((r: unknown) =>
            Array.isArray(r) ? (r as string[]) : ([] as string[]),
          );

          const allToDel: string[] = [...tagKeys];
          for (const members of membersChunks) {
            if (members.length > 0) allToDel.push(...members);
          }

          if (allToDel.length > 0) {
            const delMulti = this.l2.multi();
            if (typeof delMulti.unlink === "function") delMulti.unlink(allToDel);
            else delMulti.del(allToDel);
            await delMulti.exec();
          }
        } else {
          const allToDel: string[] = [...tagKeys];
          const membersChunks = await Promise.all(
            tagKeys.map((tk) => this.l2.sMembers(tk).catch(() => [] as string[])),
          );
          for (const members of membersChunks) {
            if (members.length > 0) allToDel.push(...members);
          }
          if (allToDel.length > 0) {
            if (typeof this.l2.unlink === "function") await this.l2.unlink(allToDel);
            else await this.l2.del(allToDel);
          }
        }
      }
      await this.publishInvalidation(null, tenantId, tags);
    } catch (err) {
      this.logL2Failure(`L2 Cache ClearByTags Failure: ${tags.join(",")}`, err);
    }
  }

  async clearByTags(tags: string[], tenantId: string | null = "*", opts?: { debounceMs?: number }) {
    if (!tags || tags.length === 0) return;

    const debounceMs = opts?.debounceMs ?? 0;
    if (debounceMs > 0 && this.isL2Ready()) {
      // Negative entries carry the same tags as their positive counterparts, so a
      // `doc:<collection>:<id>` write clear un-negatives locally right away while
      // the Redis L2 pipeline coalesces burst writes.
      this.negative.invalidateByTags(tags);
      this.clearLocalL1ByTags(tags, tenantId);
      cacheMetrics.recordClear(tags.join(","), CacheCategory.GENERAL, tenantId);

      const bucketKey = this.pendingClearBucketKey(tenantId);
      const existing = this.pendingL2TagClears.get(bucketKey);
      if (existing) {
        for (const t of tags) existing.tags.add(t);
        return;
      }
      const tagSet = new Set(tags);
      const timer = setTimeout(() => {
        void this.flushPendingL2TagClear(bucketKey);
      }, debounceMs);
      (timer as { unref?: () => void }).unref?.();
      this.pendingL2TagClears.set(bucketKey, {
        tenantId,
        tags: tagSet,
        timer,
      });
      return;
    }

    const bucketKey = this.pendingClearBucketKey(tenantId);
    const pending = this.pendingL2TagClears.get(bucketKey);
    let combinedTags = tags;
    if (pending) {
      clearTimeout(pending.timer);
      this.pendingL2TagClears.delete(bucketKey);
      if (pending.tags.size > 0) {
        const merged = new Set(pending.tags);
        for (const t of tags) merged.add(t);
        combinedTags = Array.from(merged);
      }
    }

    // Drain the 15 ms write batch BEFORE the tag index is read. SWR entries now
    // reach L2 through the batcher, so a write buffered just before this clear
    // would otherwise land afterwards — re-creating the entry with fresh tag
    // membership and a fresh TTL, i.e. exactly the stale list this clear exists
    // to prevent. `flush()` is chained, so it also awaits an in-flight flush.
    if (this.isL2Ready()) {
      await this.batcher.flush(this.l2);
    }
    this.negative.invalidateByTags(combinedTags);
    this.clearLocalL1ByTags(combinedTags, tenantId);
    cacheMetrics.recordClear(combinedTags.join(","), CacheCategory.GENERAL, tenantId);

    if (this.isL2Ready()) {
      await this.executeClearByTagsL2(combinedTags, tenantId);
    } else if (this.fallbackTransport) {
      await this.publishInvalidation(null, tenantId, combinedTags);
    }
  }

  /**
   * Upper bound on entries scanned when a pattern clear cannot use a namespace
   * bucket. Above this, a full L1 walk on the write critical path would cost
   * O(#cached) and collapse write throughput — the scale cliff. Hot-path
   * invalidation is tag-based (O(#matched)) and never relies on a full scan.
   */
  private readonly MAX_PATTERN_L1_SCAN = 50000;

  private canFullScan(): boolean {
    return this.l1.size <= this.MAX_PATTERN_L1_SCAN;
  }

  private logSkippedFullScan(pattern: string): void {
    logger.debug(
      `[Cache] Skipped O(n) L1 scan for pattern "${pattern}" (l1Size=${this.l1.size}); relying on tags + TTL.`,
    );
  }

  private clearLocalL1ByPattern(pattern: string, tenantId: string | null) {
    const isWildcardTenant =
      tenantId === "*" || tenantId === undefined || tenantId === null || tenantId === "";

    this._isBulkClearing = true;
    const deletedKeys: string[] = [];
    let usedBucket = false;

    try {
      if (isWildcardTenant) {
        const patternPrefix = pattern.replace(/[*?]+$/, "");
        if (this.canFullScan()) {
          for (const key of this.l1.keys()) {
            const sep = key.indexOf(":", "tenant:".length);
            if (sep === -1) continue;
            const logicalKey = key.slice(sep + 1);
            if (logicalKey.startsWith(patternPrefix)) {
              this.l1.delete(key);
              deletedKeys.push(key);
            }
          }
        } else {
          this.logSkippedFullScan(pattern);
        }
      } else {
        const fullPattern = this.generateKey(pattern, tenantId);
        const patternPrefix = fullPattern.replace(/[*?]+$/, "");
        const bucketKey = this.getNamespaceBucketKey(fullPattern);
        const bucket = this.prefixMap.get(bucketKey);

        if (bucket) {
          usedBucket = true;
          // O(#keys in this namespace bucket) — the fast path.
          for (const key of bucket) {
            if (key.startsWith(patternPrefix)) {
              this.l1.delete(key);
              deletedKeys.push(key);
            }
          }
          // Direct deletion from the matched bucket: bypasses redundant getNamespaceBucketKey lookups
          for (let i = 0; i < deletedKeys.length; i++) {
            bucket.delete(deletedKeys[i]);
          }
          if (bucket.size === 0) {
            this.prefixMap.delete(bucketKey);
          }
        } else if (this.canFullScan()) {
          // Bucket miss on a small cache — cheap to scan exhaustively.
          for (const key of this.l1.keys()) {
            if (key.startsWith(patternPrefix)) {
              this.l1.delete(key);
              deletedKeys.push(key);
            }
          }
        } else {
          // Bucket miss on a large cache: never block the event loop with an
          // O(#cached) scan on a write. Hot-path invalidation is tag-based and
          // does not reach here; stragglers fall back to TTL expiry.
          this.logSkippedFullScan(pattern);
        }
      }
    } finally {
      this._isBulkClearing = false;
    }

    for (let i = 0; i < deletedKeys.length; i++) {
      this.cleanupTagsForKey(deletedKeys[i]);
      if (!usedBucket) {
        this.removeFromPrefixMap(deletedKeys[i]);
      }
    }
  }

  async clearByPattern(pattern: string, tenantId: string | null = "*") {
    // Negative keys are enumerable (unlike Bloom bits): drop the ones covered by
    // this pattern so a tenant-wide flush cannot leave 404 markers behind.
    const isWildcardTenant =
      tenantId === "*" || tenantId === undefined || tenantId === null || tenantId === "";
    const negativePrefix = isWildcardTenant
      ? pattern === "*" || pattern === ""
        ? ""
        : pattern
      : this.generateKey("", tenantId) + (pattern === "*" ? "" : pattern);
    this.negative.invalidateByPrefix(negativePrefix);
    this.clearLocalL1ByPattern(pattern, tenantId);
    cacheMetrics.recordClear(pattern, CacheCategory.GENERAL, tenantId);

    if (this.isL2Ready()) {
      try {
        const patternCore = pattern.replace(/[*?]+$/, "");
        const fullPattern = isWildcardTenant
          ? `tenant:*:${patternCore}*`
          : `${this.generateKey(patternCore, tenantId)}*`;

        let cursor = "0";
        do {
          const reply = await this.l2.scan(cursor, {
            MATCH: fullPattern,
            COUNT: 1000,
          });
          cursor = reply.cursor;
          if (reply.keys.length > 0) {
            if (typeof this.l2.unlink === "function") {
              await this.l2.unlink(reply.keys);
            } else {
              await this.l2.del(reply.keys);
            }
          }
        } while (cursor !== "0");

        await this.publishInvalidation(pattern, tenantId);
      } catch (err) {
        this.logL2Failure(`L2 Cache ClearByPattern Failure: ${pattern}`, err);
      }
    } else if (this.fallbackTransport) {
      await this.publishInvalidation(pattern, tenantId);
    }
  }

  async invalidateAll(tenantId: string | null = "*") {
    const isWildcard = tenantId === "*" || tenantId == null || tenantId === "";
    if (!isWildcard) {
      // Scoped: clear only this tenant — never wipe the whole process L1 or all
      // Redis DBs (which would also nuke sessions and rate-limiters).
      await this.clearByPattern("*", tenantId);
      return;
    }

    this.l1.clear();
    this.tagMap.clear();
    this.keyToTags.clear();
    this.prefixMap.clear();
    this.negative.clear();
    this.locks.clear();

    if (this.isL2Ready()) {
      // FLUSHDB (current logical DB) instead of FLUSHALL (every DB) so other
      // Redis databases (sessions, rate-limiters) stay intact.
      if (typeof this.l2.flushDb === "function") {
        await this.l2.flushDb();
      } else {
        await this.l2.flushAll();
      }
      await this.publishInvalidation("*", tenantId);
    } else if (this.fallbackTransport) {
      await this.publishInvalidation("*", tenantId);
    }
  }

  async invalidateByCategory(category: CacheCategory, tenantId: string | null = "*") {
    if (category === CacheCategory.CONTENT || category === CacheCategory.COLLECTION) {
      // Count entries are stored under CONTENT but only carry the per-collection
      // `count:<name>` tags plus the bare `count` bucket — clear the bucket or
      // list totals survive a category flush until their TTL expires.
      await this.clearByTags(["collection", "content", "count"], tenantId);
      await this.clearByPattern("collection:", tenantId);
    } else {
      await this.clearByPattern(`${category}:`, tenantId);
    }
  }

  async invalidateCollection(collection: string, tenantId: string | null = "*") {
    this.bumpCollectionEpoch(collection, tenantId);
    // List + count tags under BOTH accepted spellings (schema id + normalised
    // physical name) — callers pass the schema id while count reads are cached
    // under collectionTableName(id); without both, one side stays stale.
    await this.clearByTags([...buildCollectionCacheTags(collection), "collection"], tenantId);
    await this.clearByPattern(`collection:${collection}:`, tenantId);
  }

  // ── Observability & Stats ───────────────────────────────────────────────

  getStats(): CacheStats {
    const counters = cacheMetrics.getCounters();
    return {
      hits: counters.hits,
      misses: counters.misses,
      evictions: counters.evictions,
      l1Hits: counters.l1Hits,
      l2Hits: counters.l2Hits,
      l1Size: this.l1.size,
      size: this.l1.size,
      deletes: counters.deletes,
    };
  }

  getLatencyStats(): { avg: number; p95: number; p99: number; samples: number } {
    return cacheMetrics.getLatencyStats();
  }

  async cleanup(): Promise<void> {
    registerPubSubRemoteTransport(null);
    // Stop local timers before any await so a shutdown/HMR cleanup still
    // releases them even when L2 draining is slow or rejects.
    this.negative.dispose();
    for (const entry of this.pendingL2TagClears.values()) clearTimeout(entry.timer);
    const pendingKeys = Array.from(this.pendingL2TagClears.keys());
    for (const key of pendingKeys) {
      await this.flushPendingL2TagClear(key);
    }
    this.pendingL2TagClears.clear();
    await this.batcher.flush(this.l2);
    this.batcher.clear();
    this.locks.clear();

    if (this.subscriber) {
      try {
        await this.subscriber.unsubscribe();
        await this.subscriber.destroy();
      } catch (error) {
        logger.debug("[cache-service] suppressed error", error);
      }
      this.subscriber = null;
    }

    if (this.fallbackTransport) {
      const transport = this.fallbackTransport;
      this.fallbackTransport = null;
      if (typeof transport.close === "function") {
        await transport
          .close()
          .catch((error) => logger.debug("[cache-service] fallback transport close failed", error));
      }
    }

    if (this.l2) {
      try {
        await this.l2.destroy();
      } catch (error) {
        logger.debug("[cache-service] suppressed error", error);
      }
      this.l2 = null;
    }
  }

  async destroy(): Promise<void> {
    // Synchronous local teardown first: HMR dispose cannot await, and the
    // NegativeCache rotation interval must stop before any async L2 cleanup.
    this.negative.dispose();
    for (const entry of this.pendingL2TagClears.values()) clearTimeout(entry.timer);
    if (this.heapSnapshotTimer) {
      clearTimeout(this.heapSnapshotTimer);
      this.heapSnapshotTimer = null;
    }
    const prevBulk = this._isBulkClearing;
    this._isBulkClearing = true;
    try {
      this.l1.clear();
    } finally {
      this._isBulkClearing = prevBulk;
    }
    this.tagMap.clear();
    this.keyToTags.clear();
    this.prefixMap.clear();
    this.collectionEpochs.clear();
    await this.cleanup();
  }
}

const CACHE_SERVICE_INSTANCE_KEY = "__SVELTY_CACHE_SERVICE_INSTANCE__";

export const cacheService: CacheService =
  getGlobal<CacheService | undefined>(CACHE_SERVICE_INSTANCE_KEY) ?? new CacheService();
setGlobal(CACHE_SERVICE_INSTANCE_KEY, cacheService);

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    if (getGlobal<CacheService | undefined>(CACHE_SERVICE_INSTANCE_KEY) === cacheService) {
      setGlobal<CacheService | undefined>(CACHE_SERVICE_INSTANCE_KEY, undefined);
    }
    void cacheService.destroy();
  });
}

export default cacheService;
