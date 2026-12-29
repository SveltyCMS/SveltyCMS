/**
 * @file tests/unit/hooks/audit-logging.test.ts
 * @description Unit tests for the mutation audit logging hook and token
 * resolution middleware.
 *
 * ### Features:
 * - `recordAuditEntry` happy path (success entry) and error path
 * - `handleAuditLogging` middleware success + thrown-error status extraction
 * - Fast exits: non-API paths, read-only methods, test bypass, env disable
 * - Outbox overflow: bounded drop counter + rate-limited (not per-drop) warnings
 * - Token resolution in JSON responses, skips, relation tokens, and error handling
 */

import { afterEach, describe, expect, it, vi, beforeEach } from "vitest";
import {
  AUDIT_OUTBOX_LIMITS,
  getAuditOutboxStats,
  handleAuditLogging,
  recordAuditEntry,
} from "@src/hooks/handle-audit-logging";
import { createMockEvent, mockResolve } from "./hooks-fixtures";
import { logger } from "@utils/logger";
import { rollingMerkleAccumulator } from "@src/services/security/rolling-merkle";
import { AppError } from "@utils/error-handling";
import { handleTokenResolution } from "@src/hooks/handle-token-resolution";
import { TokenRegistry } from "@src/services/token/engine";

const ORIGINAL_TEST_MODE = process.env.TEST_MODE;
const ORIGINAL_DISABLE_AUDIT = process.env.DISABLE_AUDIT_LOGS;

/** Drains the queueMicrotask scheduled by `flushAuditOutbox`. */
async function flushAuditOutboxMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

afterEach(() => {
  if (ORIGINAL_TEST_MODE === undefined) delete process.env.TEST_MODE;
  else process.env.TEST_MODE = ORIGINAL_TEST_MODE;

  if (ORIGINAL_DISABLE_AUDIT === undefined) delete process.env.DISABLE_AUDIT_LOGS;
  else process.env.DISABLE_AUDIT_LOGS = ORIGINAL_DISABLE_AUDIT;

  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("recordAuditEntry", () => {
  it("records a successful mutation into the outbox and appends a merkle leaf", async () => {
    process.env.TEST_MODE = "false";
    const appendSpy = vi
      .spyOn(rollingMerkleAccumulator, "appendLeaves")
      .mockResolvedValue("root-hash");

    const event = createMockEvent("/api/collections/Articles", { method: "POST" });
    recordAuditEntry(event, 201, "1.2");
    await flushAuditOutboxMicrotasks();

    expect(appendSpy).toHaveBeenCalledTimes(1);
    const hashes = appendSpy.mock.calls[0]![0] as string[];
    expect(hashes).toHaveLength(1);
    expect(hashes[0]).toMatch(/^POST:\/api\/collections\/Articles:anonymous:/);
  });

  it("records a failed mutation with the execution error message", async () => {
    process.env.TEST_MODE = "false";
    const appendSpy = vi
      .spyOn(rollingMerkleAccumulator, "appendLeaves")
      .mockResolvedValue("root-hash");

    const event = createMockEvent("/api/collections/Articles", {
      method: "POST",
      user: { _id: "user-1", role: "editor" },
    });
    recordAuditEntry(event, 500, "3.4", new Error("write failed"));
    await flushAuditOutboxMicrotasks();

    expect(appendSpy).toHaveBeenCalledTimes(1);
    const hashes = appendSpy.mock.calls[0]![0] as string[];
    expect(hashes[0]).toMatch(/^POST:\/api\/collections\/Articles:user-1:/);

    const warnCalls = (logger.warn as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    const auditWarn = warnCalls.find(
      (call) => call[0] === "[AUDIT] Mutation logged with failure flags",
    );
    expect(auditWarn).toBeTruthy();
    const logEntry = auditWarn![1] as Record<string, unknown>;
    expect(logEntry.status).toBe(500);
    expect(logEntry.success).toBe(false);
    expect(logEntry.error).toEqual({ message: "write failed" });
  });

  it("stringifies a non-Error execution error as the message", async () => {
    process.env.TEST_MODE = "false";
    vi.spyOn(rollingMerkleAccumulator, "appendLeaves").mockResolvedValue("root-hash");

    const event = createMockEvent("/api/collections/Articles", { method: "POST" });
    recordAuditEntry(event, 400, "1.0", "raw failure");
    await flushAuditOutboxMicrotasks();

    const warnCalls = (logger.warn as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    const auditWarn = warnCalls.find(
      (call) => call[0] === "[AUDIT] Mutation logged with failure flags",
    );
    expect(auditWarn).toBeTruthy();
    expect((auditWarn![1] as Record<string, unknown>).error).toEqual({ message: "raw failure" });
  });

  it("stores the execution error with credentials redacted", async () => {
    process.env.TEST_MODE = "false";
    vi.spyOn(rollingMerkleAccumulator, "appendLeaves").mockResolvedValue("root-hash");

    const event = createMockEvent("/api/collections/Articles", { method: "POST" });
    recordAuditEntry(
      event,
      500,
      "2.0",
      new Error("connect failed: postgres://cms:hunter2@db.internal:5432/svelty"),
    );
    await flushAuditOutboxMicrotasks();

    const warnCalls = (logger.warn as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    const auditWarn = warnCalls.find(
      (call) => call[0] === "[AUDIT] Mutation logged with failure flags",
    );
    expect(auditWarn).toBeTruthy();
    const message = (auditWarn![1] as { error: { message: string } }).error.message;
    expect(message).toContain("postgres://***@db.internal:5432/svelty");
    expect(message).not.toContain("hunter2");
  });

  it("returns early when locals.__testBypass is set", async () => {
    process.env.TEST_MODE = "false";
    const appendSpy = vi
      .spyOn(rollingMerkleAccumulator, "appendLeaves")
      .mockResolvedValue("root-hash");

    const event = createMockEvent("/api/collections/Articles", { method: "POST" });
    (event.locals as unknown as Record<string, unknown>).__testBypass = true;
    recordAuditEntry(event, 200, "1.0");
    await flushAuditOutboxMicrotasks();

    expect(appendSpy).not.toHaveBeenCalled();
  });

  it("returns early when audit logging is disabled by env", async () => {
    process.env.TEST_MODE = "false";
    process.env.DISABLE_AUDIT_LOGS = "true";
    const appendSpy = vi
      .spyOn(rollingMerkleAccumulator, "appendLeaves")
      .mockResolvedValue("root-hash");

    const event = createMockEvent("/api/collections/Articles", { method: "POST" });
    recordAuditEntry(event, 200, "1.0");
    await flushAuditOutboxMicrotasks();

    expect(appendSpy).not.toHaveBeenCalled();
  });
});

describe("audit outbox overflow observability", () => {
  it("counts evicted entries, keeps the queue bounded, and warns only on the first drop then every N", async () => {
    process.env.TEST_MODE = "false";
    vi.spyOn(rollingMerkleAccumulator, "appendLeaves").mockResolvedValue("root-hash");

    // Drained start so capacity math is deterministic.
    await flushAuditOutboxMicrotasks();

    const before = getAuditOutboxStats();
    // Enough overflow to cross exactly one rate-limit boundary (drop 100).
    const overflowBy = AUDIT_OUTBOX_LIMITS.dropWarnEvery + 2;
    const totalEnqueued = AUDIT_OUTBOX_LIMITS.capacity + overflowBy;
    const event = createMockEvent("/api/collections/Articles", { method: "POST" });

    // Synchronous loop: the scheduled microtask drain cannot run mid-loop, so
    // the ring buffer fills and evicts exactly `overflowBy` entries.
    for (let i = 0; i < totalEnqueued; i++) {
      recordAuditEntry(event, 200, "0.1");
    }

    const after = getAuditOutboxStats();
    expect(after.queued).toBe(after.capacity);
    expect(after.dropped - before.dropped).toBe(overflowBy);

    // Drop warnings are rate-limited: first eviction, then every Nth — never each.
    const expectedWarnDrops: number[] = [];
    for (let d = before.dropped + 1; d <= before.dropped + overflowBy; d++) {
      if (d === 1 || d % AUDIT_OUTBOX_LIMITS.dropWarnEvery === 0) expectedWarnDrops.push(d);
    }
    expect(expectedWarnDrops.length).toBeLessThan(overflowBy);

    const warnCalls = (logger.warn as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    const dropWarns = warnCalls.filter(
      (call) => call[0] === "[AUDIT Outbox] Dropped oldest audit entry — outbox at capacity",
    );
    expect(dropWarns).toHaveLength(expectedWarnDrops.length);
    expect(dropWarns.map((call) => (call[1] as { dropped: number }).dropped)).toEqual(
      expectedWarnDrops,
    );
    expect((dropWarns[0]![1] as { capacity: number }).capacity).toBe(after.capacity);

    // Drain so the shared module state does not leak into later tests.
    await flushAuditOutboxMicrotasks();
    expect(getAuditOutboxStats().queued).toBe(0);
  });
});

describe("handleAuditLogging", () => {
  it("passes through non-API paths without recording", async () => {
    process.env.TEST_MODE = "false";
    const appendSpy = vi
      .spyOn(rollingMerkleAccumulator, "appendLeaves")
      .mockResolvedValue("root-hash");

    const event = createMockEvent("/dashboard", { method: "POST" });
    const resolve = vi.fn().mockResolvedValue(new Response("ok", { status: 200 }));

    const res = await handleAuditLogging({ event, resolve });

    expect(resolve).toHaveBeenCalledWith(event);
    expect(res.status).toBe(200);
    expect(appendSpy).not.toHaveBeenCalled();
  });

  it("passes through read-only API methods without recording", async () => {
    process.env.TEST_MODE = "false";
    const appendSpy = vi
      .spyOn(rollingMerkleAccumulator, "appendLeaves")
      .mockResolvedValue("root-hash");

    const event = createMockEvent("/api/collections/Articles", { method: "GET" });
    const resolve = vi.fn().mockResolvedValue(new Response("ok", { status: 200 }));

    await handleAuditLogging({ event, resolve });

    expect(resolve).toHaveBeenCalledWith(event);
    expect(appendSpy).not.toHaveBeenCalled();
  });

  it("records and returns a successful mutation response", async () => {
    process.env.TEST_MODE = "false";
    const appendSpy = vi
      .spyOn(rollingMerkleAccumulator, "appendLeaves")
      .mockResolvedValue("root-hash");

    const event = createMockEvent("/api/collections/Articles", { method: "POST" });
    const res = await handleAuditLogging({ event, resolve: mockResolve });

    expect(res.status).toBe(200);
    await flushAuditOutboxMicrotasks();
    expect(appendSpy).toHaveBeenCalledTimes(1);
  });

  it("extracts the thrown error status and rethrows", async () => {
    process.env.TEST_MODE = "false";
    const appendSpy = vi
      .spyOn(rollingMerkleAccumulator, "appendLeaves")
      .mockResolvedValue("root-hash");

    const event = createMockEvent("/api/collections/Articles", { method: "PATCH" });
    const boom = new AppError("Forbidden", 403, "FORBIDDEN");
    const resolve = vi.fn().mockRejectedValue(boom);

    await expect(handleAuditLogging({ event, resolve })).rejects.toBe(boom);

    await flushAuditOutboxMicrotasks();
    expect(appendSpy).toHaveBeenCalledTimes(1);

    const warnCalls = (logger.warn as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    const auditWarn = warnCalls.find(
      (call) => call[0] === "[AUDIT] Mutation logged with failure flags",
    );
    expect(auditWarn).toBeTruthy();
    const logEntry = auditWarn![1] as Record<string, unknown>;
    expect(logEntry.status).toBe(403);
    expect(logEntry.success).toBe(false);
  });

  it("defaults to 500 for a thrown error without a status", async () => {
    process.env.TEST_MODE = "false";

    const event = createMockEvent("/api/collections/Articles", { method: "POST" });
    const boom = new Error("boom");
    const resolve = vi.fn().mockRejectedValue(boom);

    await expect(handleAuditLogging({ event, resolve })).rejects.toBe(boom);

    await flushAuditOutboxMicrotasks();
    const warnCalls = (logger.warn as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    const auditWarn = warnCalls.find(
      (call) => call[0] === "[AUDIT] Mutation logged with failure flags",
    );
    expect(auditWarn).toBeTruthy();
    expect((auditWarn![1] as Record<string, unknown>).status).toBe(500);
  });
});

describe("token-resolution", () => {
  describe("Token Resolution Middleware", () => {
    let mockEvent: any;
    let mockResolve: any;

    beforeEach(() => {
      // Reset TokenRegistry cache
      TokenRegistry.clearCache();

      mockEvent = {
        url: new URL("http://localhost/api/collections/posts"),
        request: {
          headers: {
            get: (name: string) => (name === "X-Svelty-Internal" ? "false" : null),
          },
        },
        locals: {
          user: {
            _id: "user-123",
            role: "admin",
            email: "admin@example.com",
            name: "Admin User",
          },
          contentLanguage: "en",
          tenantId: "default",
          roles: [{ _id: "admin", isAdmin: true }],
        },
      };

      mockResolve = vi.fn(async () => {
        return Response.json({
          title: "Hello {{user.name}}",
          content: "Created at {{system.year}}",
          nested: {
            value: "{{user.email}}",
          },
          list: ["Item {{system.year}}"],
        });
      });

      // Initialize tokens (system, user, etc.)
      TokenRegistry.getTokens(undefined, mockEvent.locals.user, {
        includeSystem: true,
        includeUser: true,
      });
    });

    it("should resolve tokens in JSON response", async () => {
      const response = await handleTokenResolution({
        event: mockEvent,
        resolve: mockResolve,
      });
      const body = await response.json();

      expect(body.title).toBe("Hello Admin User");
      expect(body.content).toBe(`Created at ${new Date().getFullYear()}`);
      expect(body.nested.value).toBe("admin@example.com");
      expect(body.list[0]).toBe(`Item ${new Date().getFullYear()}`);
    });

    it("should skip non-JSON responses", async () => {
      mockResolve = vi.fn(async () => {
        return new Response("<html><body>{{user.email}}</body></html>", {
          headers: { "content-type": "text/html" },
        });
      });

      const response = await handleTokenResolution({
        event: mockEvent,
        resolve: mockResolve,
      });
      const text = await response.text();

      expect(text).toBe("<html><body>{{user.email}}</body></html>");
    });

    it("should skip non-API routes", async () => {
      mockEvent.url = new URL("http://localhost/dashboard");
      const response = await handleTokenResolution({
        event: mockEvent,
        resolve: mockResolve,
      });
      const body = await response.json();

      // Should remain unresolved
      expect(body.title).toBe("Hello {{user.name}}");
    });

    it("should handle relation tokens (mocked)", async () => {
      // Mock relation token resolution
      const originalResolve = TokenRegistry.resolve;
      TokenRegistry.resolve = vi.fn((key) => {
        if (key === "entry.relation.title") {
          return "Resolved Relation";
        }
        return key;
      });

      mockResolve = vi.fn(async () => {
        return Response.json({
          relation: "{{entry.relation.title}}",
        });
      });

      const response = await handleTokenResolution({
        event: mockEvent,
        resolve: mockResolve,
      });
      const body = await response.json();

      expect(body.relation).toBe("Resolved Relation");

      // Restore original
      TokenRegistry.resolve = originalResolve;
    });

    it("should handle errors gracefully", async () => {
      // Let's mock resolve to throw
      mockResolve = vi.fn(async () => {
        throw new Error("Network error");
      });

      const response = await handleTokenResolution({
        event: mockEvent,
        resolve: mockResolve,
      });
      expect(response.status).toBe(500);
      const body = await response.json();
      expect(body.message).toBe("Network error");
    });
  });
});
