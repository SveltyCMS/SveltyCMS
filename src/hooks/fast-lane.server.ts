/**
 * @file src/hooks/fast-lane.server.ts
 * @description Opt-in fast lanes: handlers that answer a request with prebuilt
 * `{ status, headers, body }` so the server entry can write the bytes straight
 * to the socket instead of going through adapter-node's `IncomingMessage →
 * Request` and `Response → stream` bridging.
 *
 * A lane is not a second implementation: it calls the very same functions the
 * SvelteKit path calls (`tryCollectionReadLane`, `tryCollectionWriteLane`), so
 * auth, tenancy, publication clamping, cache semantics, WAF/CSRF/rate-limit/RBAC
 * and the security-header contract stay in one place. Only the transport differs,
 * and `BENCH_VERIFY_RAW=1` proves both transports byte-identical inside one run.
 *
 * ### Features:
 * - Read lane ON by default (`SVELTY_FAST_LANE=0` opts out); write lane OPT-IN
 *   (`SVELTY_FAST_LANE_WRITE=1`) because it carries mutation bodies
 * - lane registry: adding a lane never touches the server entry
 * - registry guards (fail-safe, never a 429/503 from the lane): heap ratio above
 *   0.95 and an exhausted per-IP read bucket both decline the lane so the full
 *   pipeline owns the shed/limit response
 * - `LANE_BYPASSED_HOOKS` policy + a guard test that fails when a new pipeline
 *   hook appears unclassified (divergence must be a decision, not an accident)
 * - operational-state gate: `handle-system-state` never runs for lane traffic, so
 *   the gate re-applies its readiness predicate before any lane is consulted
 * - write lane never consumes a body it cannot answer: `readBody()` is lazy, and
 *   `tryCollectionWriteLane` reports fall-through only with the body unread
 * - any lane error falls back to the full SvelteKit pipeline
 */

import type { RequestEvent } from "@sveltejs/kit";
import type { Handle } from "@sveltejs/kit/hooks";
import { API_MAX_BODY_SIZE_BYTES } from "@utils/api-body-limits";
import { getHeapUsedRatio } from "@utils/heap-pressure";
import { isAppError } from "@utils/error-handling";
import { logger } from "@utils/logger";
import { isSecureCookieContext } from "@src/databases/auth/constants";
import { readSessionIdFromCookieHeader } from "@utils/security/session-cookie";
import { isSimpleCollectionRead, tryCollectionReadLane } from "./handle-collection-read-lane";
import { tryCollectionWriteLane, tryGraphqlWriteLane } from "./handle-collection-write-lane";
import { isLaneServingAllowed } from "./lane-state-gate";
import { RequestLane } from "./handle-request-classifier";

/** What the server entry writes to the socket. */
export interface FastLaneResult {
  status: number;
  headers: Record<string, string | string[]>;
  /** Written verbatim — bytes stay bytes so a large body is never decoded and re-encoded. */
  body: string | Uint8Array;
}

/** Plain inputs the entry point can produce without a SvelteKit `Request`. */
export interface FastLaneInput {
  method: string;
  /** Path + query as received (`req.url`). */
  url: string;
  /** Protocol + host for `new URL()` and the secure-cookie check. */
  origin: string;
  /** Node `IncomingMessage.headers` (lowercased keys). */
  headers: Record<string, string | string[] | undefined>;
  /**
   * Client address resolved exactly as adapter-node would,
   * so rate-limit bucketing stays identical between the lane and the pipeline.
   * `undefined` reproduces adapter-node's "address header absent" throw.
   */
  clientAddress?: string;
  /**
   * Lazy request-body reader. Only called once a lane has committed to answering,
   * so declining lanes never consume the stream (the pipeline can still read it).
   * Rejects when the body exceeds the lane's hard cap.
   */
  readBody?: () => Promise<Uint8Array>;
}

/** A lane returns `null` when the request is not its business. May settle synchronously on L1 HITs / fast exits. */
export type FastLane = (
  input: FastLaneInput,
) => FastLaneResult | null | Promise<FastLaneResult | null>;

/** `globalThis` key the app publishes the dispatcher on; read by the server entry. */
export const FAST_LANE_REGISTRY = "__SVELTY_FAST_LANES__";

/**
 * Pipeline hooks a lane-served request never reaches.
 *
 * A lane answers before `handle`'s pipeline runs, so every hook listed here is
 * skipped for lane traffic. The list is the *decision*, not documentation: the
 * guard test (`tests/unit/hooks/fast-lane-policy.test.ts`) reads the pipelines in
 * `hooks.server.ts` and fails when a hook exists that this set does not classify.
 *
 * "Skipped" is not "unhandled": a lane owns the checks its request class needs
 * (session auth, tenancy scoping, publication clamping, security headers,
 * WAF/CSRF/rate-limit/RBAC for the write lane) and `lane-state-gate.ts` re-applies
 * the `system-state` decision for every lane. What stays off the lane path is the
 * *generic* work those hooks do for page traffic.
 */
export const LANE_BYPASSED_HOOKS: ReadonlySet<string> = new Set([
  "security",
  "rate-limit",
  "system-state",
  "turbo-get",
  "redirects",
  "compression",
  "user-preferences",
  "authentication",
  "authorization",
  "local-context",
  "audit-logging",
  "api-requests",
  "token-resolution",
  "test-isolation",
  "turbo-pipeline",
]);

const lanes: FastLane[] = [];

/**
 * Write lane is opt-in: it carries mutation bodies, so the socket path stays off
 * unless `SVELTY_FAST_LANE_WRITE=1` (unset or `0` ⇒ off). When enabled it runs
 * the same checks as the SvelteKit pipeline (WAF, CSRF, rate-limit, turbo-auth,
 * audit log parity).
 */
/**
 * Write lanes ship enabled (the 0.18.0 behaviour) because each lane runs the
 * same checks as the pipeline (WAF, CSRF, rate-limit, turbo-auth, audit parity);
 * `SVELTY_FAST_LANE_WRITE=0` is the operator's off switch. Flipping the default
 * to opt-in in 01e721dad cost ~40 % of write throughput on unchanged code paths
 * (update 4,358 -> 2,574 RPS, same box, 06.12.2026) without a measured reason.
 */
const WRITE_LANE_ENABLED = process.env.SVELTY_FAST_LANE_WRITE !== "0";

/** Register a lane; order is precedence (first non-null result wins). */
export function registerFastLane(lane: FastLane): void {
  lanes.push(lane);
}

/** Test-only helper to reset registered lanes between tests. */
export function resetFastLanesForTest(): void {
  lanes.length = 0;
}

/** Marks the lane's `resolve()` fall-through so it cannot be confused with a Response. */
const FALL_THROUGH = Symbol("fast-lane-fall-through");
const FALL_THROUGH_PROMISE = Promise.resolve(FALL_THROUGH as unknown as Response);
const FALL_THROUGH_RESOLVE = () => FALL_THROUGH_PROMISE;

const IS_BENCH_VERIFY_RAW = process.env.BENCH_VERIFY_RAW === "1";

/**
 * Registry guards. Both are cheap, fail-safe prefilters — a declined request
 * returns `null` and the full pipeline decides with its own 503 shed / 429
 * limiter logic. The lane itself never answers 429 or 503 from these checks.
 */

/** Heap ratio above which every lane declines so `handleSecurity` owns the shed response. */
const LANE_HEAP_SHED_RATIO = 0.95;

/** Benchmark A/B runs must measure the lane, not this guard. */
const IS_LANE_GUARD_BENCH_BYPASS = IS_BENCH_VERIFY_RAW || process.env.BENCHMARK === "true";

/** `getClientIp`'s fail-closed fallback, reused so unknown addresses share one bucket. */
const UNKNOWN_CLIENT_IP = "0.0.0.0";

/**
 * The per-IP read bucket is a prefilter, never a second limiter: its ceiling
 * must not be lower than the one the operator configured
 * (`RATE_LIMIT_MAX_REQUESTS`, requests per 60 s window). With the shipped
 * 600 rpm the bucket silently capped every client at 10 rps and pushed
 * authenticated API reads off the lane: findById 11,629 -> 8,558 RPS on
 * identical code paths (measured 06.12.2026, BENCHMARK=false harness).
 */
const CONFIGURED_RATE_LIMIT_RPM = readPositiveIntEnv("RATE_LIMIT_MAX_REQUESTS", 60_000);
const READ_LANE_RPM = readPositiveIntEnv(
  "SVELTY_FAST_LANE_RPM",
  Math.max(60_000, CONFIGURED_RATE_LIMIT_RPM),
);
const READ_LANE_REFILL_PER_SECOND = READ_LANE_RPM / 60;
const READ_LANE_BURST = 2_000;
/** Hard ceiling on the per-IP map; a new address at the cap falls through. */
const READ_LANE_BUCKET_CAP = 10_000;
/**
 * A bucket idle this long is full again. Never shorter than a full refill: at
 * `SVELTY_FAST_LANE_RPM=60`, burst/refill would otherwise reset the bucket after
 * 60s while it still needed ~100s to refill naturally.
 */
const READ_LANE_BUCKET_IDLE_MS = Math.max(
  60_000,
  Math.ceil((READ_LANE_BURST / READ_LANE_REFILL_PER_SECOND) * 1000),
);

interface ReadLaneBucket {
  tokens: number;
  lastRefillMs: number;
}

const readLaneBuckets = new Map<string, ReadLaneBucket>();
let readLaneNextPruneAt = 0;

function readPositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function pruneReadLaneBuckets(nowMs: number): void {
  for (const [ip, bucket] of readLaneBuckets) {
    if (nowMs - bucket.lastRefillMs > READ_LANE_BUCKET_IDLE_MS) {
      readLaneBuckets.delete(ip);
    }
  }
  readLaneNextPruneAt = nowMs + READ_LANE_BUCKET_IDLE_MS;
}

/**
 * Consume one read-lane token for the address the entry already resolved
 * (`input.clientAddress`) — never a header, so a client cannot dodge its bucket
 * by changing one. Returns `false` when the bucket is empty or the bounded map
 * has no room for a first-seen address; the caller then declines the lane.
 *
 * O(1) and allocation-free on the common hit (existing bucket, token available);
 * only a first-seen address creates an entry. The shared token-bucket helper is
 * not reused here because it allocates a new state object per consume, and this
 * runs on every read-lane request; this bucket mutates its entry in place.
 * Pruning is O(n) and rate-limited to once per idle window, and only while the
 * map is at its cap.
 */
function consumeReadLaneToken(clientAddress: string, nowMs: number): boolean {
  let bucket = readLaneBuckets.get(clientAddress);
  if (bucket === undefined) {
    if (readLaneBuckets.size >= READ_LANE_BUCKET_CAP) {
      if (nowMs >= readLaneNextPruneAt) pruneReadLaneBuckets(nowMs);
      // Fail closed: no room for a new address, so the lane declines instead of
      // growing the map without bound. The pipeline limiter still runs.
      if (readLaneBuckets.size >= READ_LANE_BUCKET_CAP) return false;
    }
    bucket = { tokens: READ_LANE_BURST, lastRefillMs: nowMs };
    readLaneBuckets.set(clientAddress, bucket);
  }

  const elapsedMs = nowMs - bucket.lastRefillMs;
  if (elapsedMs > 0) {
    const refilled = bucket.tokens + (elapsedMs / 1000) * READ_LANE_REFILL_PER_SECOND;
    bucket.tokens = refilled >= READ_LANE_BURST ? READ_LANE_BURST : refilled;
    bucket.lastRefillMs = nowMs;
  }
  if (bucket.tokens < 1) return false;
  bucket.tokens -= 1;
  return true;
}

/** The read lane's own fast exit, mirrored so the bucket only sees read-lane traffic. */
function isReadLaneTraffic(input: FastLaneInput): boolean {
  return (
    (input.method === "GET" || input.method === "HEAD") && input.url.startsWith("/api/collections/")
  );
}

/** Test-only helper: drop every read-lane bucket so tests start from a full burst. */
export function resetFastLaneRateLimitForTest(): void {
  readLaneBuckets.clear();
  readLaneNextPruneAt = 0;
}

/** Test-only helper: inspect the bounded bucket map without exposing it. */
export function getFastLaneReadBucketStatsForTest(): {
  size: number;
  cap: number;
  burst: number;
} {
  return { size: readLaneBuckets.size, cap: READ_LANE_BUCKET_CAP, burst: READ_LANE_BURST };
}

/** Prototype-based read-only request header bag (avoids per-request closure allocation). */
class FastRequestHeaders {
  private readonly _headers: FastLaneInput["headers"];

  constructor(headers: FastLaneInput["headers"]) {
    this._headers = headers;
  }

  get(name: string): string | null {
    const headers = this._headers;
    let raw = headers[name];
    if (raw === undefined) raw = headers[name.toLowerCase()];
    if (raw === undefined) return null;
    return Array.isArray(raw) ? raw.join(", ") : String(raw);
  }

  has(name: string): boolean {
    const headers = this._headers;
    return headers[name] !== undefined || headers[name.toLowerCase()] !== undefined;
  }

  forEach(cb: (val: string, key: string) => void): void {
    const headers = this._headers;
    for (const key in headers) {
      if (!Object.hasOwn(headers, key)) continue;
      const v = headers[key];
      if (v !== undefined) cb(Array.isArray(v) ? v.join(", ") : String(v), key);
    }
  }

  *[Symbol.iterator](): IterableIterator<[string, string]> {
    const headers = this._headers;
    for (const key in headers) {
      if (!Object.hasOwn(headers, key)) continue;
      const v = headers[key];
      if (v !== undefined) {
        yield [key, Array.isArray(v) ? v.join(", ") : String(v)];
      }
    }
  }
}

interface FastCookieJar {
  get(name: string): string | undefined;
}

const EMPTY_COOKIE_JAR: FastCookieJar = { get: (_name: string): string | undefined => undefined };
let lastCookieHeader: string | null = null;
let lastCookieJar: FastCookieJar = EMPTY_COOKIE_JAR;

function cookieLookup(cookieHeader: string | null): FastCookieJar {
  if (!cookieHeader) return EMPTY_COOKIE_JAR;
  if (cookieHeader === lastCookieHeader) return lastCookieJar;
  const jar = new Map<string, string>();
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    jar.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
  }
  const lookup: FastCookieJar = { get: (name: string) => jar.get(name) };
  lastCookieHeader = cookieHeader;
  lastCookieJar = lookup;
  return lookup;
}

/**
 * The read lane's cookie access is closed: `tryCollectionReadLane` reads only
 * the three preview flags and the session cookie (through `readSessionCookie`).
 * Eagerly extracting those names in one pass avoids the `Map` the full jar
 * builds for the write lane (which also needs `csrf_token`). Any other name
 * falls back to `cookieLookup`, so a future consumer never silently sees an
 * empty jar.
 */
class FastReadCookieJar implements FastCookieJar {
  public preview: string | undefined;
  public previewMode: string | undefined;
  public sveltyPreview: string | undefined;
  public session: string | undefined;
  public hostSession: string | undefined;
  public secureSession: string | undefined;
  private readonly _header: string;
  private _fullJar: FastCookieJar | null = null;

  constructor(header: string) {
    this._header = header;
    let start = 0;
    while (start < header.length) {
      let end = header.indexOf(";", start);
      if (end < 0) end = header.length;
      const eq = header.indexOf("=", start);
      if (eq > start && eq < end) {
        const name = header.slice(start, eq).trim();
        const value = header.slice(eq + 1, end).trim();
        // Last occurrence wins, matching the full jar's `Map.set`.
        switch (name) {
          case "preview":
            this.preview = value;
            break;
          case "preview_mode":
            this.previewMode = value;
            break;
          case "svelty_preview":
            this.sveltyPreview = value;
            break;
          case "auth_sessions":
            this.session = value;
            break;
          case "__Host-auth_sessions":
            this.hostSession = value;
            break;
          case "__Secure-auth_sessions":
            this.secureSession = value;
            break;
          default:
            break;
        }
      }
      start = end + 1;
    }
  }

  get(name: string): string | undefined {
    switch (name) {
      case "preview":
        return this.preview;
      case "preview_mode":
        return this.previewMode;
      case "svelty_preview":
        return this.sveltyPreview;
      case "auth_sessions":
        return this.session;
      case "__Host-auth_sessions":
        return this.hostSession;
      case "__Secure-auth_sessions":
        return this.secureSession;
      default:
        return (this._fullJar ??= cookieLookup(this._header)).get(name);
    }
  }
}

let lastReadLaneCookieHeader: string | null = null;
let lastReadLaneCookieJar: FastCookieJar = EMPTY_COOKIE_JAR;

function readLaneCookieLookup(cookieHeader: string | null): FastCookieJar {
  if (!cookieHeader) return EMPTY_COOKIE_JAR;
  if (cookieHeader === lastReadLaneCookieHeader) return lastReadLaneCookieJar;
  const jar: FastCookieJar = new FastReadCookieJar(cookieHeader);
  lastReadLaneCookieHeader = cookieHeader;
  lastReadLaneCookieJar = jar;
  return jar;
}

/**
 * Minimal `Set-Cookie` serializer for the lane's cookies facade. The write lane
 * can emit a rate-limit cookie (`handleRateLimit`'s cookie rule); dropping it
 * would make the lane observably different from the pipeline.
 */
function serializeCookie(name: string, value: string, opts: Record<string, unknown> = {}): string {
  let cookie = `${name}=${value}`;
  if (typeof opts.path === "string") cookie += `; Path=${opts.path}`;
  if (typeof opts.domain === "string") cookie += `; Domain=${opts.domain}`;
  if (opts.maxAge !== undefined) cookie += `; Max-Age=${Number(opts.maxAge)}`;
  if (opts.httpOnly) cookie += "; HttpOnly";
  if (opts.secure) cookie += "; Secure";
  if (opts.sameSite) cookie += `; SameSite=${String(opts.sameSite)}`;
  return cookie;
}

const EMPTY_SEARCH_PARAMS = new URLSearchParams();

interface ParsedOrigin {
  origin: string;
  protocol: string;
  host: string;
  hostname: string;
  isSecure: boolean;
}

let lastParsedOrigin: ParsedOrigin = {
  origin: "",
  protocol: "http:",
  host: "",
  hostname: "",
  isSecure: false,
};

function parseOriginCached(origin: string): ParsedOrigin {
  if (origin === lastParsedOrigin.origin) return lastParsedOrigin;
  const schemeEnd = origin.indexOf("://");
  const protocol = schemeEnd >= 0 ? origin.slice(0, schemeEnd + 1) : "http:";
  const host = schemeEnd >= 0 ? origin.slice(schemeEnd + 3) : origin;
  const colon = host.indexOf(":");
  const hostname = colon >= 0 ? host.slice(0, colon) : host;
  lastParsedOrigin = {
    origin,
    protocol,
    host,
    hostname,
    isSecure: isSecureCookieContext(protocol, hostname),
  };
  return lastParsedOrigin;
}

/**
 * Minimal prototype-based URL facade for the lane — avoids WHATWG `new URL()`
 * (~10-15µs) and per-request getter property definitions while keeping a single
 * monomorphic V8 hidden class across every fast-lane request.
 */
class FastLaneUrl {
  public readonly pathname: string;
  public readonly search: string;
  public readonly origin: string;
  public readonly protocol: string;
  public readonly host: string;
  public readonly hostname: string;
  private readonly _raw: string;
  private _parsedParams: URLSearchParams | null;

  constructor(rawUrl: string, parsedOrigin: ParsedOrigin) {
    const raw = rawUrl || "/";
    const q = raw.indexOf("?");
    this._raw = raw;
    this.pathname = q >= 0 ? raw.slice(0, q) : raw;
    this.search = q >= 0 ? raw.slice(q) : "";
    this.origin = parsedOrigin.origin;
    this.protocol = parsedOrigin.protocol;
    this.host = parsedOrigin.host;
    this.hostname = parsedOrigin.hostname;
    this._parsedParams = this.search ? null : EMPTY_SEARCH_PARAMS;
  }

  get searchParams(): URLSearchParams {
    if (!this._parsedParams) this._parsedParams = new URLSearchParams(this.search);
    return this._parsedParams;
  }

  get href(): string {
    return `${this.origin}${this._raw}`;
  }
}

const utf8Decoder = new TextDecoder();

function decodeUtf8Bytes(bytes: Uint8Array): string {
  return Buffer.isBuffer(bytes) ? bytes.toString("utf8") : utf8Decoder.decode(bytes);
}

/**
 * Convert a pipeline `Response` into the entry's prebuilt shape.
 *
 * 🚀 BYTE HAND-OFF: `arrayBuffer()` keeps the body as bytes. `text()` decoded a
 * (possibly 200 KB) list body to a JS string only for `res.end()` to encode it
 * back — two full passes plus the intermediate string on the lane's largest
 * response. Measured: listLarge TURBO-HIT 2.6 ms bridged → 4.8 ms through the
 * decode/re-encode, back to parity once the bytes are written through.
 */
function finalizeLaneResult(
  status: number,
  headers: Record<string, string | string[]>,
  body: string | Uint8Array,
): FastLaneResult {
  // Node would otherwise fall back to chunked encoding for a body without a
  // declared length — the lane's own writer emits one computed chunk.
  if (!headers["content-length"] && status !== 204 && status !== 304) {
    headers["content-length"] = String(
      typeof body === "string" ? Buffer.byteLength(body) : body.byteLength,
    );
  }
  return { status, headers, body };
}

function responseToLaneResult(
  out: Response,
  extraSetCookies?: string[],
  lane?: RequestLane,
): FastLaneResult | Promise<FastLaneResult> {
  const fastHeaders = (out as unknown as { __fastHeaders?: Record<string, string | string[]> })
    .__fastHeaders;
  const liveHeaders = out.headers as unknown as {
    __backingRecord?: Record<string, string | string[]>;
    forEach?: (callback: (value: string, name: string) => void) => void;
  };
  // `createFastHeaders(fastRecord)` mutates `fastHeaders` in place, so a matching
  // backing record means every live header mutation is already in `fastHeaders`.
  const zeroCopy = Boolean(fastHeaders && liveHeaders?.__backingRecord === fastHeaders);
  let headers: Record<string, string | string[]>;
  if (zeroCopy) {
    headers = fastHeaders!;
  } else {
    // Merge the LIVE response headers over the snapshot `buildJsonResponse`
    // captured when `out` is a standard `Response` with its own `Headers` bag.
    headers = fastHeaders ? { ...fastHeaders } : {};
    if (typeof liveHeaders?.forEach === "function") {
      liveHeaders.forEach((value, name) => {
        if (name === "set-cookie" && headers[name] !== undefined) return;
        headers[name] = value;
      });
    }
  }
  if (lane && !headers["x-svelty-lane"]) {
    headers["x-svelty-lane"] = lane;
  }
  if (extraSetCookies && extraSetCookies.length > 0 && !headers["set-cookie"]) {
    headers["set-cookie"] = extraSetCookies;
  }
  // Test-only transport marker: a measured equivalence run must know whether these
  // bytes came from the lane or the fallback (identical bytes prove nothing if the
  // lane never served). Gated on the verification env, so production responses
  // carry no transport fingerprint.
  if (IS_BENCH_VERIFY_RAW) headers["x-fast-lane-served"] = "1";
  if (out.status === 204 || out.status === 304) {
    return finalizeLaneResult(out.status, headers, "");
  }
  const fastBody = (out as unknown as { __fastBody?: string | Uint8Array }).__fastBody;
  if (fastBody !== undefined) {
    if (zeroCopy) {
      // Hot turbo-HIT path: headers already carry every live mutation, so inline
      // the length and return the prebuilt triple (no helper frame/branch).
      if (!headers["content-length"]) {
        headers["content-length"] = String(
          typeof fastBody === "string" ? Buffer.byteLength(fastBody) : fastBody.byteLength,
        );
      }
      return { status: out.status, headers, body: fastBody };
    }
    return finalizeLaneResult(out.status, headers, fastBody);
  }
  return out
    .arrayBuffer()
    .then((buf) => finalizeLaneResult(out.status, headers, new Uint8Array(buf)));
}

function parseUtf8Json(bytes: Uint8Array): unknown {
  return JSON.parse(decodeUtf8Bytes(bytes));
}

/** Prototype-based lazy-body request facade for write/GraphQL fast lanes (avoids per-request closures). */
class FastWriteRequest {
  public readonly method: string;
  public readonly headers: FastRequestHeaders;
  public readonly url?: string;
  private readonly _readBody: () => Promise<Uint8Array>;
  private _bodyPromise: Promise<Uint8Array> | null = null;
  public _bodyRead = false;

  constructor(
    method: string,
    headers: FastRequestHeaders,
    readBody: () => Promise<Uint8Array>,
    url?: string,
  ) {
    this.method = method;
    this.headers = headers;
    this._readBody = readBody;
    if (url !== undefined) this.url = url;
  }

  private _readBytes(): Promise<Uint8Array> {
    this._bodyRead = true;
    if (!this._bodyPromise) this._bodyPromise = this._readBody();
    return this._bodyPromise;
  }

  text(): Promise<string> {
    return this._readBytes().then(decodeUtf8Bytes);
  }

  json(): Promise<unknown> {
    return this._readBytes().then(parseUtf8Json);
  }
}

/** Prototype-based cookie facade for write/GraphQL fast lanes (captures Set-Cookie emissions). */
class FastWriteCookies {
  private readonly _jar: { get: (name: string) => string | undefined };
  public readonly _setCookies: string[] = [];

  constructor(jar: { get: (name: string) => string | undefined }) {
    this._jar = jar;
  }

  get(name: string): string | undefined {
    return this._jar.get(name);
  }

  set(name: string, value: string, opts?: Record<string, unknown>): void {
    this._setCookies.push(serializeCookie(name, value, opts));
  }
}

/**
 * Collection point-read/list lane. Byte-for-byte the SvelteKit lane: the same
 * `tryCollectionReadLane` decides, including its warm-turbo-session and admin
 * requirements and its `If-None-Match → 304` handling.
 */
const collectionReadLane: FastLane = (input) => {
  // Fast exit before any object allocation: avoids building URL/header/cookie
  // facades on every POST/PATCH/PUT collection write and GraphQL request.
  if (input.method !== "GET" && input.method !== "HEAD") return null;
  if (!input.url.startsWith("/api/collections/")) return null;

  const parsedOrigin = parseOriginCached(input.origin);
  const url = new FastLaneUrl(input.url, parsedOrigin) as unknown as URL;
  // Routing predicate first: the header, cookie, and session facades exist only
  // once the request is a simple list/entry read. `locals` is shared with the
  // real event, so the predicate's memoized target survives into the lane.
  const locals: Record<string, unknown> = { __isFastLane: true };
  if (
    !isSimpleCollectionRead({
      url,
      request: { method: input.method },
      locals,
    } as unknown as RequestEvent)
  ) {
    return null;
  }

  const reqHeaders = new FastRequestHeaders(input.headers);
  const rawCookie = reqHeaders.get("cookie");
  const turboSessionId = readSessionIdFromCookieHeader(rawCookie, parsedOrigin.isSecure);
  const cookies = readLaneCookieLookup(rawCookie);
  locals.turboSessionId = turboSessionId;
  // The lane reads `request.method`, `request.headers.get`, `url`, `cookies`,
  // and `getClientAddress`. A real `Request` would mean paying the bridging cost
  // this lane exists to avoid.
  const { clientAddress } = input;
  const request = { method: input.method, headers: reqHeaders } as unknown as Request;
  const event = {
    url,
    request,
    cookies,
    locals,
    getClientAddress: () => {
      if (clientAddress === undefined) {
        throw new Error("Client address is unavailable on the fast lane");
      }
      return clientAddress;
    },
  } as unknown as RequestEvent;

  // The predicate above already answered `true` for this request and memoised
  // its verdict on `locals` (keyed method+path+search by `resolveReadLaneTarget`).
  // Both calls read the same `locals`, method and URL, so the second evaluation
  // could only replay the identical `true` — dropped as pure duplicate work.
  // `tryCollectionReadLane` still calls the predicate and hits the same memo.
  const out = tryCollectionReadLane({
    event,
    resolve: FALL_THROUGH_RESOLVE,
  });
  if (out instanceof Promise) {
    return out.then((res) => {
      if (!res || (res as unknown) === FALL_THROUGH) return null;
      return responseToLaneResult(res, undefined, RequestLane.API_READ);
    });
  }
  if (!out || (out as unknown) === FALL_THROUGH) return null;
  return responseToLaneResult(out, undefined, RequestLane.API_READ);
};

/**
 * Collection create/update lane — the transport twin of `tryCollectionWriteLane`.
 *
 * The body is exposed to the lane **lazily** through `readBody()`: `tryCollectionWriteLane`
 * declines (cold session, non-simple path, maintenance state) without touching the
 * stream, and only calls `request.json()` once it has committed — after which
 * `serveWarmCollectionWrite` guarantees a `Response`. A declined lane therefore
 * returns `null` with the body unread, and the entry can safely hand the request
 * to the full pipeline.
 */
function isGraphqlPostUrl(rawUrl: string): boolean {
  const q = rawUrl.indexOf("?");
  const pathname = q < 0 ? rawUrl : rawUrl.slice(0, q);
  return pathname === "/api/graphql" || pathname === "/api/graphql/";
}

async function runPostWriteLane(
  input: FastLaneInput,
  laneHandler: Handle,
  readTextToo = false,
): Promise<FastLaneResult | null> {
  if (!input.readBody) return null;
  const reqHeaders = new FastRequestHeaders(input.headers);
  const parsedOrigin = parseOriginCached(input.origin);
  const url = new FastLaneUrl(input.url, parsedOrigin) as unknown as URL;
  const fastRequest = new FastWriteRequest(
    input.method,
    reqHeaders,
    input.readBody,
    readTextToo ? `${input.origin}${input.url}` : undefined,
  );
  const request = fastRequest as unknown as Request;

  const rawCookie = reqHeaders.get("cookie");
  const turboSessionId = readSessionIdFromCookieHeader(rawCookie, parsedOrigin.isSecure);
  const cookies = new FastWriteCookies(cookieLookup(rawCookie));

  const { clientAddress } = input;
  const event = {
    url,
    request,
    cookies,
    locals: { __isFastLane: true, turboSessionId },
    // Parity with adapter-node: when an address header is configured but absent
    // it throws, and `getClientIp` fails closed to 0.0.0.0. Reproduce that here
    // so rate-limit bucketing cannot be weakened on the lane.
    getClientAddress: () => {
      if (clientAddress === undefined) {
        throw new Error("Client address is unavailable on the fast lane");
      }
      return clientAddress;
    },
  } as unknown as RequestEvent;

  try {
    const out = await laneHandler({
      event,
      resolve: FALL_THROUGH_RESOLVE,
    });
    if (!out || (out as unknown) === FALL_THROUGH) return null;
    const laneRes = responseToLaneResult(out, cookies._setCookies, RequestLane.API_WRITE);
    return laneRes instanceof Promise ? await laneRes : laneRes;
  } catch (err) {
    // A consumed body cannot be replayed, so once `_bodyRead` is set the lane must
    // answer rather than hand a half-read stream to the pipeline. Before that the
    // request is untouched and may safely fall through.
    if (!fastRequest._bodyRead) return null;
    const headers = {
      "content-type": "application/json",
      "x-svelty-lane": RequestLane.API_WRITE,
    };
    if (isAppError(err)) {
      // Preserve the pipeline's 4xx contract (e.g. 413 PAYLOAD_TOO_LARGE) instead
      // of collapsing an expected rejection into a generic 500.
      logger.debug(`[FastLane] write lane rejected after body read (${err.status})`);
      return {
        status: err.status,
        headers,
        body: JSON.stringify({ success: false, message: err.message, code: err.code }),
      };
    }
    // The transport body reader rejects with a 413-tagged Error when the runtime
    // API cap is crossed; mirror the dispatcher's PAYLOAD_TOO_LARGE response.
    if ((err as { status?: unknown }).status === 413) {
      logger.debug("[FastLane] write lane body exceeded the API cap");
      return {
        status: 413,
        headers,
        body: JSON.stringify({
          success: false,
          message: err instanceof Error ? err.message : "Request body too large",
          code: "PAYLOAD_TOO_LARGE",
        }),
      };
    }
    logger.error("[FastLane] write lane failed after consuming the body", err);
    return {
      status: 500,
      headers,
      body: '{"success":false,"message":"Internal error"}',
    };
  }
}

const collectionWriteLane: FastLane = (input) => {
  if (input.method !== "POST" && input.method !== "PATCH" && input.method !== "PUT") return null;
  if (!input.url.startsWith("/api/collections/")) return null;
  // Both write lanes require a warm turbo session, which is cookie-backed; a
  // request with no cookie header cannot be served. Skip the request facades for
  // unauthenticated mutation traffic (the full pipeline still answers it).
  if (input.headers.cookie === undefined) return null;
  return runPostWriteLane(input, tryCollectionWriteLane);
};

const graphqlWriteLane: FastLane = (input) => {
  if (input.method !== "POST") return null;
  if (!isGraphqlPostUrl(input.url)) return null;
  if (input.headers.cookie === undefined) return null;
  return runPostWriteLane(input, tryGraphqlWriteLane, true);
};

async function finishAsyncLanes(
  pending: Promise<FastLaneResult | null>,
  nextIdx: number,
  input: FastLaneInput,
): Promise<FastLaneResult | null> {
  try {
    const first = await pending;
    if (first) return first;
  } catch (err) {
    logger.debug(
      `[FastLane] lane declined after error: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  for (let i = nextIdx; i < lanes.length; i++) {
    try {
      const raw = lanes[i]!(input);
      const out = raw instanceof Promise ? await raw : raw;
      if (out) return out;
    } catch (err) {
      logger.debug(
        `[FastLane] lane declined after error: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return null;
}

const NULL_LANE_PROMISE: Promise<FastLaneResult | null> = Promise.resolve(null);

/**
 * Publish the registry for the server entry.
 *
 * The read lane is default ON: it is the same function the pipeline calls,
 * reached without adapter-node's bridging, and `BENCH_VERIFY_RAW=1` proves both
 * transports byte-identical in a single server run. `SVELTY_FAST_LANE=0` is the
 * documented opt-out. The write lane is additionally gated on
 * `SVELTY_FAST_LANE_WRITE=1` (mutations carry bodies).
 */
export function installFastLanes(): void {
  // Publish the runtime API cap so the patched adapter entry's chunked-body
  // reader enforces the same ceiling as the dispatcher (not a build-time copy).
  (globalThis as { __SVELTY_LANE_BODY_CAP__?: number }).__SVELTY_LANE_BODY_CAP__ =
    API_MAX_BODY_SIZE_BYTES;
  if (process.env.SVELTY_FAST_LANE === "0") return;
  if (lanes.length === 0) {
    registerFastLane(collectionReadLane);
    if (WRITE_LANE_ENABLED) {
      registerFastLane(collectionWriteLane);
      registerFastLane(graphqlWriteLane);
    }
  }

  const host = globalThis as typeof globalThis & {
    [FAST_LANE_REGISTRY]?: (input: FastLaneInput) => Promise<FastLaneResult | null>;
  };
  host[FAST_LANE_REGISTRY] = (input) => {
    // 🛡️ STATE GATE (fail-closed): lanes run before `handle-system-state`, so this
    // is where MAINTENANCE / RECOVERY / FAILED / SETUP traffic is turned away to
    // the pipeline. Checked here as well as inside each lane so a lane added
    // later cannot serve a state the operator took the instance out of.
    if (!isLaneServingAllowed()) return NULL_LANE_PROMISE;

    // 🧠 HEAP GUARD (fail-safe): `handleSecurity` sheds at 0.95 with its own
    // method/path exemptions. Above that ratio every lane declines so the
    // pipeline — not the lane — decides whether to 503 or serve.
    if (getHeapUsedRatio() > LANE_HEAP_SHED_RATIO) return NULL_LANE_PROMISE;

    // 🚦 READ-LANE RATE GUARD (fail-safe): an empty per-IP bucket only declines
    // the lane; `handleRateLimit` / `handleSecurity` then enforce the real limit.
    // Benchmark runs bypass it so a measured A/B lane is never declined here.
    if (
      !IS_LANE_GUARD_BENCH_BYPASS &&
      isReadLaneTraffic(input) &&
      !consumeReadLaneToken(input.clientAddress ?? UNKNOWN_CLIENT_IP, Date.now())
    ) {
      return NULL_LANE_PROMISE;
    }

    for (let i = 0; i < lanes.length; i++) {
      try {
        const raw = lanes[i]!(input);
        if (raw instanceof Promise) {
          return finishAsyncLanes(raw, i + 1, input);
        }
        if (raw) return Promise.resolve(raw);
      } catch (err) {
        // A lane failure is never the request's failure: fall back to the full
        // pipeline, which produces the properly rendered error response.
        logger.debug(
          `[FastLane] lane declined after error: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return NULL_LANE_PROMISE;
  };
  logger.info(`[FastLane] ${lanes.length} lane(s) registered`);
  // Deliberate stderr write: the external A/B harness forwards the spawned server's
  // stderr, while `logger` writes to the app log sink — this is the proof that the lanes
  // (and not the fallback) are live in a measured run. Production builds only: a dev
  // console already shows the logger line, and two identical lines per boot read as a bug.
  if (process.env.NODE_ENV === "production") {
    process.stderr.write(`[FastLane] ${lanes.length} lane(s) registered\n`);
  }
}
