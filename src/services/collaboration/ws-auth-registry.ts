/**
 * @file src/services/collaboration/ws-auth-registry.ts
 * @description Cross-bundle WebSocket authentication bridge.
 *
 * `yjs-sync-server.ts` is bundled separately from the SvelteKit app (esbuild →
 * `build/yjs-sync-server.js`), so it cannot import app internals — but it runs
 * in the same Node process (mounted by `index.cjs`). The app registers its
 * authenticator here at boot; the registry stores it on `globalThis` (shared
 * process state) so the standalone WS bundle can enforce session validation at
 * upgrade time. Fail-closed: if no authenticator is registered, upgrades are
 * rejected.
 *
 * ### Features:
 * - process-global bridge between the app bundle and the WS bundle
 * - process-global connection tracker bridge (per-IP limit + graceful shutdown)
 * - fail-closed default (no authenticator ⇒ 401)
 * - no runtime dependencies (safe for both bundle graphs)
 */

export interface WsAuthResult {
  /** Resolved user id (authoritative). */
  userId: string;
  /** Resolved tenant id (authoritative when present). */
  tenantId: string | null;
  /** Verified peer address resolved from the transport (never a header). */
  clientIp?: string;
}

export type WsAuthenticator = (request: {
  url?: string;
  headers: Record<string, string | string[] | undefined>;
  clientIp?: string;
}) => Promise<WsAuthResult | null>;

/**
 * Connection tracker registered by the app bundle so the separately-bundled
 * yjs server can feed the app's `activeConnections` set (per-IP limit and
 * graceful-shutdown close frames).
 */
export interface WsConnectionTracker {
  open(ws: unknown, clientIp?: string): void;
  close(ws: unknown): void;
}

const KEY = "__SVELTY_WS_AUTH__";
const TRACKER_KEY = "__SVELTY_WS_CONNECTION_TRACKER__";

/** Registers the app-side authenticator (called once at server boot). */
export function registerWsAuthenticator(fn: WsAuthenticator | null): void {
  (globalThis as Record<string, unknown>)[KEY] = fn;
}

/** Reads the authenticator (called per upgrade from the WS bundle). */
export function getWsAuthenticator(): WsAuthenticator | null {
  return ((globalThis as Record<string, unknown>)[KEY] as WsAuthenticator | null) ?? null;
}

/** Registers the app-side connection tracker (called once at server boot). */
export function registerWsConnectionTracker(fn: WsConnectionTracker | null): void {
  (globalThis as Record<string, unknown>)[TRACKER_KEY] = fn;
}

/** Reads the connection tracker (called per connection from the WS bundle). */
export function getWsConnectionTracker(): WsConnectionTracker | null {
  return (
    ((globalThis as Record<string, unknown>)[TRACKER_KEY] as WsConnectionTracker | null) ?? null
  );
}
