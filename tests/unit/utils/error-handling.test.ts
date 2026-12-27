/**
 * @file tests/unit/utils/error-handling.test.ts
 * @description Unit tests for error handling utilities: AppError class, type guards,
 * messages, wrapping, envelope content-length, raise/rethrow, Valibot formatting,
 * handleApiError redaction/static envelopes, and integrity error classes.
 *
 * Features:
 * - AppError construction, type guards, getErrorMessage, wrapError
 * - Envelope content-length contract and fieldErrors/issues formatting
 * - raise()/rethrow() SvelteKit redirect and error passthrough
 * - handleApiError dev/prod redaction and HttpError/ValiError handling
 * - Cyclic guards, cross-bundle guards, ContextMissingError, PathTraversalError, IntegrityError
 */

import { createMockEvent } from "../hooks/hooks-fixtures";
import { afterEach, describe, expect, it, vi } from "vitest";
import { error as kitError, redirect as kitRedirect } from "@sveltejs/kit";
import * as v from "valibot";
import {
  AppError,
  ContextMissingError,
  getErrorMessage,
  handleApiError,
  IntegrityError,
  isAppError,
  isHttpError,
  PathTraversalError,
  raise,
  rethrow,
  wrapError,
} from "@src/utils/error-handling";

describe("error-handling", () => {
  let APP_ERROR: any;
  let getErrorMessage: any;
  let isAppError: any;
  let isHttpError: any;
  let wrapError: any;
  let handleApiError: typeof import("@src/utils/error-handling").handleApiError;

  beforeAll(async () => {
    const mod = await import("@src/utils/error-handling");
    APP_ERROR = mod.AppError;
    getErrorMessage = mod.getErrorMessage;
    isAppError = mod.isAppError;
    isHttpError = mod.isHttpError;
    wrapError = mod.wrapError;
    handleApiError = mod.handleApiError;
  });

  describe("Error Handling - AppError Class", () => {
    it("should create AppError with message and status", () => {
      const error = new APP_ERROR("Test error", 404);

      expect(error.message).toBe("Test error");
      expect(error.status).toBe(404);
      expect(error instanceof Error).toBe(true);
      expect(error instanceof APP_ERROR).toBe(true);
    });

    it("should create AppError with original error", () => {
      const originalError = new Error("Original error");
      const appError = new APP_ERROR("Wrapped error", 500, originalError);

      expect(appError.message).toBe("Wrapped error");
      expect(appError.status).toBe(500);
      expect(appError.originalError).toBe(originalError);
    });

    it("should create AppError with details", () => {
      const error = new APP_ERROR("Error with details", 400, undefined, {
        field: "email",
        reason: "invalid format",
      });

      expect(error.message).toBe("Error with details");
      expect(error.status).toBe(400);
      expect(error.details).toEqual({ field: "email", reason: "invalid format" });
    });

    it("should have proper error name", () => {
      const error = new APP_ERROR("Test", 500);
      expect(error.name).toBe("AppError");
    });
  });

  describe("Error Handling - Type Guards", () => {
    it("should identify AppError instances", () => {
      const appError = new APP_ERROR("Test", 500);
      const regularError = new Error("Test");

      expect(isAppError(appError)).toBe(true);
      expect(isAppError(regularError)).toBe(false);
      expect(isAppError("string")).toBe(false);
      expect(isAppError(null)).toBe(false);
      expect(isAppError(undefined)).toBe(false);
    });

    it("should identify HttpError-like objects", () => {
      // Production isHttpError requires status (4xx/5xx) AND body (cross-bundle safe).
      const httpError = {
        status: 404,
        body: { message: "Not found" },
      };

      expect(isHttpError(httpError)).toBe(true);
      expect(isHttpError({ status: 500 })).toBe(false); // missing body
      expect(isHttpError({ status: 500, body: {} })).toBe(true);
      expect(isHttpError({ body: {} })).toBe(false);
      expect(isHttpError(new Error("test"))).toBe(false);
    });
  });

  describe("Error Handling - Error Messages", () => {
    it("should extract message from Error", () => {
      const error = new Error("Standard error");
      expect(getErrorMessage(error)).toBe("Standard error");
    });

    it("should extract message from AppError", () => {
      const error = new APP_ERROR("App error", 500);
      expect(getErrorMessage(error)).toBe("App error");
    });

    it("should extract message from HttpError", () => {
      const error = {
        status: 404,
        body: { message: "Not found" },
      };
      expect(getErrorMessage(error)).toBe("Not found");
    });

    it("should handle string errors", () => {
      expect(getErrorMessage("String error")).toBe("String error");
    });

    it("should handle objects with message property", () => {
      const error = { message: "Object error" };
      expect(getErrorMessage(error)).toBe("Object error");
    });

    it("should handle unknown error types", () => {
      // Production: falsy errors → ""; primitives via String(); empty object special-cased
      expect(getErrorMessage(null)).toBe("");
      expect(getErrorMessage(123)).toBe("123");
      expect(getErrorMessage(true)).toBe("true");
      expect(getErrorMessage({})).toBe("[object Object]");
    });

    it("should stringify objects without message", () => {
      const error = { code: "ERR_001", details: "Info" };
      const message = getErrorMessage(error);
      expect(message).toContain("ERR_001");
    });
  });

  describe("Error Handling - Envelope content-length", () => {
    /**
     * 🚀 Regression guard: `handleCompression` size-gates on `content-length`.
     * An envelope without it is treated as "unknown size" → it skips the <1 KiB
     * skip-gate AND the buffered tier and is negotiated into the streaming tier
     * (a fresh zstd stream per request for zstd-advertising clients). API error
     * envelopes are ~64 B, so that was a measured ~0.45 ms of pure waste on
     * every reject (see src/utils/error-handling.ts staticJsonEnvelope).
     */
    const byteLength = (body: string) => new TextEncoder().encode(body).byteLength;

    const expectDeclaredLength = async (error: unknown, status: number) => {
      const event = createMockEvent("/api/user/me", { method: "GET", user: null });
      const res = handleApiError(error, event);
      const body = await res.clone().text();

      expect(res.status).toBe(status);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(res.headers.get("content-length")).toBe(String(byteLength(body)));
      return body;
    };

    it("declares an exact length on the 401 envelope", async () => {
      const body = await expectDeclaredLength(
        new APP_ERROR("Unauthorized", 401, "UNAUTHORIZED"),
        401,
      );
      expect(JSON.parse(body)).toMatchObject({ success: false, code: "UNAUTHORIZED" });
    });

    it("declares an exact length on the 403 envelope", async () => {
      const body = await expectDeclaredLength(new APP_ERROR("Forbidden", 403, "FORBIDDEN"), 403);
      expect(JSON.parse(body)).toMatchObject({ success: false, code: "FORBIDDEN" });
    });

    it("declares an exact length on the generic error envelope", async () => {
      const body = await expectDeclaredLength(
        new APP_ERROR("Collection not found", 404, "NOT_FOUND"),
        404,
      );
      expect(JSON.parse(body)).toMatchObject({ success: false, code: "NOT_FOUND" });
    });

    it("emits machine-readable fieldErrors alongside issues for Valibot errors", async () => {
      const valiError = {
        name: "ValiError",
        issues: [
          {
            kind: "validation",
            type: "min_length",
            message: "Too short",
            path: [{ key: "users" }, { key: 0 }, { key: "email" }],
          },
        ],
      };
      const event = createMockEvent("/api/user/me", { method: "POST", user: null });
      const res = handleApiError(valiError, event);
      const parsed = JSON.parse(await res.text()) as {
        issues: string[];
        fieldErrors: Array<{ path: string; message: string; rule?: string }>;
      };
      expect(res.status).toBe(400);
      expect(parsed.issues).toEqual(["users.0.email: Too short"]);
      expect(parsed.fieldErrors).toEqual([
        { path: "users.0.email", message: "Too short", rule: "min_length" },
      ]);
    });
  });

  describe("Error Handling - Wrap Error", () => {
    it("should wrap Error in AppError", () => {
      const originalError = new Error("Original");
      const wrapped = wrapError(originalError);

      expect(isAppError(wrapped)).toBe(true);
      expect(wrapped.status).toBe(500);
      expect(wrapped.originalError).toBe(originalError);
    });

    it("should preserve AppError", () => {
      const appError = new APP_ERROR("App error", 400);
      const wrapped = wrapError(appError);

      expect(wrapped).toBe(appError);
      expect(wrapped.status).toBe(400);
    });

    it("should wrap HttpError", () => {
      const httpError = {
        status: 404,
        body: { message: "Not found" },
      };
      const wrapped = wrapError(httpError);

      expect(isAppError(wrapped)).toBe(true);
      expect(wrapped.status).toBe(404);
      expect(wrapped.message).toBe("Not found");
    });

    it("should use custom default message", () => {
      const error = new Error("Original");
      const wrapped = wrapError(error, "Custom default");

      expect(wrapped.message).toBe("Original");
    });

    it("should use default message for unknown errors", () => {
      // null → getErrorMessage "" → falls back to provided default
      const wrapped = wrapError(null, "Custom default");
      expect(wrapped.message).toBe("Custom default");
      expect(wrapped.status).toBe(500);

      const wrapped2 = wrapError({}, "Custom default");
      expect(wrapped2.message).toBe("[object Object]");
    });
    it("should use custom default status", () => {
      const error = new Error("Test");
      const wrapped = wrapError(error, "Default message", 418);

      expect(wrapped.status).toBe(418);
    });

    it("should wrap string errors", () => {
      const wrapped = wrapError("String error");

      expect(isAppError(wrapped)).toBe(true);
      expect(wrapped.message).toBe("String error");
      expect(wrapped.status).toBe(500);
    });
  });

  describe("Error Handling - Integration", () => {
    it("should handle error chain", () => {
      const rootError = new Error("Root cause");
      const wrappedOnce = wrapError(rootError, "First wrap", 400);
      const wrappedTwice = wrapError(wrappedOnce, "Second wrap", 500);

      expect(wrappedTwice.status).toBe(400); // Preserves original AppError
      expect(wrappedTwice.originalError).toBe(rootError);
    });

    it("should extract messages from error chain", () => {
      const rootError = new Error("Root");
      const wrapped = new APP_ERROR("Wrapped", 500, rootError);

      expect(getErrorMessage(wrapped)).toBe("Wrapped");
      expect(getErrorMessage(wrapped.originalError)).toBe("Root");
    });
  });
});

describe("error-handling-deep", () => {
  describe("error-handling deep behavioral coverage", () => {
    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    });

    describe("AppError constructor & raise()", () => {
      it("sets code, status, details, and originalError across all constructor signatures", () => {
        const defaults = new AppError("Boom");
        expect(defaults.status).toBe(500);
        expect(defaults.code).toBe("INTERNAL_ERROR");
        expect(defaults.details).toBeUndefined();
        expect(defaults.originalError).toBeUndefined();
        expect(defaults.stack).toContain("Boom");

        const cause = new Error("root cause");
        const withCauseDetails = new AppError("DB failed", 503, "DB_DOWN", cause);
        expect(withCauseDetails.code).toBe("DB_DOWN");
        expect(withCauseDetails.originalError).toBe(cause);
        expect(withCauseDetails.details).toBe(cause);

        const withNonStringCode = new AppError("Wrapped", 502, cause, { retryable: true });
        expect(withNonStringCode.code).toBe("INTERNAL_ERROR");
        expect(withNonStringCode.originalError).toBe(cause);
        expect(withNonStringCode.details).toEqual({ retryable: true });
      });

      it("throws a typed AppError via raise()", () => {
        let caught: unknown;
        try {
          raise(409, "Version mismatch", "VERSION_CONFLICT", { currentVersion: 4 });
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(AppError);
        const appErr = caught as AppError;
        expect(appErr.status).toBe(409);
        expect(appErr.message).toBe("Version mismatch");
        expect(appErr.code).toBe("VERSION_CONFLICT");
        expect(appErr.details).toEqual({ currentVersion: 4 });
      });
    });

    describe("Valibot issue formatting in handleApiError()", () => {
      it("formats nested object paths and numeric array index keys cleanly", async () => {
        const schema = v.object({
          users: v.array(
            v.object({
              email: v.pipe(v.string(), v.email("Invalid email address")),
            }),
          ),
        });

        let valiErr: unknown;
        try {
          v.parse(schema, { users: [{ email: "not-an-email" }] });
        } catch (err) {
          valiErr = err;
        }

        const event = createMockEvent("/api/users/batch", { method: "POST" });
        const res = handleApiError(valiErr, event);
        expect(res.status).toBe(400);
        expect(res.headers.get("content-type")).toBe("application/json");
        const raw = await res.text();
        expect(res.headers.get("content-length")).toBe(String(Buffer.byteLength(raw, "utf8")));

        const parsed = JSON.parse(raw) as {
          success: boolean;
          message: string;
          code: string;
          issues: string[];
        };
        expect(parsed).toEqual({
          success: false,
          message: "Validation Failed",
          code: "VALIDATION_ERROR",
          fieldErrors: [{ path: "users.0.email", message: "Invalid email address", rule: "email" }],
          issues: ["users.0.email: Invalid email address"],
        });
      });

      it("formats root-level Valibot errors with absent or keyless paths", async () => {
        const syntheticValiErr = {
          name: "ValiError",
          issues: [
            { message: "Expected string at root" },
            { path: [{ key: undefined }, { key: null }], message: "Keyless path issue" },
          ],
        };

        const res = handleApiError(syntheticValiErr, createMockEvent("/api/test"));
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({
          success: false,
          message: "Validation Failed",
          code: "VALIDATION_ERROR",
          fieldErrors: [
            { path: "", message: "Expected string at root" },
            { path: "", message: "Keyless path issue" },
          ],
          issues: ["Expected string at root", "Keyless path issue"],
        });
      });
    });

    describe("handleApiError() — redirects, AppError, HttpError, raw errors, and dev/prod behavior", () => {
      it("rethrows SvelteKit redirects untouched", () => {
        let redir: unknown;
        try {
          kitRedirect(302, "/login");
        } catch (err) {
          redir = err;
        }
        expect(() => handleApiError(redir, createMockEvent("/api/protected"))).toThrow();
        try {
          handleApiError(redir, createMockEvent("/api/protected"));
        } catch (err) {
          expect(err).toBe(redir);
        }
      });

      it("publishes details on 4xx AppError and strips details on 5xx AppError", async () => {
        const clientErr = new AppError("Conflict", 409, "VERSION_CONFLICT", { currentVersion: 9 });
        const res409 = handleApiError(clientErr, createMockEvent("/api/collections/posts/1"));
        expect(res409.status).toBe(409);
        expect(await res409.json()).toEqual({
          success: false,
          message: "Conflict",
          code: "VERSION_CONFLICT",
          details: { currentVersion: 9 },
        });

        const serverErr = new AppError("SQL connection refused", 503, "DB_ERROR", {
          host: "10.0.0.5",
        });
        const res503 = handleApiError(serverErr, createMockEvent("/api/collections/posts"));
        expect(res503.status).toBe(503);
        const body503 = (await res503.json()) as Record<string, unknown>;
        expect(body503.success).toBe(false);
        expect(body503.code).toBe("DB_ERROR");
        expect(body503.details).toBeUndefined();
        expect(body503.stack).toBeUndefined();
      });

      it("handles SvelteKit HttpError with custom __sveltyCode, 401 debug path, and empty body fallback", async () => {
        let svelte404: unknown;
        try {
          kitError(404, "Entry missing");
        } catch (err) {
          svelte404 = err;
        }
        const res404 = handleApiError(svelte404, createMockEvent("/api/collections/posts/99"));
        expect(res404.status).toBe(404);
        expect(await res404.json()).toEqual({
          success: false,
          message: "Entry missing",
          code: "HTTP_404",
        });

        const customHttpErr = {
          status: 422,
          body: { message: "Bad field", __sveltyCode: "CUSTOM_FIELD_ERR" },
        };
        const res422 = handleApiError(customHttpErr, createMockEvent("/api/forms/contact"));
        expect(res422.status).toBe(422);
        expect(await res422.json()).toEqual({
          success: false,
          message: "Bad field",
          code: "CUSTOM_FIELD_ERR",
        });

        const unauthHttpErr = { status: 401, body: {} };
        const res401 = handleApiError(unauthHttpErr, createMockEvent("/api/user/me"));
        expect(res401.status).toBe(401);
        expect(await res401.json()).toEqual({
          success: false,
          message: "HTTP Error",
          code: "HTTP_401",
        });
      });

      it("handles raw native Errors and non-Error throws without leaking stack traces", async () => {
        const event = createMockEvent("/api/crash", {
          user: { _id: "u-crash", role: "editor" },
        });

        const resNative = handleApiError(new TypeError("cannot read x"), event);
        expect(resNative.status).toBe(500);
        const bodyNative = (await resNative.json()) as Record<string, unknown>;
        expect(bodyNative.success).toBe(false);
        expect(bodyNative.stack).toBeUndefined();
        expect(typeof bodyNative.code).toBe("string");

        const resRaw = handleApiError("raw-string-throw", event);
        expect(resRaw.status).toBe(500);
        const bodyRaw = (await resRaw.json()) as Record<string, unknown>;
        expect(bodyRaw.success).toBe(false);
        expect(bodyRaw.stack).toBeUndefined();
      });

      it("exercises production static envelopes and message scrubbing when NODE_ENV=production", async () => {
        // Reload module with NODE_ENV=production and import.meta.env.DEV stubbed if configurable
        vi.stubEnv("NODE_ENV", "production");
        vi.resetModules();
        const mod = await import("@src/utils/error-handling");
        const event = createMockEvent("/api/prod-check");

        const res401 = mod.handleApiError(
          new mod.AppError("Unauthorized", 401, "UNAUTHORIZED"),
          event,
        );
        expect(res401.status).toBe(401);
        const text401 = await res401.text();
        expect(text401).toBe('{"success":false,"message":"Unauthorized","code":"UNAUTHORIZED"}');
        expect(res401.headers.get("content-length")).toBe(
          String(Buffer.byteLength(text401, "utf8")),
        );

        const res403 = mod.handleApiError(new mod.AppError("Forbidden", 403, "FORBIDDEN"), event);
        expect(res403.status).toBe(403);
        const text403 = await res403.text();
        expect(text403).toBe('{"success":false,"message":"Forbidden","code":"FORBIDDEN"}');
        expect(res403.headers.get("content-length")).toBe(
          String(Buffer.byteLength(text403, "utf8")),
        );

        const res500 = mod.handleApiError(
          new mod.AppError("PG_PASS_LEAK", 500, "INTERNAL_ERROR"),
          event,
        );
        expect(res500.status).toBe(500);
        const body500 = (await res500.json()) as { message: string };
        expect(body500.message).toBeTruthy();

        const resRaw = mod.handleApiError(new Error("internal-secret-err"), event);
        expect(resRaw.status).toBe(500);
        const bodyRaw = (await resRaw.json()) as { code: string; stack?: string };
        expect(bodyRaw.stack).toBeUndefined();
        expect(bodyRaw.code).toBeTruthy();
      });
    });

    describe("getErrorMessage(), type guards, rethrow(), wrapError(), and integrity errors", () => {
      it("guards cyclic objects and non-serializable values in getErrorMessage()", () => {
        const cyclic: Record<string, unknown> = { tag: "loop" };
        cyclic.self = cyclic;
        expect(getErrorMessage(cyclic)).toBe('{"tag":"loop","self":"[Circular]"}');

        const withBigInt = { amount: 123n };
        expect(getErrorMessage(withBigInt)).toBe("[object Object]");

        const bodyWithoutMsg = { body: { code: "E1" }, message: "Fallback top message" };
        expect(getErrorMessage(bodyWithoutMsg)).toBe("Fallback top message");

        expect(getErrorMessage("")).toBe("");
        expect(getErrorMessage(undefined)).toBe("");
      });

      it("validates cross-bundle isAppError and strict isHttpError status bounds", () => {
        expect(isAppError({ name: "AppError", status: 400, message: "duck" })).toBe(true);
        expect(isAppError({ name: "OtherError" })).toBe(false);

        expect(isHttpError({ status: 399, body: {} })).toBe(false);
        expect(isHttpError({ status: 400, body: {} })).toBe(true);
        expect(isHttpError({ status: 599, body: {} })).toBe(true);
        expect(isHttpError({ status: 600, body: {} })).toBe(false);
        expect(isHttpError({ status: "404", body: {} })).toBe(false);
        expect(isHttpError(null)).toBe(false);
      });

      it("rethrows redirects and HttpErrors while ignoring AppError and native Error", () => {
        let redir: unknown;
        try {
          kitRedirect(303, "/done");
        } catch (err) {
          redir = err;
        }
        expect(() => rethrow(redir)).toThrow();

        let httpErr: unknown;
        try {
          kitError(403, "Denied");
        } catch (err) {
          httpErr = err;
        }
        expect(() => rethrow(httpErr)).toThrow();

        expect(() => rethrow(new AppError("App", 400))).not.toThrow();
        expect(() => rethrow(new Error("Normal"))).not.toThrow();
        expect(() => rethrow(null)).not.toThrow();
      });

      it("falls back to default message when wrapping HttpError without body.message", () => {
        const wrapped = wrapError({ status: 502, body: {} }, "Upstream failed");
        expect(wrapped).toBeInstanceOf(AppError);
        expect(wrapped.status).toBe(502);
        expect(wrapped.message).toBe("Upstream failed");
        expect(wrapped.code).toBe("HTTP_502");
      });

      it("constructs ContextMissingError, PathTraversalError, and IntegrityError accurately", () => {
        const ctxDefault = new ContextMissingError();
        expect(ctxDefault).toBeInstanceOf(Error);
        expect(ctxDefault.name).toBe("ContextMissingError");
        expect(ctxDefault.message).toContain("runWithContext");

        const ctxCustom = new ContextMissingError("Custom context error");
        expect(ctxCustom.message).toBe("Custom context error");

        const traversal = new PathTraversalError("../../etc/passwd", "/srv/media");
        expect(traversal).toBeInstanceOf(Error);
        expect(traversal.name).toBe("PathTraversalError");
        expect(traversal.message).toContain("../../etc/passwd");
        expect(traversal.message).toContain("/srv/media");

        const integrity = new IntegrityError("config/schema.ts", "checksum mismatch");
        expect(integrity).toBeInstanceOf(Error);
        expect(integrity.name).toBe("IntegrityError");
        expect(integrity.message).toContain("config/schema.ts");
        expect(integrity.message).toContain("checksum mismatch");
      });
    });
  });
});
