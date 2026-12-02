/**
 * @file src/services/messaging/deliver.ts
 * @description
 * The one messaging backbone: a single `messages` table, one delivery entry
 * point, one inbox read model.
 *
 * There used to be no notification system at all — the dashboard's
 * "System Messages" widget is a read-only view over static widget config, and
 * the AI chat store is a separate, client-only transcript. Nothing could tell a
 * reviewer that content was waiting. This module is the only writer and the only
 * reader of `messages`; anything that needs to notify somebody calls `deliver`.
 *
 * ### Addressing
 * Every row is addressed to exactly ONE of:
 * - `recipientUserId` — one person (direct message, or a notification for a
 *   concrete assignee);
 * - `recipientRoleId` — every holder of that role. The row is stored ONCE (no
 *   per-user fan-out), and each holder's inbox query includes role-addressed
 *   rows, so adding a reviewer to a role later shows them the existing backlog
 *   instead of losing it. Role ids accept either the role `_id` or its name,
 *   matching the workflow `requiredRole` semantics.
 *
 * A NULL `senderUserId` is the system actor. `kind` is `notification` (system
 * generated) or `direct` (user to user).
 *
 * ### Idempotency
 * `deliver` accepts a `dedupeKey`. A second delivery with the same key inside
 * {@link DEDUPE_WINDOW_MS} returns the existing row with `deduped: true`
 * instead of writing a duplicate — retried workflow steps, replayed events and
 * double-submitted forms therefore announce a pending review once.
 *
 * ### Tenant isolation
 * `tenantId` is part of every write filter and every read filter, so an inbox
 * can never surface another tenant's rows. Tenant-less (single-tenant) rows use
 * the same `null` scope the adapters already use for the rest of the system.
 */

import { getDb } from "@src/databases/db";
import type { BaseEntity, DatabaseId, IDBAdapter, QueryFilter } from "@src/databases/db-interface";
import type { Role } from "@src/databases/auth/types";
import { withSystemScope } from "@src/databases/system-tenant-scope";
import { logger } from "@utils/logger";
import { generateUUID } from "@src/utils/native-utils";

/** System collection holding every message. Collection names are unprefixed. */
export const MESSAGES_COLLECTION = "messages";

/** A repeated `dedupeKey` inside this window is the same announcement. */
export const DEDUPE_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Per-user preference key: email a copy of new notifications. Off by default. */
export const EMAIL_NOTIFICATIONS_PREFERENCE = "messages.emailNotifications";

/** Email notifications must be opted into, never opted out of. */
export const DEFAULT_EMAIL_NOTIFICATIONS = false;

export type MessageKind = "notification" | "direct";

/** One row of the `messages` table. */
export interface Message extends BaseEntity {
  /** NULL = system generated. */
  senderUserId?: string | null;
  /** Addressed to one user; mutually exclusive with `recipientRoleId`. */
  recipientUserId?: string | null;
  /** Addressed to every holder of this role id/name. */
  recipientRoleId?: string | null;
  kind: MessageKind;
  subject: string;
  body: string;
  /** Groups replies/notifications about one entry or conversation. */
  threadId?: string | null;
  /** Idempotency key for at-most-one delivery per window. */
  dedupeKey?: string | null;
  /** NULL = unread. */
  readAt?: Date | string | null;
  metadata?: Record<string, unknown> | null;
}

export interface DeliverInput {
  tenantId?: string | null;
  /** Exactly one recipient form is required. */
  recipientUserId?: string | null;
  recipientRoleId?: string | null;
  kind?: MessageKind;
  subject: string;
  body: string;
  threadId?: string | null;
  dedupeKey?: string | null;
  senderUserId?: string | null;
  metadata?: Record<string, unknown> | null;
}

export interface DeliverResult {
  success: boolean;
  /** True when a new row was written. */
  created: boolean;
  /** True when an equivalent row inside the dedupe window was reused. */
  deduped: boolean;
  message: Message | null;
  error?: string;
}

/** Who is reading: one user plus the role keys they currently hold. */
export interface InboxScope {
  tenantId?: string | null;
  userId: string;
  /** Role `_id`s AND names the user holds; role-addressed rows match either. */
  roleIds?: string[];
}

export interface InboxQuery extends InboxScope {
  limit?: number;
  unreadOnly?: boolean;
}

const MAX_INBOX_LIMIT = 200;
const PRUNE_BATCH = 200;

type Adapter = IDBAdapter;

function requireDb(db?: Adapter | null): Adapter {
  const resolved = db ?? getDb();
  if (!resolved) {
    throw new Error("Messaging requires a connected database adapter");
  }
  return resolved;
}

/** Timestamp columns arrive as Date (Drizzle), number (sqlite raw) or ISO string. */
function toEpochMs(value: unknown): number | null {
  if (value == null) return null;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isNaN(ms) ? null : ms;
  }
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const parsed = Date.parse(String(value));
  return Number.isNaN(parsed) ? null : parsed;
}

function tenantOptions(tenantId?: string | null) {
  return {
    tenantId: (tenantId ?? undefined) as DatabaseId | undefined,
    bypassCache: true as const,
  };
}

function describe(result: { success: boolean; message?: string }): string {
  return result.success ? "" : (result.message ?? "unknown database error");
}

/** Engine spellings of "a UNIQUE constraint rejected this write". */
const UNIQUE_VIOLATION_RE = /unique|duplicate|E11000|ER_DUP_ENTRY|23505|1062/i;

function isUniqueViolation(message: string): boolean {
  return UNIQUE_VIOLATION_RE.test(message);
}

/** True when `row` is inside the dedupe window (or carries no usable timestamp). */
function withinDedupeWindow(row: Message, now = Date.now()): boolean {
  const created = toEpochMs(row.createdAt);
  return created === null || created >= now - DEDUPE_WINDOW_MS;
}

/**
 * Newest row holding this `(tenantId, dedupeKey)` slot, inside or outside the
 * window — outside the window the row is a stale announcement whose slot can be
 * reused (the unique index makes the key single-owner, not single-use).
 */
async function findDedupeRow(
  adapter: Adapter,
  tenantId: string | null,
  dedupeKey: string,
  options: ReturnType<typeof tenantOptions>,
): Promise<Message | null> {
  const existing = await adapter.crud.findMany<Message>(
    MESSAGES_COLLECTION,
    {
      tenantId: tenantId as string | null,
      dedupeKey,
    } as unknown as QueryFilter<Message>,
    { ...options, limit: 1, sort: { createdAt: "desc" } },
  );
  if (!existing.success || !Array.isArray(existing.data)) return null;
  return (existing.data[0] as Message | undefined) ?? null;
}

/**
 * Resolve a role NAME to the role `_id` before it lands in `recipientRoleId`.
 *
 * Workflow `requiredRole` accepts either form, but `recipientRoleId` is a
 * `varchar(36)` id column: a display name ("Content Reviewer") is both the wrong
 * key for the inbox index and long enough to overflow. Unresolvable keys are
 * passed through unchanged (a role row can be missing during boot/seed); the
 * inbox compares role ids AND names, so such a row still reaches its holders.
 */
async function resolveRoleKey(
  adapter: Adapter,
  roleKey: string,
  tenantId: string | null,
): Promise<string> {
  const source = (adapter as { auth?: { getAllRoles?: (opts?: unknown) => Promise<Role[]> } }).auth;
  if (!source || typeof source.getAllRoles !== "function") return roleKey;
  try {
    const scope = tenantId
      ? { tenantId: tenantId as DatabaseId }
      : { ...withSystemScope("auth-bootstrap") };
    const roles = await source.getAllRoles(scope);
    if (!Array.isArray(roles) || roles.length === 0) return roleKey;
    const wanted = roleKey.trim().toLowerCase();
    const match =
      roles.find((role) => String(role?._id ?? "") === roleKey) ??
      roles.find(
        (role) =>
          String(role?.name ?? "")
            .trim()
            .toLowerCase() === wanted,
      );
    return match?._id !== undefined && match._id !== null ? String(match._id) : roleKey;
  } catch (error) {
    logger.debug("[Messaging] could not resolve a role key, storing it verbatim", error);
    return roleKey;
  }
}

/**
 * Write one message. The single entry point every producer uses.
 *
 * Throws on invalid input (a producer bug), resolves `success: false` on a
 * storage failure so a notification can never abort the business operation
 * that triggered it.
 */
export async function deliver(input: DeliverInput, db?: Adapter | null): Promise<DeliverResult> {
  const requestedRole = input.recipientRoleId ? String(input.recipientRoleId) : null;
  const subject = String(input.subject ?? "").trim();
  const body = String(input.body ?? "").trim();

  if (!input.recipientUserId && !requestedRole) {
    throw new Error("deliver(): recipientUserId or recipientRoleId is required");
  }
  if (input.recipientUserId && requestedRole) {
    throw new Error("deliver(): a message has exactly one recipient (user OR role)");
  }
  if (!subject) {
    throw new Error("deliver(): subject is required");
  }

  const adapter = requireDb(db);
  const tenantId = input.tenantId ? String(input.tenantId) : null;
  const recipientUserId = input.recipientUserId ? String(input.recipientUserId) : null;
  // A role NAME is not a role id: resolve it before it becomes `recipientRoleId`.
  const recipientRoleId = requestedRole
    ? await resolveRoleKey(adapter, requestedRole, tenantId)
    : null;
  const dedupeKey = input.dedupeKey ? String(input.dedupeKey) : null;
  const options = tenantOptions(tenantId);

  // Idempotency: same tenant + key inside the window is the same announcement.
  if (dedupeKey) {
    const existing = await findDedupeRow(adapter, tenantId, dedupeKey, options);
    if (existing && withinDedupeWindow(existing)) {
      return { success: true, created: false, deduped: true, message: existing };
    }
  }

  const row = {
    _id: generateUUID(),
    tenantId,
    senderUserId: input.senderUserId ? String(input.senderUserId) : null,
    recipientUserId,
    recipientRoleId,
    kind: input.kind ?? "notification",
    subject,
    body,
    threadId: input.threadId ? String(input.threadId) : null,
    dedupeKey,
    readAt: null,
    metadata: input.metadata ?? {},
  };

  /**
   * Settle a `(tenantId, dedupeKey)` race that the unique index just rejected.
   *
   * The pre-insert read is not a lock: two concurrent callers can both see "no
   * row" and both insert. The index allows exactly one winner, the loser lands
   * here and must answer with the winner's row instead of a second announcement.
   * A winner outside the 24h window is a stale slot — it is rewritten in place so
   * the key keeps one owner and the readers still see a NEW announcement.
   */
  const settleDedupeRace = async (): Promise<DeliverResult | null> => {
    if (!dedupeKey) return null;
    const existing = await findDedupeRow(adapter, tenantId, dedupeKey, options);
    if (!existing) return null;
    if (withinDedupeWindow(existing)) {
      return { success: true, created: false, deduped: true, message: existing };
    }
    const refreshedAt = new Date();
    const rewritten = { ...row, _id: existing._id, createdAt: refreshedAt };
    const written = await adapter.crud.update<Message>(
      MESSAGES_COLLECTION,
      existing._id as DatabaseId,
      {
        senderUserId: row.senderUserId,
        recipientUserId,
        recipientRoleId,
        kind: row.kind,
        subject,
        body,
        threadId: row.threadId,
        readAt: null,
        metadata: row.metadata,
        createdAt: refreshedAt,
      } as any,
      options,
    );
    if (!written.success) return null;
    return {
      success: true,
      created: true,
      deduped: false,
      message: (written.data as Message) ?? (rewritten as unknown as Message),
    };
  };

  try {
    const inserted = await adapter.crud.insert<Message>(
      MESSAGES_COLLECTION,
      row as unknown as Message,
      options,
    );
    if (!inserted.success) {
      if (isUniqueViolation(describe(inserted))) {
        const settled = await settleDedupeRace();
        if (settled) return settled;
      }
      logger.warn(`[Messaging] deliver failed: ${describe(inserted)}`);
      return {
        success: false,
        created: false,
        deduped: false,
        message: null,
        error: describe(inserted),
      };
    }
    return {
      success: true,
      created: true,
      deduped: false,
      message: (inserted.data as Message) ?? (row as unknown as Message),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (isUniqueViolation(message)) {
      const settled = await settleDedupeRace();
      if (settled) return settled;
    }
    logger.warn(`[Messaging] deliver threw: ${message}`);
    return { success: false, created: false, deduped: false, message: null, error: message };
  }
}

/** Merge two already-sorted inbox halves, de-duplicating by `_id`. */
function mergeInbox(parts: Message[][], limit: number, unreadOnly: boolean): Message[] {
  const byId = new Map<string, Message>();
  for (const part of parts) {
    for (const row of part) {
      const id = String(row._id);
      if (!byId.has(id)) byId.set(id, row);
    }
  }
  const merged = [...byId.values()].sort(
    (a, b) => (toEpochMs(b.createdAt) ?? 0) - (toEpochMs(a.createdAt) ?? 0),
  );
  const filtered = unreadOnly ? merged.filter((row) => toEpochMs(row.readAt) === null) : merged;
  return filtered.slice(0, limit);
}

/**
 * The inbox read model: rows addressed to the user directly OR to any role the
 * user holds, newest first, bounded by `limit`.
 *
 * Two indexed queries instead of one `$or` so every engine uses the
 * `recipientUserId+readAt` / `recipientRoleId+readAt` indexes.
 */
export async function listInbox(query: InboxQuery, db?: Adapter | null): Promise<Message[]> {
  const adapter = requireDb(db);
  const limit = Math.min(Math.max(1, query.limit ?? 50), MAX_INBOX_LIMIT);
  const options = tenantOptions(query.tenantId);
  const roleIds = (query.roleIds ?? []).filter(Boolean).map(String);

  const direct = await adapter.crud.findMany<Message>(
    MESSAGES_COLLECTION,
    {
      tenantId: (query.tenantId ?? null) as string | null,
      recipientUserId: String(query.userId),
    } as unknown as QueryFilter<Message>,
    { ...options, limit, sort: { createdAt: "desc" } },
  );
  if (!direct.success) {
    logger.warn(`[Messaging] inbox (user) read failed: ${describe(direct)}`);
    return [];
  }

  let roleRows: Message[] = [];
  if (roleIds.length > 0) {
    const byRole = await adapter.crud.findMany<Message>(
      MESSAGES_COLLECTION,
      {
        tenantId: (query.tenantId ?? null) as string | null,
        recipientRoleId: { $in: roleIds },
      } as unknown as QueryFilter<Message>,
      { ...options, limit, sort: { createdAt: "desc" } },
    );
    if (byRole.success) {
      roleRows = Array.isArray(byRole.data) ? byRole.data : [];
    } else {
      logger.warn(`[Messaging] inbox (role) read failed: ${describe(byRole)}`);
    }
  }

  return mergeInbox(
    [Array.isArray(direct.data) ? direct.data : [], roleRows],
    limit,
    query.unreadOnly === true,
  );
}

/** Unread rows across both recipient forms (one row is addressed exactly once). */
export async function unreadCount(scope: InboxScope, db?: Adapter | null): Promise<number> {
  const adapter = requireDb(db);
  const options = { ...tenantOptions(scope.tenantId), mode: "exact" as const };
  const roleIds = (scope.roleIds ?? []).filter(Boolean).map(String);

  const direct = await adapter.crud.count<Message>(
    MESSAGES_COLLECTION,
    {
      tenantId: (scope.tenantId ?? null) as string | null,
      recipientUserId: String(scope.userId),
      readAt: null,
    } as unknown as QueryFilter<Message>,
    options,
  );
  let total = direct.success && typeof direct.data === "number" ? direct.data : 0;

  if (roleIds.length > 0) {
    const byRole = await adapter.crud.count<Message>(
      MESSAGES_COLLECTION,
      {
        tenantId: (scope.tenantId ?? null) as string | null,
        recipientRoleId: { $in: roleIds },
        readAt: null,
      } as unknown as QueryFilter<Message>,
      options,
    );
    if (byRole.success && typeof byRole.data === "number") total += byRole.data;
  }
  return total;
}

/**
 * Stamp `readAt` on rows the caller is actually addressed by. Ids that belong to
 * another user/tenant, or that no longer exist, are ignored — the count is what
 * was really marked.
 */
export async function markRead(
  ids: string[],
  scope: InboxScope,
  db?: Adapter | null,
): Promise<number> {
  const adapter = requireDb(db);
  if (!Array.isArray(ids) || ids.length === 0) return 0;
  const roleIds = new Set((scope.roleIds ?? []).filter(Boolean).map(String));
  const options = tenantOptions(scope.tenantId);
  let updated = 0;
  const seen = new Set<string>();

  for (const rawId of ids.slice(0, MAX_INBOX_LIMIT)) {
    const id = String(rawId);
    if (seen.has(id)) continue;
    seen.add(id);

    const found = await adapter.crud.findOne<Message>(
      MESSAGES_COLLECTION,
      { _id: id } as unknown as QueryFilter<Message>,
      options,
    );
    if (!found.success || !found.data) continue;
    const row = found.data as Message;
    if (toEpochMs(row.readAt) !== null) continue;

    const addressedToUser =
      row.recipientUserId && String(row.recipientUserId) === String(scope.userId);
    const addressedToRole = row.recipientRoleId && roleIds.has(String(row.recipientRoleId));
    if (!addressedToUser && !addressedToRole) continue;

    const written = await adapter.crud.update<Message>(
      MESSAGES_COLLECTION,
      id as DatabaseId,
      { readAt: new Date() } as any,
      options,
    );
    if (written.success) updated += 1;
  }
  return updated;
}

/** Mark every unread row currently visible in the caller's inbox. */
export async function markAllRead(scope: InboxScope, db?: Adapter | null): Promise<number> {
  const rows = await listInbox({ ...scope, unreadOnly: true, limit: MAX_INBOX_LIMIT }, db);
  return markRead(
    rows.map((row) => String(row._id)),
    scope,
    db,
  );
}

export interface PruneOptions {
  /** Restrict to one tenant; omitted prunes every tenant (scheduler scope). */
  tenantId?: string | null;
  /** Read rows older than this are removed. */
  readRetentionDays?: number;
  /** Unread rows are kept longer — they may still be someone's to-do. */
  unreadRetentionDays?: number;
  /** Clock override for tests. */
  now?: number;
}

export interface PruneResult {
  deleted: number;
  read: number;
  unread: number;
}

/** Delete rows in bounded batches so no single statement locks a table. */
async function deleteRows(
  adapter: Adapter,
  ids: string[],
  tenantId?: string | null,
): Promise<number> {
  let deleted = 0;
  for (let i = 0; i < ids.length; i += PRUNE_BATCH) {
    const chunk = ids.slice(i, i + PRUNE_BATCH);
    const result = await adapter.crud.deleteMany<Message>(
      MESSAGES_COLLECTION,
      { _id: { $in: chunk } } as unknown as QueryFilter<Message>,
      tenantId ? { tenantId: tenantId as DatabaseId } : { ...withSystemScope("scheduler") },
    );
    if (result.success && typeof result.data?.deletedCount === "number") {
      deleted += result.data.deletedCount;
    }
  }
  return deleted;
}

/**
 * Retention pass: read messages past `readRetentionDays` (default 90) and
 * unread past `unreadRetentionDays` (default 365). Timestamps are compared in
 * JS because `readAt IS NOT NULL` is the one predicate every engine spells
 * differently; candidate selection is still index-backed on `createdAt`.
 */
export async function pruneMessages(
  options: PruneOptions = {},
  db?: Adapter | null,
): Promise<PruneResult> {
  const adapter = requireDb(db);
  const now = options.now ?? Date.now();
  const readDays = Math.max(1, options.readRetentionDays ?? 90);
  const unreadDays = Math.max(1, options.unreadRetentionDays ?? 365);
  const tenantId = options.tenantId ? String(options.tenantId) : null;
  const readCutoff = new Date(now - readDays * 24 * 60 * 60 * 1000);
  const unreadCutoff = new Date(now - unreadDays * 24 * 60 * 60 * 1000);

  const readIds: string[] = [];
  const unreadIds: string[] = [];

  const readCandidates = await adapter.crud.findMany<Message>(
    MESSAGES_COLLECTION,
    {
      tenantId: tenantId as string | null,
      createdAt: { $lt: readCutoff },
    } as unknown as QueryFilter<Message>,
    { ...tenantOptions(tenantId), limit: 1000, sort: { createdAt: "asc" } },
  );
  if (readCandidates.success) {
    for (const row of readCandidates.data ?? []) {
      const read = toEpochMs((row as Message).readAt);
      if (read !== null && read <= readCutoff.getTime()) readIds.push(String(row._id));
    }
  }

  const unreadCandidates = await adapter.crud.findMany<Message>(
    MESSAGES_COLLECTION,
    {
      tenantId: tenantId as string | null,
      createdAt: { $lt: unreadCutoff },
    } as unknown as QueryFilter<Message>,
    { ...tenantOptions(tenantId), limit: 1000, sort: { createdAt: "asc" } },
  );
  if (unreadCandidates.success) {
    for (const row of unreadCandidates.data ?? []) {
      if (toEpochMs((row as Message).readAt) === null) unreadIds.push(String(row._id));
    }
  }

  const read = await deleteRows(adapter, readIds, tenantId);
  const unread = await deleteRows(adapter, unreadIds, tenantId);
  if (read + unread > 0) {
    logger.info(`[Messaging] pruned ${read} read + ${unread} unread messages`);
  }
  return { deleted: read + unread, read, unread };
}

export interface PreferenceScope {
  userId: string;
  tenantId?: string | null;
}

/** Read the per-user "email me a copy" toggle (default: off). */
export async function getEmailNotificationPreference(
  scope: PreferenceScope,
  db?: Adapter | null,
): Promise<boolean> {
  const adapter = requireDb(db);
  const result = await adapter.system.preferences.get<boolean>(EMAIL_NOTIFICATIONS_PREFERENCE, {
    scope: "user",
    userId: scope.userId as DatabaseId,
    tenantId: (scope.tenantId ?? null) as DatabaseId | null,
  });
  if (!result.success || typeof result.data !== "boolean") return DEFAULT_EMAIL_NOTIFICATIONS;
  return result.data;
}

/** Persist the per-user "email me a copy" toggle. */
export async function setEmailNotificationPreference(
  scope: PreferenceScope,
  enabled: boolean,
  db?: Adapter | null,
): Promise<boolean> {
  const adapter = requireDb(db);
  const result = await adapter.system.preferences.set<boolean>(
    EMAIL_NOTIFICATIONS_PREFERENCE,
    enabled === true,
    {
      scope: "user",
      userId: scope.userId as DatabaseId,
      tenantId: (scope.tenantId ?? null) as DatabaseId | null,
    },
  );
  return result.success;
}
