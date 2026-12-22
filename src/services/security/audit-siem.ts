/**
 * @file src/services/security/audit-siem.ts
 * @description Optional SIEM forwarding for persisted audit entries through the durable webhook pipeline.
 *
 * Forwarding is fire-and-forget and never blocks or fails an audit write: missing
 * or invalid configuration is treated as disabled, and delivery retries/backoff
 * reuse the existing `webhook-delivery` job queue via `webhookService.dispatchDelivery()`.
 *
 * Features:
 * - `AUDIT_SIEM_WEBHOOK_URL` setting/env (private setting first, env fallback)
 * - Optional `AUDIT_SIEM_WEBHOOK_SECRET` — passed to the webhook delivery handler,
 *   which signs the serialized request body as `X-SveltyCMS-Signature: sha256=<hmac>`
 * - `AUDIT_SIEM_MIN_SEVERITY` (`low` | `medium` | `high` | `critical`, default `low`)
 * - Durable enqueue through the existing `webhook-delivery` job (retry/backoff/DLQ)
 * - Secret and URL credentials are never logged
 */

import crypto from "node:crypto";
import type { Webhook } from "@src/services/background/webhook-service";
import { getPrivateSettingSync } from "@src/services/core/settings-service";
import type {
  AuditLogEntry,
  AuditSeverity,
  BufferedAuditEntry,
} from "@src/services/security/audit-service";
import { isBenchmarkExternalServicesDisabled } from "@utils/benchmark-runtime";
import { nowISODateString } from "@utils/date";
import { logger } from "@utils/logger";

export const AUDIT_SIEM_WEBHOOK_URL_SETTING = "AUDIT_SIEM_WEBHOOK_URL";
export const AUDIT_SIEM_WEBHOOK_SECRET_SETTING = "AUDIT_SIEM_WEBHOOK_SECRET";
export const AUDIT_SIEM_MIN_SEVERITY_SETTING = "AUDIT_SIEM_MIN_SEVERITY";
export const AUDIT_SIEM_EVENT_NAME = "audit.siem";
export const DEFAULT_AUDIT_SIEM_MIN_SEVERITY: AuditSeverity = "low";

const AUDIT_SIEM_SCHEMA_VERSION = "1.0.0";
const SEVERITIES: readonly AuditSeverity[] = ["low", "medium", "high", "critical"];
const SEVERITY_RANK: Record<AuditSeverity, number> = {
  low: 0,
  medium: 1,
  high: 2,
  critical: 3,
};

export interface AuditSiemConfig {
  enabled: boolean;
  url: string | null;
  secret: string | null;
  minSeverity: AuditSeverity;
}

export interface AuditSiemEvent {
  type: "audit.log";
  source: "sveltycms.audit";
  schemaVersion: string;
  tenantId: string;
  timestamp: string;
  entry: Record<string, unknown>;
}

/** Private setting first, environment variable fallback. */
function readSettingOrEnv(key: string): string | undefined {
  try {
    const readPrivate = getPrivateSettingSync as unknown as (settingKey: string) => unknown;
    const value = readPrivate(key);
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
    if (typeof value === "boolean") return value ? "true" : "false";
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  } catch (err) {
    logger.debug(`[AuditSIEM] Private setting ${key} unavailable`, err);
  }
  const envValue = process.env[key];
  if (typeof envValue === "string" && envValue.trim() !== "") return envValue.trim();
  return undefined;
}

function normalizeSeverity(value: unknown): AuditSeverity | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return (SEVERITIES as readonly string[]).includes(normalized)
    ? (normalized as AuditSeverity)
    : null;
}

/** Strip URL credentials/query so log lines never reveal them. */
export function redactAuditSiemUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    return "[invalid-url]";
  }
}

function scrubSensitiveText(text: string, config: AuditSiemConfig): string {
  let scrubbed = text;
  if (config.url) {
    scrubbed = scrubbed.split(config.url).join(redactAuditSiemUrl(config.url));
  }
  if (config.secret) {
    scrubbed = scrubbed.split(config.secret).join("[REDACTED]");
  }
  return scrubbed;
}

/**
 * Resolve the effective SIEM configuration. Invalid values fail closed to disabled
 * so audit writes continue unaffected.
 */
export function resolveAuditSiemConfig(): AuditSiemConfig {
  const rawUrl = readSettingOrEnv(AUDIT_SIEM_WEBHOOK_URL_SETTING);
  const secret = readSettingOrEnv(AUDIT_SIEM_WEBHOOK_SECRET_SETTING) ?? null;
  const minSeverity =
    normalizeSeverity(readSettingOrEnv(AUDIT_SIEM_MIN_SEVERITY_SETTING)) ??
    DEFAULT_AUDIT_SIEM_MIN_SEVERITY;
  const trimmedUrl = rawUrl?.trim() ?? "";

  if (!trimmedUrl) {
    return { enabled: false, url: null, secret, minSeverity };
  }

  try {
    const parsed = new URL(trimmedUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      logger.debug("[AuditSIEM] Ignoring SIEM webhook URL with unsupported protocol");
      return { enabled: false, url: null, secret, minSeverity };
    }
  } catch {
    // Do not log the raw value: it may contain credentials.
    logger.debug("[AuditSIEM] Ignoring invalid SIEM webhook URL");
    return { enabled: false, url: null, secret, minSeverity };
  }

  return { enabled: true, url: trimmedUrl, secret, minSeverity };
}

export function isAuditSiemConfigured(): boolean {
  return resolveAuditSiemConfig().enabled;
}

/**
 * HMAC-SHA256 signature helper matching the webhook delivery handler's
 * `X-SveltyCMS-Signature` header format (`sha256=<hex>`).
 */
export function computeAuditSiemSignature(body: string, secret: string): string {
  const digest = crypto.createHmac("sha256", secret).update(body).digest("hex");
  return `sha256=${digest}`;
}

function serializeAuditEntry(entry: AuditLogEntry | BufferedAuditEntry): Record<string, unknown> {
  const { rawJson: _rawJson, ...rest } = entry as AuditLogEntry & { rawJson?: string };
  return rest as Record<string, unknown>;
}

/**
 * Enqueue one persisted audit entry for SIEM forwarding.
 *
 * Returns `true` when a delivery job was queued, `false` when SIEM is disabled,
 * filtered out, in benchmark mode, or enqueueing failed. Never throws.
 */
export async function enqueueAuditSiemEvent(
  entry: AuditLogEntry | BufferedAuditEntry,
): Promise<boolean> {
  const config = resolveAuditSiemConfig();
  if (!config.enabled || !config.url) return false;
  if (isBenchmarkExternalServicesDisabled()) return false;

  const entrySeverity = normalizeSeverity(entry?.severity) ?? "low";
  if (SEVERITY_RANK[entrySeverity] < SEVERITY_RANK[config.minSeverity]) {
    return false;
  }

  const tenantId = entry?.tenantId ? String(entry.tenantId) : "global";

  try {
    const webhook: Webhook = {
      id: "audit-siem",
      name: "Audit SIEM",
      url: config.url,
      events: [],
      active: true,
      tenantId,
      headers: { "X-SveltyCMS-Source": "audit-siem" },
      ...(config.secret ? { secret: config.secret } : {}),
    };
    const event: AuditSiemEvent = {
      type: "audit.log",
      source: "sveltycms.audit",
      schemaVersion: AUDIT_SIEM_SCHEMA_VERSION,
      tenantId,
      timestamp: nowISODateString(),
      entry: serializeAuditEntry(entry),
    };
    const { webhookService } = await import("@src/services/background/webhook-service");
    await webhookService.dispatchDelivery(webhook, AUDIT_SIEM_EVENT_NAME, event);
    return true;
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : String(error);
    const safeMessage = scrubSensitiveText(rawMessage, config);
    logger.warn(
      `[AuditSIEM] Failed to enqueue audit event for ${config.url ? redactAuditSiemUrl(config.url) : "unknown-url"}: ${safeMessage}`,
    );
    return false;
  }
}
