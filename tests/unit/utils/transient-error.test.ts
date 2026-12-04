/**
 * @file tests/unit/utils/transient-error.test.ts
 * @description Unit tests for the shared transient infrastructure/platform error classifier.
 *
 * Features:
 * - Network/socket error codes (`ECONNRESET`, `EPIPE`, `ETIMEDOUT`, `ECONNREFUSED`, `EAI_AGAIN`, `UND_ERR_SOCKET`)
 * - Database/SQLite contention & shutdown codes/messages (`SQLITE_BUSY`, `SQLITE_LOCKED`, `57P01`, `57P03`, `40001`, `ER_LOCK_DEADLOCK`)
 * - Vite/runtime teardown & `AbortError` detection (`isRuntimeTeardownError` vs `isTransientPlatformError`)
 * - Nested `cause`, `originalError`, `AggregateError.errors`, cycle protection, and depth cap
 * - Negative tests verifying validation/auth/syntax/constraint errors and null/primitives return `false`
 */

import { describe, expect, it } from "vitest";
import { isRuntimeTeardownError, isTransientPlatformError } from "@utils/transient-error";

describe("isTransientPlatformError", () => {
  it("classifies network/socket error codes on code, errno, and message", () => {
    const codes = [
      "ECONNRESET",
      "EPIPE",
      "ETIMEDOUT",
      "ECONNREFUSED",
      "EAI_AGAIN",
      "UND_ERR_SOCKET",
      "ECONNABORTED",
      "ERR_CLOSED_MESSAGE_PORT",
    ];
    for (const code of codes) {
      const byCode = Object.assign(new Error("socket failure"), { code });
      expect(isTransientPlatformError(byCode), `code=${code}`).toBe(true);

      const byLowerCode = Object.assign(new Error("socket failure"), {
        code: code.toLowerCase(),
      });
      expect(isTransientPlatformError(byLowerCode), `lower code=${code}`).toBe(true);

      const byErrno = Object.assign(new Error("socket failure"), { errno: code });
      expect(isTransientPlatformError(byErrno), `errno=${code}`).toBe(true);
    }

    expect(isTransientPlatformError(new Error("read ECONNRESET"))).toBe(true);
    expect(isTransientPlatformError(new Error("write EPIPE"))).toBe(true);
    expect(isTransientPlatformError(new Error("connect ETIMEDOUT 10.0.0.1:6379"))).toBe(true);
    expect(isTransientPlatformError(new Error("connect ECONNREFUSED 127.0.0.1:6379"))).toBe(true);
    expect(isTransientPlatformError(new Error("getaddrinfo EAI_AGAIN redis.internal"))).toBe(true);
    expect(isTransientPlatformError(new Error("fetch failed: UND_ERR_SOCKET"))).toBe(true);
    expect(isTransientPlatformError("read ECONNRESET")).toBe(true);
  });

  it("classifies database/SQLite contention, deadlock, and shutdown errors", () => {
    const dbCodes = [
      "SQLITE_BUSY",
      "SQLITE_LOCKED",
      "57P01",
      "57P03",
      "40001",
      "ER_LOCK_DEADLOCK",
      "PROTOCOL_CONNECTION_LOST",
    ];
    for (const code of dbCodes) {
      expect(
        isTransientPlatformError(Object.assign(new Error("db failure"), { code })),
        `code=${code}`,
      ).toBe(true);
    }

    expect(isTransientPlatformError({ sqlState: "40001", message: "serialization failure" })).toBe(
      true,
    );

    const dbMessages = [
      "SQLITE_BUSY: database is locked",
      "SQLITE_LOCKED: table is locked",
      "database is locked",
      "Connection terminated unexpectedly",
      "Cannot use a pool after calling end — pool is closed",
      "Client has already been connected. You cannot reuse a client.",
      "The client is closed",
      "Socket closed unexpectedly",
      "ER_LOCK_DEADLOCK: Deadlock found when trying to get lock",
    ];
    for (const msg of dbMessages) {
      expect(isTransientPlatformError(new Error(msg)), `msg=${msg}`).toBe(true);
    }
  });

  it("classifies Vite/runtime teardown and AbortError", () => {
    const teardownMessages = [
      "Vite module runner has been closed.",
      "Failed to evaluate module in Vite module runner",
      "The server is being restarted",
      "Server is closing",
      "Server is closed",
      "ERR_CLOSED_MESSAGE_PORT",
    ];
    for (const msg of teardownMessages) {
      expect(isTransientPlatformError(new Error(msg)), `platform msg=${msg}`).toBe(true);
      expect(isRuntimeTeardownError(new Error(msg)), `teardown msg=${msg}`).toBe(true);
      expect(isRuntimeTeardownError(msg), `teardown str=${msg}`).toBe(true);
    }

    const byCode = Object.assign(new Error("port closed"), { code: "ERR_CLOSED_MESSAGE_PORT" });
    expect(isRuntimeTeardownError(byCode)).toBe(true);

    const abortErr = new Error("The operation was aborted");
    abortErr.name = "AbortError";
    expect(isTransientPlatformError(abortErr)).toBe(true);
    expect(isTransientPlatformError(new DOMException("Aborted", "AbortError"))).toBe(true);
    expect(isTransientPlatformError(new Error("Request cancelled: AbortError"))).toBe(true);

    // Network/DB transient errors are NOT runtime teardown
    expect(isRuntimeTeardownError(Object.assign(new Error("reset"), { code: "ECONNRESET" }))).toBe(
      false,
    );
    expect(isRuntimeTeardownError(Object.assign(new Error("busy"), { code: "SQLITE_BUSY" }))).toBe(
      false,
    );
    expect(isRuntimeTeardownError(abortErr)).toBe(false);
  });

  it("walks nested cause, originalError, and AggregateError.errors safely with cycle and depth bounds", () => {
    const rootCause = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
    const wrapped = new Error("L2 cache get failed", { cause: rootCause });
    expect(isTransientPlatformError(wrapped)).toBe(true);

    const deepWrapped = new Error("outer", {
      cause: new Error("mid", { cause: new Error("database is locked") }),
    });
    expect(isTransientPlatformError(deepWrapped)).toBe(true);

    // SveltyCMS AppError-style `originalError` wrapper
    const appErrLike = {
      name: "AppError",
      status: 500,
      message: "Internal failure",
      originalError: Object.assign(new Error("pg restart"), { code: "57P01" }),
    };
    expect(isTransientPlatformError(appErrLike)).toBe(true);

    // AggregateError containing a transient child (top-level and nested inside cause)
    const agg = new AggregateError(
      [new Error("validation failed"), new Error("Vite module runner has been closed.")],
      "multiple errors",
    );
    expect(isTransientPlatformError(agg)).toBe(true);
    expect(isRuntimeTeardownError(agg)).toBe(true);

    const nestedAgg = new Error("outer wrapper", {
      cause: new AggregateError(
        [new Error("non-transient"), new Error("Socket closed unexpectedly")],
        "inner aggregate",
      ),
    });
    expect(isTransientPlatformError(nestedAgg)).toBe(true);

    // Nested primitive causes (transient string vs non-transient number)
    expect(isTransientPlatformError(new Error("outer", { cause: "read ECONNRESET" }))).toBe(true);
    expect(isTransientPlatformError({ message: "outer", cause: 42 })).toBe(false);
    expect(isTransientPlatformError({ message: "outer", cause: null })).toBe(false);

    // Circular cause chain must terminate cleanly without infinite recursion
    const cyclicA: Error & { cause?: unknown } = new Error("non-transient cycle A");
    const cyclicB: Error & { cause?: unknown } = new Error("non-transient cycle B");
    cyclicA.cause = cyclicB;
    cyclicB.cause = cyclicA;
    expect(isTransientPlatformError(cyclicA)).toBe(false);

    // Depth cap prevents runaway traversal on pathological nested chains
    let chain: Error = Object.assign(new Error("deep busy"), { code: "SQLITE_BUSY" });
    for (let i = 0; i < 12; i++) {
      chain = new Error(`layer-${i}`, { cause: chain });
    }
    expect(isTransientPlatformError(chain)).toBe(false);
  });

  it("returns false for non-transient application, validation, auth, syntax, and constraint errors", () => {
    const nonTransient: unknown[] = [
      new Error("Validation failed: email is required"),
      new Error("Unauthorized"),
      new Error("Forbidden: insufficient permissions"),
      new SyntaxError("Unexpected token 'export'"),
      new TypeError("Cannot read properties of undefined (reading 'id')"),
      new RangeError("Invalid array length"),
      new Error("Cannot find module './missing.js'"),
      Object.assign(new Error("UNIQUE constraint failed: users.email"), {
        code: "SQLITE_CONSTRAINT_UNIQUE",
      }),
      Object.assign(new Error("duplicate key value violates unique constraint"), {
        code: "23505",
      }),
      Object.assign(new Error("invalid input syntax for type uuid"), { code: "22P02" }),
      Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" }),
      Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }),
      { status: 400, code: "VALIDATION_ERROR", message: "Bad request" },
      { status: 403, code: "FORBIDDEN", message: "Access denied" },
    ];

    for (const err of nonTransient) {
      expect(isTransientPlatformError(err)).toBe(false);
      expect(isRuntimeTeardownError(err)).toBe(false);
    }
  });

  it("returns false for null, undefined, and non-error primitives", () => {
    const inputs: unknown[] = [null, undefined, "", 0, 42, NaN, true, false, Symbol("err"), {}, []];
    for (const input of inputs) {
      expect(isTransientPlatformError(input)).toBe(false);
      expect(isRuntimeTeardownError(input)).toBe(false);
    }
  });
});
