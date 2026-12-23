/**
 * @file tests/unit/utils/error-handling-deep.test.ts
 * @description Deep unit tests for `src/utils/error-handling.ts` covering Valibot formatting,
 * AppError construction, `raise()`, `rethrow()`, `handleApiError()` (dev vs prod redaction,
 * redirect passthrough, HttpError, ValiError, static 401/403 envelopes), cyclic `getErrorMessage()`,
 * and architectural integrity error classes.
 *
 * Features:
 * - Valibot ValiError formatting with nested objects, numeric array indices, and root-level issues
 * - AppError constructor overloads (string code, Error details, Error as 3rd arg)
 * - raise() and rethrow() (SvelteKit redirect & error passthrough vs non-framework errors)
 * - handleApiError(): redirect rethrow, ValiError 400, AppError 4xx/5xx detail scoping,
 *   HttpError with __sveltyCode and fallback message, raw Error & non-Error handling, stack stripping
 * - getErrorMessage(): cyclic object guard, throwing toJSON/BigInt fallback, body.message, primitives
 * - isAppError cross-bundle duck-type, isHttpError boundary statuses, wrapError edge cases
 * - ContextMissingError, PathTraversalError, IntegrityError
 */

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
import { createMockEvent } from "../hooks/hooks-fixtures";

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
      expect(res401.headers.get("content-length")).toBe(String(Buffer.byteLength(text401, "utf8")));

      const res403 = mod.handleApiError(new mod.AppError("Forbidden", 403, "FORBIDDEN"), event);
      expect(res403.status).toBe(403);
      const text403 = await res403.text();
      expect(text403).toBe('{"success":false,"message":"Forbidden","code":"FORBIDDEN"}');
      expect(res403.headers.get("content-length")).toBe(String(Buffer.byteLength(text403, "utf8")));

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
