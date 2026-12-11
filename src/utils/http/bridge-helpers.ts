/**
 * @file src/utils/http/bridge-helpers.ts
 * @description Fast-lane JSON response helpers shared by the SDK HTTP write bridge
 * and the API route handlers.
 *
 * These helpers build responses only; they must not import from `src/routes/**`
 * or `src/hooks/**` or the SDK write bridge pulls the whole request pipeline
 * into every consumer's module graph.
 */

import type { RequestEvent } from "@sveltejs/kit";

/**
 * Minimal `Headers` implementation over a plain record for the fast-lane path.
 *
 * The raw transport bypasses `Response`, so the read lane builds a duck-typed
 * response object instead. That object is later consumed by
 * `responseToLaneResult()`, which merges the LIVE headers over the snapshot —
 * i.e. it calls `forEach`. A facade exposing only `get`/`set` made that merge
 * throw (`forEach is not a function`), and the registry swallowed the error and
 * served the request through the bridged pipeline: the read lane silently
 * degraded on every warm turbo hit. Implement the surface consumers actually
 * use, with WHATWG semantics (lower-cased names, per-name value join).
 */
class FastHeaders {
  public readonly __backingRecord: Record<string, string | string[]>;

  constructor(record: Record<string, string | string[]>) {
    this.__backingRecord = record;
  }

  private _value(key: string): string {
    const v = this.__backingRecord[key];
    return Array.isArray(v) ? v.join(", ") : (v ?? "");
  }

  get(name: string): string | null {
    const rec = this.__backingRecord;
    let v = rec[name];
    if (v === undefined) v = rec[name.toLowerCase()];
    return v === undefined ? null : Array.isArray(v) ? v.join(", ") : v;
  }

  set(name: string, v: string): void {
    this.__backingRecord[name.toLowerCase()] = String(v);
  }

  append(name: string, v: string): void {
    const rec = this.__backingRecord;
    const key = name.toLowerCase();
    const current = rec[key];
    if (current === undefined) rec[key] = v;
    else if (Array.isArray(current)) current.push(v);
    else rec[key] = [current, v];
  }

  has(name: string): boolean {
    const rec = this.__backingRecord;
    return rec[name] !== undefined || rec[name.toLowerCase()] !== undefined;
  }

  delete(name: string): void {
    delete this.__backingRecord[name.toLowerCase()];
  }

  forEach(callback: (v: string, k: string) => void): void {
    const rec = this.__backingRecord;
    for (const key in rec) {
      if (Object.hasOwn(rec, key)) callback(this._value(key), key);
    }
  }

  *entries(): IterableIterator<[string, string]> {
    const rec = this.__backingRecord;
    for (const key in rec) {
      if (Object.hasOwn(rec, key)) yield [key, this._value(key)];
    }
  }

  *keys(): IterableIterator<string> {
    const rec = this.__backingRecord;
    for (const key in rec) {
      if (Object.hasOwn(rec, key)) yield key;
    }
  }

  *values(): IterableIterator<string> {
    const rec = this.__backingRecord;
    for (const key in rec) {
      if (Object.hasOwn(rec, key)) yield this._value(key);
    }
  }

  [Symbol.iterator](): IterableIterator<[string, string]> {
    return this.entries();
  }
}

export function createFastHeaders(record: Record<string, string | string[]>): Headers {
  return new FastHeaders(record) as unknown as Headers;
}

export const STATIC_JSON_HEADERS = { "content-type": "application/json" } as const;

/**
 * Monomorphic prototype-based Response facade for fast-lane JSON responses.
 * Avoids allocating per-response `text`/`json` async closures on every hot
 * create, update, GraphQL, and collection read response.
 */
export class FastLaneJsonResponse {
  public readonly status: number;
  public readonly ok: boolean;
  public readonly headers: Headers;
  public readonly __fastHeaders: Record<string, string>;
  public readonly __fastBody: string | Uint8Array;
  public readonly __securityHeadersApplied: boolean;
  private readonly _rawText: string | undefined;

  constructor(
    status: number,
    headers: Record<string, string>,
    body: string | Uint8Array,
    securityHeadersApplied = false,
    rawText?: string,
  ) {
    this.status = status;
    this.ok = status >= 200 && status < 300;
    this.headers = createFastHeaders(headers);
    this.__fastHeaders = headers;
    this.__fastBody = body;
    this.__securityHeadersApplied = securityHeadersApplied;
    this._rawText = rawText;
  }

  text(): Promise<string> {
    if (this._rawText !== undefined) return Promise.resolve(this._rawText);
    const body = this.__fastBody;
    return Promise.resolve(typeof body === "string" ? body : Buffer.from(body).toString("utf8"));
  }

  json(): Promise<unknown> {
    const str =
      this._rawText !== undefined
        ? this._rawText
        : typeof this.__fastBody === "string"
          ? this.__fastBody
          : Buffer.from(this.__fastBody).toString("utf8");
    return Promise.resolve(JSON.parse(str));
  }
}

export const STATIC_ENVELOPES = {
  SUCCESS_NULL: '{"success":true,"data":null}',
  SUCCESS_EMPTY_ARRAY: '{"success":true,"data":[]}',
  SUCCESS_EMPTY_OBJECT: '{"success":true,"data":{}}',
  SUCCESS_TRUE: '{"success":true,"data":true}',
} as const;

/**
 * Fast byte length calculator: avoids C++ Buffer.byteLength overhead
 * for small ASCII JSON strings, while using SIMD-accelerated Buffer.byteLength
 * for larger payloads (>= 1KB) to avoid JS loop overhead on huge data loads.
 */
export function getFastByteLength(str: string): number {
  const len = str.length;
  if (len >= 1024) {
    return Buffer.byteLength(str, "utf8");
  }
  for (let i = 0; i < len; i++) {
    if (str.charCodeAt(i) > 127) {
      return Buffer.byteLength(str, "utf8");
    }
  }
  return len;
}

/**
 * High-performance JSON response builder for pre-serialized or schema-fast payloads.
 * Bypasses intermediate wrapping object allocations.
 */
export function fastSuccessResponse(
  event: RequestEvent,
  serializedData: string,
  rawData?: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  const serialized =
    serializedData === "null"
      ? STATIC_ENVELOPES.SUCCESS_NULL
      : serializedData === "[]"
        ? STATIC_ENVELOPES.SUCCESS_EMPTY_ARRAY
        : serializedData === "{}"
          ? STATIC_ENVELOPES.SUCCESS_EMPTY_OBJECT
          : serializedData === "true"
            ? STATIC_ENVELOPES.SUCCESS_TRUE
            : `{"success":true,"data":${serializedData}}`;
  if (event?.locals) {
    // Same-response fast-path stash consumed by token-resolution/ETag middleware;
    // locals is never serialized into responses or logs (handleApiError/handleError
    // scrub in production).
    // codeql[js/stack-trace-exposure]
    const locals = event.locals as { apiData?: unknown; apiBody?: string };
    locals.apiData = rawData;
    locals.apiBody = serialized;
  }
  const byteLen = getFastByteLength(serialized);
  const headers: Record<string, string> = extraHeaders
    ? {
        ...STATIC_JSON_HEADERS,
        "content-length": String(byteLen),
        ...extraHeaders,
      }
    : {
        ...STATIC_JSON_HEADERS,
        "content-length": String(byteLen),
      };

  if ((event?.locals as { __isFastLane?: boolean } | undefined)?.__isFastLane === true) {
    return new FastLaneJsonResponse(status, headers, serialized) as unknown as Response;
  }

  const res = new Response(serialized, {
    status,
    headers,
  });
  (res as unknown as { __fastBody?: string }).__fastBody = serialized;
  (res as unknown as { __fastHeaders?: Record<string, string> }).__fastHeaders = headers;
  return res;
}
