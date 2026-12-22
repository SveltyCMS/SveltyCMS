/**
 * @file tests/unit/security/audit-siem.test.ts
 * @description Unit tests for the optional SIEM audit forwarder.
 *
 * Features:
 * - Unconfigured/invalid config is a safe no-op
 * - Configured entries are enqueued through webhookService.dispatchDelivery with event shape + secret
 * - Severity filtering honors AUDIT_SIEM_MIN_SEVERITY
 * - Dispatch failures are swallowed/logged without leaking the secret or URL credentials
 * - Private setting takes precedence over env fallback and HMAC helper matches the webhook handler format
 */

import crypto from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockDispatchDelivery } = vi.hoisted(() => ({
  mockDispatchDelivery: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@src/services/background/webhook-service", () => ({
  webhookService: { dispatchDelivery: mockDispatchDelivery },
}));

import type { AuditLogEntry } from "@src/services/security/audit-service";
import {
  AUDIT_SIEM_MIN_SEVERITY_SETTING,
  AUDIT_SIEM_WEBHOOK_SECRET_SETTING,
  AUDIT_SIEM_WEBHOOK_URL_SETTING,
  computeAuditSiemSignature,
  enqueueAuditSiemEvent,
  isAuditSiemConfigured,
  redactAuditSiemUrl,
  resolveAuditSiemConfig,
} from "@src/services/security/audit-siem";
import { logger } from "@utils/logger";

function makeEntry(overrides: Record<string, unknown> = {}): AuditLogEntry {
  return {
    _id: "audit-1",
    action: "User updated",
    actorId: "user-1",
    actorEmail: "user@example.com",
    actorRole: "admin",
    eventType: "user_updated",
    severity: "high",
    result: "success",
    targetId: "user-1",
    targetType: "user",
    tenantId: "tenant-1",
    timestamp: "2026-12-22T10:00:00.000Z",
    details: { role: "admin" },
    chainHash: "a".repeat(64),
    previousHash: "0".repeat(64),
    rawJson: JSON.stringify({ secret: "must-not-be-forwarded" }),
    ...overrides,
  } as unknown as AuditLogEntry;
}

describe("Audit SIEM forwarder", () => {
  const originalEnv = {
    AUDIT_SIEM_WEBHOOK_URL: process.env.AUDIT_SIEM_WEBHOOK_URL,
    AUDIT_SIEM_WEBHOOK_SECRET: process.env.AUDIT_SIEM_WEBHOOK_SECRET,
    AUDIT_SIEM_MIN_SEVERITY: process.env.AUDIT_SIEM_MIN_SEVERITY,
    BENCHMARK: process.env.BENCHMARK,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockDispatchDelivery.mockReset();
    mockDispatchDelivery.mockResolvedValue(undefined);
    delete process.env.AUDIT_SIEM_WEBHOOK_URL;
    delete process.env.AUDIT_SIEM_WEBHOOK_SECRET;
    delete process.env.AUDIT_SIEM_MIN_SEVERITY;
    delete process.env.BENCHMARK;
    delete (globalThis as { privateEnv?: unknown }).privateEnv;
    delete (globalThis as { __privateEnv?: unknown }).__privateEnv;
  });

  afterEach(() => {
    const restore = (key: keyof typeof originalEnv) => {
      const value = originalEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    };
    restore("AUDIT_SIEM_WEBHOOK_URL");
    restore("AUDIT_SIEM_WEBHOOK_SECRET");
    restore("AUDIT_SIEM_MIN_SEVERITY");
    restore("BENCHMARK");
    vi.restoreAllMocks();
  });

  it("returns a disabled no-op when no SIEM URL is configured", async () => {
    expect(resolveAuditSiemConfig()).toEqual({
      enabled: false,
      url: null,
      secret: null,
      minSeverity: "low",
    });
    expect(isAuditSiemConfigured()).toBe(false);

    const queued = await enqueueAuditSiemEvent(makeEntry());

    expect(queued).toBe(false);
    expect(mockDispatchDelivery).not.toHaveBeenCalled();
  });

  it("fails closed for an invalid or unsupported URL", async () => {
    process.env.AUDIT_SIEM_WEBHOOK_URL = "not a url";
    expect(isAuditSiemConfigured()).toBe(false);

    process.env.AUDIT_SIEM_WEBHOOK_URL = "ftp://siem.example.com/ingest";
    expect(isAuditSiemConfigured()).toBe(false);

    const queued = await enqueueAuditSiemEvent(makeEntry());
    expect(queued).toBe(false);
    expect(mockDispatchDelivery).not.toHaveBeenCalled();
  });

  it("enqueues matching entries via webhook delivery with private setting precedence", async () => {
    const privateUrl = "https://siem.private.example/ingest?token=private-token";
    const secret = "siem-hmac-secret";
    process.env.AUDIT_SIEM_WEBHOOK_URL = "https://siem.env.example/ingest";
    (globalThis as { privateEnv?: Record<string, unknown> }).privateEnv = {
      [AUDIT_SIEM_WEBHOOK_URL_SETTING]: privateUrl,
      [AUDIT_SIEM_WEBHOOK_SECRET_SETTING]: secret,
      [AUDIT_SIEM_MIN_SEVERITY_SETTING]: "medium",
    };

    const config = resolveAuditSiemConfig();
    expect(config.enabled).toBe(true);
    expect(config.url).toBe(privateUrl);
    expect(config.secret).toBe(secret);
    expect(config.minSeverity).toBe("medium");
    expect(isAuditSiemConfigured()).toBe(true);

    const entry = makeEntry();
    const queued = await enqueueAuditSiemEvent(entry);

    expect(queued).toBe(true);
    expect(mockDispatchDelivery).toHaveBeenCalledTimes(1);
    const [webhook, eventName, payload] = mockDispatchDelivery.mock.calls[0];
    expect(webhook).toEqual(
      expect.objectContaining({
        id: "audit-siem",
        name: "Audit SIEM",
        url: privateUrl,
        active: true,
        tenantId: "tenant-1",
        secret,
        headers: { "X-SveltyCMS-Source": "audit-siem" },
      }),
    );
    expect(eventName).toBe("audit.siem");
    expect(payload).toEqual(
      expect.objectContaining({
        type: "audit.log",
        source: "sveltycms.audit",
        schemaVersion: "1.0.0",
        tenantId: "tenant-1",
      }),
    );
    expect(payload.entry).toEqual(
      expect.objectContaining({
        _id: "audit-1",
        action: "User updated",
        severity: "high",
        details: { role: "admin" },
      }),
    );
    // rawJson is not part of the forwarded event.
    expect(payload.entry.rawJson).toBeUndefined();

    // Secret is attached to the webhook, so webhookDeliveryHandler emits
    // `X-SveltyCMS-Signature: sha256=<hex>` over the serialized body.
    const body = JSON.stringify({ event: eventName, payload });
    const expectedSignature = `sha256=${crypto.createHmac("sha256", secret).update(body).digest("hex")}`;
    expect(computeAuditSiemSignature(body, secret)).toBe(expectedSignature);
  });

  it("falls back to env settings and uses the global tenant when the entry has none", async () => {
    process.env.AUDIT_SIEM_WEBHOOK_URL = "https://siem.env.example/ingest";

    expect(resolveAuditSiemConfig()).toEqual({
      enabled: true,
      url: "https://siem.env.example/ingest",
      secret: null,
      minSeverity: "low",
    });

    const queued = await enqueueAuditSiemEvent(makeEntry({ tenantId: null, severity: "low" }));
    expect(queued).toBe(true);
    const [webhook, , payload] = mockDispatchDelivery.mock.calls[0];
    expect(webhook.tenantId).toBe("global");
    expect(webhook.secret).toBeUndefined();
    expect(payload.tenantId).toBe("global");
  });

  it("filters entries below the configured minimum severity", async () => {
    process.env.AUDIT_SIEM_WEBHOOK_URL = "https://siem.example.com/ingest";
    process.env.AUDIT_SIEM_MIN_SEVERITY = "critical";

    expect(resolveAuditSiemConfig().minSeverity).toBe("critical");
    expect(await enqueueAuditSiemEvent(makeEntry({ severity: "high" }))).toBe(false);
    expect(mockDispatchDelivery).not.toHaveBeenCalled();

    expect(await enqueueAuditSiemEvent(makeEntry({ severity: "critical" }))).toBe(true);
    expect(mockDispatchDelivery).toHaveBeenCalledTimes(1);

    // Invalid severity falls back to the lowest threshold.
    process.env.AUDIT_SIEM_MIN_SEVERITY = "bogus";
    expect(resolveAuditSiemConfig().minSeverity).toBe("low");
  });

  it("swallows dispatch failures and never logs the secret or URL credentials", async () => {
    const url = "https://user:pass@siem.example.com/ingest?token=query-secret";
    const secret = "super-secret-value";
    process.env.AUDIT_SIEM_WEBHOOK_URL = url;
    process.env.AUDIT_SIEM_WEBHOOK_SECRET = secret;
    mockDispatchDelivery.mockRejectedValueOnce(
      new Error(`failed to deliver to ${url} with secret ${secret}`),
    );
    const warnSpy = vi.spyOn(logger, "warn");

    const queued = await enqueueAuditSiemEvent(makeEntry());

    expect(queued).toBe(false);
    expect(warnSpy).toHaveBeenCalled();
    const logged = JSON.stringify(warnSpy.mock.calls);
    expect(logged).not.toContain(secret);
    expect(logged).not.toContain("user:pass");
    expect(logged).not.toContain("query-secret");
    expect(logged).toContain("https://siem.example.com/ingest");
  });

  it("redacts URL credentials and query strings for logging", () => {
    expect(redactAuditSiemUrl("https://user:pass@siem.example.com/ingest?token=secret#frag")).toBe(
      "https://siem.example.com/ingest",
    );
    expect(redactAuditSiemUrl("not a url")).toBe("[invalid-url]");
  });
});
