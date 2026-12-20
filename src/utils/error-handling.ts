/**
 * @file src/utils/error-handling.ts
 * @description Centralized error handling logic and types for the API.
 *
 * ### Hardening (audit 2026-07):
 * - Production scrubs raw system errors to prevent infrastructure leakage
 * - Valibot path parsing handles numeric array indices gracefully
 * - `getErrorMessage` guards against cyclic references via WeakSet
 * - `isHttpError` checks `body` for cross-bundle resilience
 * - `AppError` constructor captures stack traces via `Error.captureStackTrace`
 */

import { isRedirect, type RequestEvent, type HttpError } from "@sveltejs/kit";
import { logger } from "./logger.ts";
import type { GenericSchema, ValiError } from "valibot";

const isDev = (() => {
  try {
    return (
      (import.meta as ImportMeta & { env?: { DEV?: boolean } }).env?.DEV ||
      process.env.NODE_ENV === "development"
    );
  } catch {
    return false;
  }
})();

// ─── Standardized response types ────────────────────────────────────────

/**
 * Canonical application error codes for API and service layers.
 * Using an open string literal union to ensure strict autocompletion
 * while maintaining forward and plugin extensibility.
 */
export type KnownAppErrorCode =
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "BAD_REQUEST"
  | "VALIDATION_FAILED"
  | "VALIDATION_ERROR"
  | "CONFLICT"
  | "RATE_LIMITED"
  | "REAUTH_REQUIRED"
  | "INVALID_PASSWORD"
  | "PASSWORD_REQUIRED"
  | "INVALID_BATCH_ACTION"
  | "INVALID_BATCH_IDS"
  | "BATCH_FAILED"
  | "CSRF_VIOLATION"
  | "API_ENDPOINT_NOT_AVAILABLE"
  | "INVALID_HANDLER_RESPONSE"
  | "METHOD_NOT_ALLOWED"
  | "INTERNAL_ERROR"
  | "INTERNAL_SERVER_ERROR"
  | "UNEXPECTED_SYSTEM_ERROR"
  | "FIELD_ENCRYPTION_UNAVAILABLE"
  | "FIELD_ENCRYPTION_FAILED"
  | "ENCRYPTED_FIELD_NOT_QUERYABLE"
  | "VERSION_CONFLICT"
  | "FILTER_UNKNOWN_FIELD";

export type AppErrorCode = KnownAppErrorCode | (string & {});

export interface ValidationFieldError {
  path: string;
  message: string;
  rule?: string;
}

export interface ApiErrorResponse {
  code: AppErrorCode;
  /** Structured, non-sensitive context (e.g. `{ currentVersion }` on a 409). */
  details?: unknown;
  fieldErrors?: ValidationFieldError[];
  issues?: string[];
  message: string;
  stack?: string;
  success: false;
}

/**
 * Custom Application Error class.
 */
export class AppError extends Error {
  public readonly status: number;
  public readonly code: AppErrorCode;
  public readonly details?: unknown;
  public readonly originalError?: unknown;

  constructor(
    message: string,
    status = 500,
    code: AppErrorCode | unknown = "INTERNAL_ERROR",
    details?: unknown,
  ) {
    super(message);
    this.name = "AppError";
    this.status = status;

    // Preserve V8 stack traces in environments that support it
    if (Error.captureStackTrace) {
      Error.captureStackTrace(this, this.constructor);
    }

    if (typeof code === "string") {
      this.code = code as AppErrorCode;
      if (details instanceof Error) {
        this.originalError = details;
      }
      this.details = details;
    } else {
      this.code = "INTERNAL_ERROR";
      this.originalError = code;
      this.details = details;
    }
  }
}

// ─── Type guards ────────────────────────────────────────────────────────

function isValiError(err: unknown): err is ValiError<GenericSchema> {
  return (
    typeof err === "object" &&
    err !== null &&
    "name" in err &&
    err.name === "ValiError" &&
    "issues" in err &&
    Array.isArray((err as Record<string, unknown>).issues)
  );
}

function issuePathOf(issue: ValiError<GenericSchema>["issues"][number]): string {
  if (!issue.path) return "";
  return issue.path
    .map((p) => p.key)
    .filter((key) => key !== undefined && key !== null)
    .join(".");
}

/**
 * Formats Valibot issues into clean messages, supporting nested objects
 * and numeric array index keys (e.g., "users.0.email").
 */
function formatValibotIssues(err: ValiError<GenericSchema>): string[] {
  return err.issues.map((issue) => {
    const pathKeys = issuePathOf(issue);
    return pathKeys ? `${pathKeys}: ${issue.message}` : issue.message;
  });
}

function formatValibotFieldErrors(err: ValiError<GenericSchema>): ValidationFieldError[] {
  return err.issues.map((issue) => ({
    path: issuePathOf(issue),
    message: issue.message,
    rule: issue.type || issue.kind || undefined,
  }));
}

// ─── Static envelopes (production fast paths) ───────────────────────────

/**
 * Pre-serialized 401/403 envelopes — no per-request `JSON.stringify`.
 *
 * 🚀 `content-length` is mandatory on these two: `handleCompression` reads the
 * header to size-gate. A missing length means "unknown size", which skips BOTH
 * the `< MIN_COMPRESSION_SIZE` (1 KiB) skip-gate and the sync/buffered tier
 * (`handle-compression.ts`), so the response is negotiated into the streaming
 * tier — with a zstd-advertising client that is a fresh `createZstdCompress`
 * stream per request. Measured 2026-09-22 (SQLite, warm, two runs each side):
 * declaring the length halves a rejected request's wire time (0.73–0.78 ms →
 * 0.37 ms), because 64 B < 1 KiB now skips compression entirely.
 *
 * Lengths are computed from the literals (never hardcoded) so an edit can't
 * ship a wrong value — a stale Content-Length makes clients wait for bytes
 * that never arrive.
 *
 * The generic tail reuses the same builder instead of `json()`: the envelope
 * contract must not depend on which `@sveltejs/kit` `json` implementation the
 * bundler resolves (SSR vs test runtime differ).
 */
const UNAUTHORIZED_ENVELOPE = '{"success":false,"message":"Unauthorized","code":"UNAUTHORIZED"}';
const FORBIDDEN_ENVELOPE = '{"success":false,"message":"Forbidden","code":"FORBIDDEN"}';

const ENVELOPE_ENCODER = new TextEncoder();

function staticJsonEnvelope(body: string, status: number): Response {
  return new Response(body, {
    status,
    headers: {
      "content-type": "application/json",
      "content-length": String(ENVELOPE_ENCODER.encode(body).byteLength),
    },
  });
}

// ─── Core handler ──────────────────────────────────────────────────────

export function handleApiError(err: unknown, event: RequestEvent) {
  if (isRedirect(err)) {
    throw err;
  }

  let status = 500;
  let message = "Internal Server Error";
  let code = "INTERNAL_SERVER_ERROR";
  let issues: string[] | undefined;
  let fieldErrors: ValidationFieldError[] | undefined;
  let details: unknown;

  const requestPath = event.url.pathname;

  if (isValiError(err)) {
    status = 400;
    message = "Validation Failed";
    code = "VALIDATION_ERROR";
    issues = formatValibotIssues(err);
    fieldErrors = formatValibotFieldErrors(err);
    logger.warn(`API Validation Error [${requestPath}]`, { issues });
  } else if (isAppError(err)) {
    status = err.status;
    message = err.message;
    code = err.code;
    // Only client errors get to publish structured context; 5xx details stay in the log.
    if (status < 500) details = err.details;

    if (status >= 500) {
      logger.error(`AppError [${requestPath}]: ${message}`, {
        code,
        details: err.details,
        originalError: getErrorMessage(err.originalError),
      });
      // 🛡️ Scrub detailed system messages in production
      if (!isDev) {
        message = "An internal server error occurred.";
      }
    } else if (status === 401) {
      logger.debug(`AppError [${requestPath}]: Unauthorized access attempt`);
    } else {
      // Client errors (400-level) are not server issues — log at debug level
      logger.debug(`AppError [${requestPath}]: ${message}`, { code, details: err.details });
    }
  } else if (isHttpError(err)) {
    const body = err.body as { message?: string; __sveltyCode?: string } | undefined;
    status = err.status;
    message = body?.message || "HTTP Error";
    code = body?.__sveltyCode || `HTTP_${status}`;

    if (status === 401) {
      logger.debug(`HttpError [${requestPath}]: Unauthorized`);
    } else {
      logger.warn(`HttpError [${requestPath}]: ${message}`, { status, code });
    }
  } else {
    const isNativeError = err instanceof Error;
    const systemMessage = isNativeError ? err.message : String(err);

    logger.error(`Unhandled API Error [${requestPath}]`, {
      error: systemMessage,
      stack: isNativeError ? err.stack : undefined,
      user: event.locals.user?._id,
    });

    // 🛡️ Never leak raw engine errors in production
    if (!isDev) {
      message = "An unexpected error occurred.";
      code = "UNEXPECTED_SYSTEM_ERROR";
    } else {
      message = systemMessage;
      code = isNativeError ? err.name.toUpperCase() : "UNKNOWN_RAW_ERROR";
    }
  }

  if (!isDev && !issues) {
    if (status === 401 && code === "UNAUTHORIZED" && message === "Unauthorized") {
      return staticJsonEnvelope(UNAUTHORIZED_ENVELOPE, 401);
    }
    if (status === 403 && code === "FORBIDDEN" && message === "Forbidden") {
      return staticJsonEnvelope(FORBIDDEN_ENVELOPE, 403);
    }
  }

  const response: ApiErrorResponse = {
    success: false,
    message,
    code,
    ...(details !== undefined && { details }),
    ...(fieldErrors && { fieldErrors }),
    ...(issues && { issues }),
  };

  // Stack traces stay in the server log (line 238) and are never serialised into
  // an API response, in development or production.

  return staticJsonEnvelope(JSON.stringify(response), status);
}

// ─── Helpers ────────────────────────────────────────────────────────────

export function getErrorMessage(err: unknown): string {
  if (!err) return "";
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;

  if (typeof err === "object" && "body" in err) {
    const body = (err as { body?: { message?: unknown } }).body;
    if (body?.message) return String(body.message);
  }

  if (typeof err === "object") {
    if ("message" in err) return String(err.message);

    // 🛡️ Guard against massive/cyclic objects causing OOM on stringify
    try {
      const seen = new WeakSet();
      const str = JSON.stringify(err, (_, value) => {
        if (typeof value === "object" && value !== null) {
          if (seen.has(value)) return "[Circular]";
          seen.add(value);
        }
        return value;
      });
      return str === "{}" ? "[object Object]" : str;
    } catch {
      return "[object Object]";
    }
  }

  return String(err);
}

export function raise(
  status: number,
  message: string,
  code?: AppErrorCode,
  details?: unknown,
): never {
  throw new AppError(message, status, code, details);
}

export function isAppError(err: unknown): err is AppError {
  return (
    err instanceof AppError ||
    (typeof err === "object" && err !== null && (err as { name?: unknown }).name === "AppError")
  );
}

export function isHttpError(err: unknown): err is HttpError {
  if (typeof err !== "object" || err === null) return false;
  const status = (err as { status?: unknown }).status;
  return typeof status === "number" && "body" in err && status >= 400 && status < 600;
}

/**
 * Re-throws redirects and HTTP errors so SvelteKit can handle them
 * natively. For all other errors, this is a no-op. Call at the top of
 * every catch block to prevent accidental wrapping of framework signals.
 */
export function rethrow(err: unknown): void {
  if (isRedirect(err) || isHttpError(err)) throw err;
}

export function wrapError(
  error: unknown,
  message = "An unexpected error occurred",
  status = 500,
): AppError {
  if (isAppError(error)) return error;

  if (isHttpError(error)) {
    const bodyMsg = (error.body as { message?: string } | null | undefined)?.message;
    return new AppError(bodyMsg || message, error.status, `HTTP_${error.status}`, error);
  }

  const errorMsg = getErrorMessage(error);
  return new AppError(errorMsg || message, status, "INTERNAL_ERROR", error);
}

// ─── Architectural Integrity Error Classes ───────────────────────────────

export class ContextMissingError extends Error {
  constructor(
    message = "SveltyContext is not initialized. Ensure request is wrapped in runWithContext.",
  ) {
    super(message);
    this.name = "ContextMissingError";
  }
}

export class PathTraversalError extends Error {
  constructor(targetPath: string, baseDir: string) {
    super(
      `Path traversal detected: "${targetPath}" is outside the allowed directory "${baseDir}".`,
    );
    this.name = "PathTraversalError";
  }
}

export class IntegrityError extends Error {
  constructor(path: string, reason: string) {
    super(`System integrity check failed for "${path}": ${reason}`);
    this.name = "IntegrityError";
  }
}
