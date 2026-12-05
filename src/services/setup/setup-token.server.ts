/**
 * @file src/services/setup/setup-token.server.ts
 * @description Optional `SETUP_TOKEN` gate + process-wide completion lock for first install.
 *
 * On a fresh install whoever reaches `/setup` first is normally treated as the
 * administrator. Deployments that expose the instance before setup completes can
 * require a shared secret instead:
 *
 * - Set `SETUP_TOKEN` in the environment. The browser wizard is unlocked once via
 *   `/setup?setup_token=<SETUP_TOKEN>`: `+page.server.ts` exchanges the raw token
 *   for an HttpOnly HMAC proof cookie (see {@link createSetupTokenProof}), so the
 *   secret never appears in subsequent wizard payloads.
 * - Headless callers send `x-setup-token` (or a `setupToken` JSON/form field on
 *   the REST endpoint).
 * - Unset `SETUP_TOKEN` after setup — once an administrator exists, the setup
 *   routes are closed post-install anyway.
 *
 * ### Remote setup fail-closed
 *
 * With no `SETUP_TOKEN`, only loopback clients may drive the wizard. A client
 * address that is not `127.0.0.1`, `::1`, `0:0:0:0:0:0:0:1`, `::ffff:127.0.0.1`,
 * `::ffff:7f00:1`, or `localhost` is blocked unless `ALLOW_REMOTE_SETUP=1` is
 * set. An address the adapter cannot
 * resolve is treated as remote. A configured `SETUP_TOKEN` keeps the existing
 * token gate and lifts the loopback restriction (the token is the credential).
 *
 * Completion is also serialized: the "any admin exists?" check is not atomic with
 * admin creation, so two concurrent completions (remote command + REST API) could
 * both pass it. Every completion path wraps its critical section in
 * {@link withSetupCompletionLock}, a process-wide promise-chain mutex.
 *
 * ### Features:
 * - Backward compatible: no `SETUP_TOKEN` ⇒ every verification returns true
 * - Remote setup blocked unless loopback or `ALLOW_REMOTE_SETUP=1`
 * - Timing-safe, exact-length comparison of UTF-8 token buffers
 * - HMAC-SHA-256 proof cookie (fixed domain string) for the browser wizard
 * - `raise()`-based request gate with `SETUP_TOKEN_INVALID`
 * - Shared promise-chain lock that serializes and never poisons on failure
 */
import { createHmac } from "node:crypto";
import { raise } from "@utils/error-handling";
import { timingSafeStringEqual } from "@utils/native-utils";

/** Browser proof-cookie name. Holds an HMAC of a fixed domain string, never the token. */
export const SETUP_TOKEN_COOKIE = "setup_token";
/** Proof cookie lifetime in seconds (covers a full wizard run). */
export const SETUP_TOKEN_COOKIE_MAX_AGE = 600;

const SETUP_TOKEN_HEADER = "x-setup-token";
/** Fixed message signed by the proof cookie — changing it invalidates old proofs. */
const SETUP_TOKEN_PROOF_DOMAIN = "sveltycms:setup-token-proof:v1";

/** Runtime env read (never frozen at module load, so tests/HMR can change it). */
function getConfiguredSetupToken(): string | null {
  const token = process.env.SETUP_TOKEN?.trim();
  return token && token.length > 0 ? token : null;
}

/** True when the deployment requires a setup token for the first-install flow. */
export function isSetupTokenRequired(): boolean {
  return getConfiguredSetupToken() !== null;
}

/**
 * Verifies a raw token against `SETUP_TOKEN`.
 * No configured token ⇒ true (backward compatible). Missing/empty token ⇒ false.
 */
export function verifySetupToken(provided: string | null | undefined): boolean {
  const expected = getConfiguredSetupToken();
  if (!expected) return true;
  if (typeof provided !== "string" || provided.length === 0) return false;
  return timingSafeStringEqual(provided, expected);
}

/** Request-facing gate: throws a 403 `AppError` when the token is required and invalid. */
export function assertSetupToken(provided: string | null | undefined): void {
  if (!verifySetupToken(provided)) {
    raise(403, "Invalid setup token", "SETUP_TOKEN_INVALID");
  }
}

// ── Remote setup gate ────────────────────────────────────────────────────────

/** Strips an optional `[]` wrapper from an IPv6 literal (`[::1]`). */
const EDGE_BRACKET_RE = /^\[|\]$/g;

/**
 * True for the loopback spellings a local dev server, E2E harness, or same-host
 * proxy may report. Anything else (including `undefined`) is remote.
 */
export function isLoopbackSetupAddress(clientAddress: string | null | undefined): boolean {
  if (typeof clientAddress !== "string") return false;
  const address = clientAddress.trim().toLowerCase().replace(EDGE_BRACKET_RE, "");
  return (
    address === "127.0.0.1" ||
    address === "::1" ||
    address === "0:0:0:0:0:0:0:1" ||
    address === "::ffff:127.0.0.1" ||
    address === "::ffff:7f00:1" ||
    address === "localhost"
  );
}

/**
 * Resolves `event.getClientAddress()` without trusting an absent/throwing
 * adapter. A `null` result is treated as remote by
 * {@link isRemoteSetupBlocked} — fail closed, never open.
 */
export function resolveSetupClientAddress(
  getClientAddress: (() => string | null | undefined) | undefined,
): string | null {
  if (typeof getClientAddress !== "function") return null;
  try {
    // Normalise once: the gate always lowercases/trims again, and a trimmed
    // address is also what the log/diagnostic surfaces should show.
    const address = getClientAddress()?.trim();
    return address && address.length > 0 ? address : null;
  } catch {
    // catch-allow: fail closed — an unresolvable client address is treated as remote.
    return null;
  }
}

export interface SetupAccessOptions {
  /** Setup already finished ⇒ the post-install gates own access, not this one. */
  setupComplete?: boolean;
}

/**
 * True when setup access must be refused: setup is still incomplete, no
 * `SETUP_TOKEN` is configured, `ALLOW_REMOTE_SETUP` is not `1`, and the client
 * is not loopback. A configured token keeps the existing token gate unchanged.
 */
export function isRemoteSetupBlocked(
  clientAddress: string | null | undefined,
  options: SetupAccessOptions = {},
): boolean {
  if (options.setupComplete === true) return false;
  if (getConfiguredSetupToken() !== null) return false;
  if (process.env.ALLOW_REMOTE_SETUP === "1") return false;
  return !isLoopbackSetupAddress(clientAddress);
}

/** Request-facing remote gate: throws a 403 `SETUP_REMOTE_BLOCKED` `AppError`. */
export function assertSetupAccessAllowed(
  clientAddress: string | null | undefined,
  options: SetupAccessOptions = {},
): void {
  if (!isRemoteSetupBlocked(clientAddress, options)) return;
  raise(
    403,
    "Remote setup is disabled. Set SETUP_TOKEN or ALLOW_REMOTE_SETUP=1 to allow setup from a non-loopback address.",
    "SETUP_REMOTE_BLOCKED",
  );
}

// ── Process-wide completion lock ─────────────────────────────────────────────

let setupCompletionTail: Promise<unknown> = Promise.resolve();

/**
 * Serializes setup completion across every importer in this process. The remote
 * command and the REST API share this module instance, so their completion
 * critical sections cannot interleave. Rejections propagate to the caller but are
 * swallowed on the internal tail so one failed attempt cannot poison later ones.
 */
export function withSetupCompletionLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = setupCompletionTail.then(() => fn());
  setupCompletionTail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

// ── Browser proof cookie ─────────────────────────────────────────────────────

/**
 * Derives the proof-cookie value: HMAC-SHA-256 keyed by the configured token over
 * a fixed domain string. Returns `""` when no token is configured or `token` does
 * not match it (callers only invoke this after verification).
 */
export function createSetupTokenProof(token: string): string {
  const configured = getConfiguredSetupToken();
  if (!configured || !verifySetupToken(token)) return "";
  return createHmac("sha256", configured).update(SETUP_TOKEN_PROOF_DOMAIN).digest("hex");
}

/**
 * Verifies a proof-cookie value by recomputing the HMAC from the current env.
 * No configured token ⇒ true (the gate is off).
 */
export function verifySetupTokenProof(cookieValue: string | null | undefined): boolean {
  const configured = getConfiguredSetupToken();
  if (!configured) return true;
  if (typeof cookieValue !== "string" || cookieValue.length === 0) return false;
  const expected = createHmac("sha256", configured).update(SETUP_TOKEN_PROOF_DOMAIN).digest("hex");
  return timingSafeStringEqual(cookieValue, expected);
}

/**
 * Reads the setup credential from a request: `x-setup-token` wins, then the proof
 * cookie. A valid proof resolves to the configured token so downstream
 * `verifySetupToken()` checks accept it without ever sending the secret to the
 * client. Returns `null` when neither credential is present (or the proof is stale).
 */
export function readSetupTokenFromRequest(
  request: Request,
  cookies?: { get(name: string): string | undefined },
): string | null {
  // Partial test doubles may omit `headers`; real Request objects always have it.
  const headerToken = request.headers?.get?.(SETUP_TOKEN_HEADER);
  if (headerToken) return headerToken;

  const proof = cookies?.get?.(SETUP_TOKEN_COOKIE);
  if (!proof || !verifySetupTokenProof(proof)) return null;
  return getConfiguredSetupToken();
}
