/**
 * @file src/routes/(app)/config/audit-logs/+page.server.ts
 * @description Server loader and actions for the dedicated Audit Logs viewer (/config/audit-logs).
 *
 * Features:
 * - Strict RBAC gate: requires admin or `config:audit` permission on load and actions
 * - Tenant-scoped audit log querying with search, actor, event type, IP, and date-range filters
 * - Cryptographic hash-chain verification via `auditChainService.verifyChain()`
 */

import { isAdmin } from "@src/databases/auth/constants";
import { hasPermissionWithRoles } from "@src/databases/auth/permissions";
import { raise } from "@utils/error-handling";
import { getAuthenticatedUser } from "@utils/page-guards.server";
import type { Actions, PageServerLoad } from "./$types";

const AUDIT_READ_PERMISSION = "config:audit";
const MAX_FETCH_LIMIT = 500;

interface AuditLogRow {
  _id?: string;
  eventType?: string;
  action?: string;
  actorId?: string;
  actorEmail?: string;
  ipAddress?: string;
  severity?: string;
  result?: string;
  targetType?: string;
  targetId?: string;
  timestamp?: string;
  createdAt?: string;
  chainHash?: string;
  previousHash?: string;
  details?: Record<string, unknown>;
}

function assertAuditAccess(locals: App.Locals): void {
  const user = getAuthenticatedUser(locals);
  if (locals.isAdmin === true || isAdmin(user)) return;
  if (!hasPermissionWithRoles(user, AUDIT_READ_PERMISSION, locals.roles ?? [])) {
    raise(403, "Audit log access required (config:audit)", "FORBIDDEN");
  }
}

function normalizeRow(raw: Record<string, unknown>): AuditLogRow {
  return {
    _id: raw._id ? String(raw._id) : undefined,
    eventType: raw.eventType ? String(raw.eventType) : "unknown",
    action: raw.action ? String(raw.action) : "",
    actorId: raw.actorId ? String(raw.actorId) : undefined,
    actorEmail: raw.actorEmail ? String(raw.actorEmail) : undefined,
    ipAddress: raw.ipAddress ? String(raw.ipAddress) : undefined,
    severity: raw.severity ? String(raw.severity) : "low",
    result: raw.result ? String(raw.result) : "success",
    targetType: raw.targetType ? String(raw.targetType) : undefined,
    targetId: raw.targetId ? String(raw.targetId) : undefined,
    timestamp: String(raw.timestamp ?? raw.createdAt ?? ""),
    chainHash: raw.chainHash ? String(raw.chainHash) : undefined,
    previousHash: raw.previousHash ? String(raw.previousHash) : undefined,
    details:
      raw.details && typeof raw.details === "object"
        ? (raw.details as Record<string, unknown>)
        : undefined,
  };
}

export const load: PageServerLoad = async ({ locals, url }) => {
  assertAuditAccess(locals);

  const search = (url.searchParams.get("search") ?? "").trim();
  const actor = (url.searchParams.get("actor") ?? "").trim();
  const eventType = (url.searchParams.get("eventType") ?? "").trim();
  const ip = (url.searchParams.get("ip") ?? "").trim();
  const from = (url.searchParams.get("from") ?? "").trim();
  const to = (url.searchParams.get("to") ?? "").trim();
  const page = Math.max(1, Number.parseInt(url.searchParams.get("page") ?? "1", 10) || 1);
  const limit = Math.min(
    100,
    Math.max(10, Number.parseInt(url.searchParams.get("limit") ?? "50", 10) || 50),
  );

  const { auditLogService } = await import("@src/services/security/audit-service");
  const result = await auditLogService.queryLogs({
    filters: eventType ? { eventType } : undefined,
    limit: MAX_FETCH_LIMIT,
    tenantId: locals.tenantId,
  });

  const allRows: AuditLogRow[] =
    result?.success && Array.isArray(result.data)
      ? (result.data as unknown as Record<string, unknown>[]).map(normalizeRow)
      : [];

  const eventTypes = Array.from(
    new Set(allRows.map((row) => row.eventType).filter((v): v is string => Boolean(v))),
  ).sort();

  const searchLower = search.toLowerCase();
  const actorLower = actor.toLowerCase();
  const ipLower = ip.toLowerCase();
  const fromMs = from ? Date.parse(from) : Number.NaN;
  const toMs = to ? Date.parse(`${to}T23:59:59.999Z`) : Number.NaN;

  const filtered = allRows.filter((row) => {
    if (eventType && row.eventType !== eventType) return false;
    if (actorLower) {
      const actorHaystack = `${row.actorEmail ?? ""} ${row.actorId ?? ""}`.toLowerCase();
      if (!actorHaystack.includes(actorLower)) return false;
    }
    if (ipLower && !(row.ipAddress ?? "").toLowerCase().includes(ipLower)) return false;
    if (!Number.isNaN(fromMs) || !Number.isNaN(toMs)) {
      const rowMs = Date.parse(row.timestamp ?? "");
      if (Number.isNaN(rowMs)) return false;
      if (!Number.isNaN(fromMs) && rowMs < fromMs) return false;
      if (!Number.isNaN(toMs) && rowMs > toMs) return false;
    }
    if (searchLower) {
      const haystack =
        `${row.action ?? ""} ${row.eventType ?? ""} ${row.actorEmail ?? ""} ${row.actorId ?? ""} ${row.ipAddress ?? ""} ${row.targetId ?? ""}`.toLowerCase();
      if (!haystack.includes(searchLower)) return false;
    }
    return true;
  });

  const total = filtered.length;
  const offset = (page - 1) * limit;
  const logs = filtered.slice(offset, offset + limit);

  return {
    logs,
    total,
    page,
    limit,
    eventTypes,
    filters: { search, actor, eventType, ip, from, to },
  };
};

export const actions: Actions = {
  verifyChain: async ({ locals }) => {
    assertAuditAccess(locals);
    const { auditChainService } = await import("@src/services/audit-chain");
    const verification = await auditChainService.verifyChain(
      locals.tenantId ? String(locals.tenantId) : undefined,
    );
    return { verification };
  },
};
