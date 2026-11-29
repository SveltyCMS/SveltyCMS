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
 * Completion is also serialized: the "any admin exists?" check is not atomic with
 * admin creation, so two concurrent completions (remote command + REST API) could
 * both pass it. Every completion path wraps its critical section in
 * {@link withSetupCompletionLock}, a process-wide promise-chain mutex.
 *
 * ### Features:
 * - Backward compatible: no `SETUP_TOKEN` ⇒ every verification returns true
 * - Timing-safe, exact-length comparison of UTF-8 token buffers
 * - HMAC-SHA-256 proof cookie (fixed domain string) for the browser wizard
 * - `raise()`-based request gate with `SETUP_TOKEN_INVALID`
 * - Shared promise-chain lock that serializes and never poisons on failure
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { raise } from "@utils/error-handling";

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

function timingSafeStringEqual(a: string, b: string): boolean {
  const aBuffer = Buffer.from(a, "utf8");
  const bBuffer = Buffer.from(b, "utf8");
  // Length is not secret (it is attacker-visible via the token they supplied),
  // but timingSafeEqual throws on different lengths — reject before comparing.
  if (aBuffer.length !== bBuffer.length) return false;
  return timingSafeEqual(aBuffer, bBuffer);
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
