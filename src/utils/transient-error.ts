/**
 * @file src/utils/transient-error.ts
 * @description Shared pure classifier for transient infrastructure and platform errors.
 *
 * Features:
 * - Classifies transient network/socket resets, broken pipes, timeouts, and DNS blips
 * - Classifies database/SQLite transient contention, deadlocks, and pool/connection teardown
 * - Classifies Vite/runtime teardown and module-runner shutdown errors
 * - Walks bounded `cause`, `originalError`, and `AggregateError.errors` chains with cycle protection
 * - Zero runtime dependencies, no `any`, safe across cache, loader, and service layers
 */

/** Maximum nested `cause` / `errors` depth inspected before stopping. */
const MAX_ERROR_DEPTH = 8;

/** Error codes that specifically indicate runtime/dev-runner teardown. */
const RUNTIME_TEARDOWN_CODES = new Set<string>(["ERR_CLOSED_MESSAGE_PORT"]);

/** Error codes that indicate transient network, socket, DB contention, or shutdown failures. */
const TRANSIENT_ERROR_CODES = new Set<string>([
  // Network / socket resets & broken pipes
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "ECONNREFUSED",
  "EAI_AGAIN",
  "UND_ERR_SOCKET",
  "ECONNABORTED",
  "ERR_CLOSED_MESSAGE_PORT",
  // Database / SQLite transient contention & shutdown
  "SQLITE_BUSY",
  "SQLITE_LOCKED",
  "57P01",
  "57P03",
  "40001",
  "ER_LOCK_DEADLOCK",
  "PROTOCOL_CONNECTION_LOST",
]);

const RUNTIME_TEARDOWN_MESSAGE_RE =
  /module runner has been closed|vite module runner|the server is being restarted|server is closing|server is closed|err_closed_message_port/i;

const TRANSIENT_PLATFORM_MESSAGE_RE =
  /\b(?:ECONNRESET|EPIPE|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|UND_ERR_SOCKET|SQLITE_BUSY|SQLITE_LOCKED|57P01|57P03|ER_LOCK_DEADLOCK|ERR_CLOSED_MESSAGE_PORT)\b|\bAbortError\b|database is locked|connection terminated unexpectedly|pool is closed|client has already been connected|client is closed|socket closed unexpectedly/i;

interface ErrorLike {
  name?: unknown;
  message?: unknown;
  code?: unknown;
  errno?: unknown;
  sqlState?: unknown;
  cause?: unknown;
  originalError?: unknown;
  errors?: unknown;
}

function hasMatchingCode(err: ErrorLike, codes: ReadonlySet<string>): boolean {
  if (typeof err.code === "string" && codes.has(err.code.toUpperCase())) return true;
  if (typeof err.errno === "string" && codes.has(err.errno.toUpperCase())) return true;
  if (typeof err.sqlState === "string" && codes.has(err.sqlState.toUpperCase())) return true;
  return false;
}

function matchesErrorChain(root: unknown, matchLeaf: (value: unknown) => boolean): boolean {
  if (root === null || root === undefined) return false;
  // Fast path: primitives (strings, numbers, booleans) — zero allocations.
  if (typeof root !== "object") {
    return matchLeaf(root);
  }
  if (matchLeaf(root)) return true;

  const first = root as ErrorLike;
  const hasNested =
    first.cause !== undefined || first.originalError !== undefined || Array.isArray(first.errors);
  if (!hasNested) return false;

  const visited = new Set<object>([root]);
  const stack: Array<{ value: unknown; depth: number }> = [];

  const enqueue = (value: unknown, depth: number): void => {
    if (value === null || value === undefined || depth > MAX_ERROR_DEPTH) return;
    if (typeof value === "object") {
      if (visited.has(value)) return;
      visited.add(value);
    }
    stack.push({ value, depth });
  };

  enqueue(first.cause, 1);
  enqueue(first.originalError, 1);
  if (Array.isArray(first.errors)) {
    for (let i = 0; i < first.errors.length; i++) {
      enqueue(first.errors[i], 1);
    }
  }

  while (stack.length > 0) {
    const current = stack.pop()!;
    if (matchLeaf(current.value)) return true;
    if (typeof current.value !== "object" || current.value === null) continue;
    const nextDepth = current.depth + 1;
    if (nextDepth > MAX_ERROR_DEPTH) continue;
    const node = current.value as ErrorLike;
    enqueue(node.cause, nextDepth);
    enqueue(node.originalError, nextDepth);
    if (Array.isArray(node.errors)) {
      for (let i = 0; i < node.errors.length; i++) {
        enqueue(node.errors[i], nextDepth);
      }
    }
  }

  return false;
}

function isRuntimeTeardownLeaf(value: unknown): boolean {
  if (typeof value === "string") {
    return value.length > 0 && RUNTIME_TEARDOWN_MESSAGE_RE.test(value);
  }
  if (typeof value !== "object" || value === null) return false;
  const err = value as ErrorLike;
  if (hasMatchingCode(err, RUNTIME_TEARDOWN_CODES)) return true;
  return typeof err.message === "string" && RUNTIME_TEARDOWN_MESSAGE_RE.test(err.message);
}

function isTransientPlatformLeaf(value: unknown): boolean {
  if (typeof value === "string") {
    return (
      value.length > 0 &&
      (TRANSIENT_PLATFORM_MESSAGE_RE.test(value) || RUNTIME_TEARDOWN_MESSAGE_RE.test(value))
    );
  }
  if (typeof value !== "object" || value === null) return false;
  const err = value as ErrorLike;
  if (err.name === "AbortError") return true;
  if (hasMatchingCode(err, TRANSIENT_ERROR_CODES)) return true;
  if (typeof err.message === "string") {
    return (
      TRANSIENT_PLATFORM_MESSAGE_RE.test(err.message) ||
      RUNTIME_TEARDOWN_MESSAGE_RE.test(err.message)
    );
  }
  return false;
}

/**
 * Returns `true` when `err` (or a nested `cause`/`originalError`/`AggregateError.errors`
 * entry) indicates Vite dev-runner or runtime teardown rather than a persistent failure.
 */
export function isRuntimeTeardownError(err: unknown): boolean {
  return matchesErrorChain(err, isRuntimeTeardownLeaf);
}

/**
 * Classifies transient infrastructure and platform errors (network/socket resets,
 * database contention/teardown, and Vite/runtime shutdown) across an error and
 * its bounded `cause` chain.
 */
export function isTransientPlatformError(err: unknown): boolean {
  return matchesErrorChain(err, isTransientPlatformLeaf);
}
