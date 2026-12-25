/**
 * @file src/utils/rate-limit/rate-limiter.ts
 * @description Lightweight, zero-dependency endpoint & action token-bucket rate limiter.
 *
 * Extracted from `src/hooks/handle-rate-limit.ts` so routes, API handlers, and
 * hooks can share targeted IP / IP+UA / cookie rate limiting without non-hook
 * modules importing SvelteKit hook middleware.
 *
 * Features:
 * - Token-bucket burst control with LRU-bounded in-memory tracking
 * - Unified IP resolution (`getClientIp`) and fast sync client-key hashing
 * - Supports IP, IP+User-Agent, and cookie-scoped rate tuples
 * - Lazy cookie-secret validation so builds never require runtime secrets
 */

import type { RequestEvent } from "@sveltejs/kit";
import { getClientIp } from "@utils/hook-utils";
import { logger } from "@utils/logger";

const DEFAULT_WINDOW_MS = 60_000;
const MAX_TRACKED_BUCKETS = 10_000;

export interface TokenBucketEntry {
  tokens: number;
  lastRefill: number;
  capacity: number;
}

export type RateLimitEntry = TokenBucketEntry;

export type RateUnit = "ms" | "s" | "m" | "h" | "d";
export type RateTuple = [number, RateUnit] | [number, string] | [number, number];

export interface CookieRateLimitOptions {
  name: string;
  secret?: string | (() => string);
  rate?: RateTuple;
  preflight?: boolean;
}

export interface RateLimiterOptions {
  IP?: RateTuple;
  IPUA?: RateTuple;
  cookie?: CookieRateLimitOptions;
  rates?: {
    IP?: RateTuple;
    IPUA?: RateTuple;
    cookie?: CookieRateLimitOptions;
  };
  maxRequests?: number;
  windowMs?: number;
}

/** Fast sync hash for rate-limit bucket keys (not cryptographic). */
export function hashClientKeySync(input: string): string {
  if (typeof Bun !== "undefined" && typeof Bun.hash === "function") {
    return Bun.hash(input).toString(16);
  }
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

/**
 * LRU-correct bounded bucket update: delete-then-set so an active key's window
 * reset REFRESHES its iteration position. Without the refresh, busy keys
 * inserted early stay at the FRONT of the Map and get evicted first under
 * churn — resetting their counts mid-window (rate-limit bypass).
 */
function setBoundedBucket(
  map: Map<string, TokenBucketEntry>,
  key: string,
  bucket: TokenBucketEntry,
): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= MAX_TRACKED_BUCKETS) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) map.delete(oldestKey);
  }
  map.set(key, bucket);
}

function checkMemoryTokenBucket(
  map: Map<string, TokenBucketEntry>,
  key: string,
  capacity: number,
  windowMs: number,
  cost: number,
  now: number,
): { allowed: boolean; remaining: number; resetTime: number; retryAfterSeconds: number } {
  let bucket = map.get(key);
  const refillRatePerMs = capacity / windowMs;

  if (!bucket) {
    bucket = { tokens: capacity, lastRefill: now, capacity };
    setBoundedBucket(map, key, bucket);
  } else {
    const elapsed = Math.max(0, now - bucket.lastRefill);
    bucket.capacity = capacity;
    bucket.tokens = Math.min(capacity, bucket.tokens + elapsed * refillRatePerMs);
    bucket.lastRefill = now;
  }

  if (bucket.tokens >= cost) {
    bucket.tokens -= cost;
    const remaining = Math.max(0, Math.floor(bucket.tokens));
    const used = capacity - bucket.tokens;
    const resetTime = Math.max(1, Math.ceil(used / (capacity / (windowMs / 1000))));
    return { allowed: true, remaining, resetTime, retryAfterSeconds: 0 };
  }
  const missing = cost - bucket.tokens;
  const retryAfterSeconds = Math.max(1, Math.ceil(missing / (capacity / (windowMs / 1000))));
  return { allowed: false, remaining: 0, resetTime: retryAfterSeconds, retryAfterSeconds };
}

function parseRateTuple(rate?: RateTuple): { max: number; windowMs: number } | null {
  if (!rate || !Array.isArray(rate) || rate.length < 2) return null;
  const count = Number(rate[0]) || 1;
  const unit = rate[1];
  let windowMs = DEFAULT_WINDOW_MS;
  if (typeof unit === "number") {
    windowMs = unit;
  } else if (typeof unit === "string") {
    switch (unit.toLowerCase()) {
      case "ms":
        windowMs = 1;
        break;
      case "s":
        windowMs = 1000;
        break;
      case "m":
        windowMs = 60_000;
        break;
      case "h":
        windowMs = 3600_000;
        break;
      case "d":
        windowMs = 86400_000;
        break;
      default:
        windowMs = 60_000;
        break;
    }
  }
  return { max: count, windowMs };
}

/**
 * Lightweight, zero-dependency endpoint & action rate limiter.
 * Replaces external `sveltekit-rate-limiter` with unified IP resolution and fast sync hashing.
 */
export class RateLimiter {
  private _buckets = new Map<string, RateLimitEntry>();
  private _ipRule: { max: number; windowMs: number } | null;
  private _ipUaRule: { max: number; windowMs: number } | null;
  private _cookieRule: { name: string; max: number; windowMs: number } | null = null;
  private _resolveCookieSecret: (() => string) | null = null;

  constructor(options: RateLimiterOptions = {}) {
    const ipRate = options.IP ?? options.rates?.IP;
    this._ipRule = parseRateTuple(ipRate);

    const ipUaRate = options.IPUA ?? options.rates?.IPUA;
    this._ipUaRule = parseRateTuple(ipUaRate);

    const cookieOpts = options.cookie ?? options.rates?.cookie;
    if (cookieOpts?.secret) {
      const secret = cookieOpts.secret;
      this._resolveCookieSecret = typeof secret === "function" ? secret : () => secret;
    }
    if (cookieOpts?.name) {
      const parsed = parseRateTuple(cookieOpts.rate) ?? { max: 100, windowMs: DEFAULT_WINDOW_MS };
      this._cookieRule = {
        name: cookieOpts.name,
        max: parsed.max,
        windowMs: parsed.windowMs,
      };
    }

    if (!this._ipRule && !this._ipUaRule && !this._cookieRule) {
      this._ipRule = {
        max: options.maxRequests ?? 100,
        windowMs: options.windowMs ?? DEFAULT_WINDOW_MS,
      };
    }
  }

  public async isLimited(event: RequestEvent, _extraData?: unknown): Promise<boolean> {
    const res = await this.check(event);
    return res.limited;
  }

  public async check(
    event: RequestEvent,
    _extraData?: unknown,
  ): Promise<{ limited: boolean; reason?: "IP" | "IPUA" | "cookie" | string }> {
    const now = Date.now();
    const rawIp = getClientIp(event) || "unknown";

    // Validate the shared cookie secret lazily so a production build does not
    // require runtime secrets while a misconfigured server still fails closed.
    if (this._resolveCookieSecret) {
      this._resolveCookieSecret();
    }

    // 1. IP rule check (Token-Bucket)
    if (this._ipRule) {
      const key = hashClientKeySync(`ip:${rawIp}`);
      const res = checkMemoryTokenBucket(
        this._buckets,
        key,
        this._ipRule.max,
        this._ipRule.windowMs,
        1,
        now,
      );
      if (!res.allowed) {
        return { limited: true, reason: "IP" };
      }
    }

    // 2. IP + User-Agent rule check (Token-Bucket)
    if (this._ipUaRule) {
      const ua = event.request.headers.get("user-agent") || "";
      const key = hashClientKeySync(`ipua:${rawIp}:${ua}`);
      const res = checkMemoryTokenBucket(
        this._buckets,
        key,
        this._ipUaRule.max,
        this._ipUaRule.windowMs,
        1,
        now,
      );
      if (!res.allowed) {
        return { limited: true, reason: "IPUA" };
      }
    }

    // 3. Cookie rule check (Token-Bucket)
    if (this._cookieRule) {
      let cookieVal = event.cookies.get(this._cookieRule.name);
      if (!cookieVal) {
        cookieVal = hashClientKeySync(`${rawIp}:${now}`);
        try {
          event.cookies.set(this._cookieRule.name, cookieVal, {
            path: "/",
            httpOnly: true,
            sameSite: "lax",
            secure: event.url.protocol === "https:",
          });
        } catch (error) {
          logger.debug("[rate-limiter] suppressed cookie set error", error);
        }
      }
      const key = hashClientKeySync(`cookie:${this._cookieRule.name}:${cookieVal}`);
      const res = checkMemoryTokenBucket(
        this._buckets,
        key,
        this._cookieRule.max,
        this._cookieRule.windowMs,
        1,
        now,
      );
      if (!res.allowed) {
        return { limited: true, reason: "cookie" };
      }
    }

    return { limited: false };
  }

  public async clear(): Promise<void> {
    this._buckets.clear();
  }
}
