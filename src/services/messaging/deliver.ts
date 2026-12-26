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
 *   matching the workflow `requiredRole` semantics. Per-user read timestamps
 *   live in `metadata.readBy` so one reviewer marking a shared notification
 *   read never clears it for another holder of the same role.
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
import type {
  BaseEntity,
  DatabaseId,
  EntityUpdate,
  IDBAdapter,
  QueryFilter,
} from "@src/databases/db-interface";
import type { Role, User } from "@src/databases/auth/types";
import { withSystemScope } from "@src/databases/system-tenant-scope";
import { nowISODateString } from "@utils/date";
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

/**
 * Role keys a message can be addressed to: role `_id`s AND role names, because
 * workflow `requiredRole` accepts either form.
 *
 * `roles` MUST already be narrowed to the roles the caller holds — passing the
 * whole tenant role table would let an author read a row addressed to `reviewer`.
 */
export function inboxRoleKeysFor(user: User, roles: Role[] = []): string[] {
  const keys = new Set<string>();
  for (const role of roles) {
    if (role._id) keys.add(String(role._id));
    if (role.name) keys.add(String(role.name));
  }
  for (const id of user.roleIds ?? []) keys.add(String(id));
  if (user.role) keys.add(String(user.role));
  return [...keys];
}

export interface InboxQuery extends InboxScope {
  limit?: number;
  unreadOnly?: boolean;
}

const MAX_INBOX_LIMIT = 200;
const ROLE_UNREAD_SCAN_LIMIT = 1000;
const PRUNE_BATCH = 200;
const UNREAD_COUNT_CACHE_TTL_MS = 15_000;
const UNREAD_COUNT_CACHE_MAX_ENTRIES = 5_000;

type Adapter = IDBAdapter;

interface CachedUnreadCount {
  count: number;
  expiresAt: number;
}

let unreadCountCacheByAdapter = new WeakMap<object, Map<string, CachedUnreadCount>>();

function unreadCountCacheKey(
  tenantId: string | null | undefined,
  userId: string,
  roleIds: string[],
): string {
  return `${tenantId ? String(tenantId) : "global"}|${userId}|${[...roleIds].sort().join(",")}`;
}

function invalidateUnreadCountCache(
  adapter: Adapter,
  tenantId?: string | null,
  userId?: string,
): void {
  const bucket = unreadCountCacheByAdapter.get(adapter);
  if (!bucket || bucket.size === 0) return;
  if (tenantId === undefined && userId === undefined) {
    bucket.clear();
    return;
  }
  const tenantPrefix = `${tenantId ? String(tenantId) : "global"}|`;
  const matchPrefix = userId !== undefined ? `${tenantPrefix}${userId}|` : tenantPrefix;
  for (const key of bucket.keys()) {
    if (key.startsWith(matchPrefix)) {
      bucket.delete(key);
    }
  }
}

/** Clear cached unread counts (all adapters when omitted, or a single adapter). */
export function clearUnreadCountCache(db?: Adapter | null): void {
  if (db) {
    unreadCountCacheByAdapter.delete(db);
    return;
  }
  unreadCountCacheByAdapter = new WeakMap();
}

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
    invalidateUnreadCountCache(adapter, tenantId, recipientUserId ?? undefined);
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
    const createdMessage = (inserted.data as Message) ?? (row as unknown as Message);
    invalidateUnreadCountCache(adapter, tenantId, recipientUserId ?? undefined);
    // Opt-in email copy: only when explicitly addressed to a user who enabled
    // `messages.emailNotifications` AND SMTP is configured. Fire-and-forget so
    // mail failures never block or fail inbox delivery.
    if (input.recipientUserId) {
      void sendOptionalEmailCopy(
        {
          tenantId: input.tenantId ?? null,
          userId: input.recipientUserId,
          subject: input.subject,
          body: input.body,
        },
        adapter,
      );
    }
    return {
      success: true,
      created: true,
      deduped: false,
      message: createdMessage,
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

/**
 * Parse `row.metadata` defensively across all four DB adapters.
 *
 * SQLite and MariaDB JSON columns can arrive as JSON strings depending on the
 * query path; PostgreSQL and MongoDB return plain objects. Malformed payloads
 * degrade cleanly to `{}`.
 */
export function parseMessageMetadata(metadata: unknown): Record<string, unknown> {
  if (metadata == null) return {};
  if (typeof metadata === "string") {
    if (!metadata.trim()) return {};
    try {
      const parsed: unknown = JSON.parse(metadata);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return {};
    } catch (error) {
      logger.debug("[Messaging] malformed message metadata JSON, ignoring", error);
      return {};
    }
  }
  if (typeof metadata === "object" && !Array.isArray(metadata)) {
    return metadata as Record<string, unknown>;
  }
  return {};
}

/**
 * Resolve the caller-specific `readAt` timestamp for one message row.
 *
 * Direct user messages stamp the `readAt` column directly; role-addressed
 * messages leave `readAt` NULL and store per-user ISO timestamps in
 * `metadata.readBy[userId]`.
 */
export function readAtForUser(row: Message, userId: string): Date | string | null {
  const directMs = toEpochMs(row.readAt);
  if (directMs !== null) {
    return typeof row.readAt === "number" ? new Date(directMs) : (row.readAt as Date | string);
  }
  const meta = parseMessageMetadata(row.metadata);
  const readBy = meta.readBy;
  if (!readBy || typeof readBy !== "object" || Array.isArray(readBy)) return null;
  const key = String(userId);
  if (!Object.prototype.hasOwnProperty.call(readBy, key)) return null;
  const stamp = (readBy as Record<string, unknown>)[key];
  if (stamp == null || toEpochMs(stamp) === null) return null;
  return stamp instanceof Date || typeof stamp === "string" ? stamp : String(stamp);
}

/** Merge two already-sorted inbox halves, de-duplicating by `_id` and projecting per-user `readAt`. */
function mergeInbox(
  parts: Message[][],
  userId: string,
  limit: number,
  unreadOnly: boolean,
): Message[] {
  const byId = new Map<string, Message>();
  for (const part of parts) {
    for (const row of part) {
      const id = String(row._id);
      if (!byId.has(id)) {
        byId.set(id, { ...row, readAt: readAtForUser(row, userId) });
      }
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
 * user holds, newest first, bounded by `limit`. Every returned row has its
 * `readAt` projected for `query.userId`.
 *
 * Two indexed queries instead of one `$or` so every engine uses the
 * `recipientUserId+readAt` / `recipientRoleId+readAt` indexes.
 */
export async function listInbox(query: InboxQuery, db?: Adapter | null): Promise<Message[]> {
  const adapter = requireDb(db);
  const limit = Math.min(Math.max(1, query.limit ?? 50), MAX_INBOX_LIMIT);
  const options = tenantOptions(query.tenantId);
  const userId = String(query.userId);
  const roleIds = (query.roleIds ?? []).filter(Boolean).map(String);
  const unreadOnly = query.unreadOnly === true;

  const directFilter: Record<string, unknown> = {
    tenantId: (query.tenantId ?? null) as string | null,
    recipientUserId: userId,
  };
  if (unreadOnly) directFilter.readAt = null;

  const direct = await adapter.crud.findMany<Message>(
    MESSAGES_COLLECTION,
    directFilter as unknown as QueryFilter<Message>,
    { ...options, limit, sort: { createdAt: "desc" } },
  );
  if (!direct.success) {
    logger.warn(`[Messaging] inbox (user) read failed: ${describe(direct)}`);
    return [];
  }

  let roleRows: Message[] = [];
  if (roleIds.length > 0) {
    const roleFilter: Record<string, unknown> = {
      tenantId: (query.tenantId ?? null) as string | null,
      recipientRoleId: { $in: roleIds },
    };
    if (unreadOnly) roleFilter.readAt = null;
    const byRole = await adapter.crud.findMany<Message>(
      MESSAGES_COLLECTION,
      roleFilter as unknown as QueryFilter<Message>,
      { ...options, limit: unreadOnly ? MAX_INBOX_LIMIT : limit, sort: { createdAt: "desc" } },
    );
    if (byRole.success) {
      roleRows = Array.isArray(byRole.data) ? byRole.data : [];
    } else {
      logger.warn(`[Messaging] inbox (role) read failed: ${describe(byRole)}`);
    }
  }

  return mergeInbox(
    [Array.isArray(direct.data) ? direct.data : [], roleRows],
    userId,
    limit,
    unreadOnly,
  );
}

/** Unread rows across both recipient forms (one row is addressed exactly once). */
export async function unreadCount(scope: InboxScope, db?: Adapter | null): Promise<number> {
  const adapter = requireDb(db);
  const userId = String(scope.userId);
  const roleIds = (scope.roleIds ?? []).filter(Boolean).map(String);
  const cacheKey = unreadCountCacheKey(scope.tenantId, userId, roleIds);

  let bucket = unreadCountCacheByAdapter.get(adapter);
  const cached = bucket?.get(cacheKey);
  if (cached) {
    if (cached.expiresAt > Date.now()) {
      return cached.count;
    }
    bucket?.delete(cacheKey);
  }

  const options = { ...tenantOptions(scope.tenantId), mode: "exact" as const };
  const direct = await adapter.crud.count<Message>(
    MESSAGES_COLLECTION,
    {
      tenantId: (scope.tenantId ?? null) as string | null,
      recipientUserId: userId,
      readAt: null,
    } as unknown as QueryFilter<Message>,
    options,
  );
  let total = direct.success && typeof direct.data === "number" ? direct.data : 0;
  let cacheable = direct.success;

  if (roleIds.length > 0) {
    // Role-addressed rows leave `readAt` NULL and record per-user read state in
    // `metadata.readBy`, so count only rows unread for this caller.
    const byRole = await adapter.crud.findMany<Message>(
      MESSAGES_COLLECTION,
      {
        tenantId: (scope.tenantId ?? null) as string | null,
        recipientRoleId: { $in: roleIds },
        readAt: null,
      } as unknown as QueryFilter<Message>,
      { ...tenantOptions(scope.tenantId), limit: ROLE_UNREAD_SCAN_LIMIT },
    );
    if (byRole.success && Array.isArray(byRole.data)) {
      for (const row of byRole.data) {
        if (readAtForUser(row, userId) === null) total += 1;
      }
    } else if (!byRole.success) {
      cacheable = false;
      logger.warn(`[Messaging] unreadCount (role) read failed: ${describe(byRole)}`);
    }
  }

  if (cacheable) {
    if (!bucket) {
      bucket = new Map<string, CachedUnreadCount>();
      unreadCountCacheByAdapter.set(adapter, bucket);
    }
    if (bucket.size >= UNREAD_COUNT_CACHE_MAX_ENTRIES) {
      const oldestKey = bucket.keys().next().value;
      if (oldestKey !== undefined) bucket.delete(oldestKey);
    }
    bucket.set(cacheKey, {
      count: total,
      expiresAt: Date.now() + UNREAD_COUNT_CACHE_TTL_MS,
    });
  }

  return total;
}

export interface ResolvePendingReviewsInput {
  tenantId?: string | null;
  entryId: string;
  collectionId?: string;
  /** Optional stage that was exited; when omitted, resolves any open review notification for the entry. */
  fromStateId?: string;
  resolvedToState?: string;
  resolvedByUserId?: string;
}

/**
 * Mark any unread workflow `"Review required:"` notifications for `entryId` as resolved.
 *
 * Unlike individual user reads (`markRead` storing per-user state in `metadata.readBy`),
 * a workflow transition resolves the pending review globally by stamping `readAt` and
 * recording resolution context in `metadata`, so other holders of that role stop seeing
 * it as pending. Author outcome notices (`Changes requested:` / `Approved:`) are untouched.
 */
export async function resolvePendingReviewNotifications(
  input: ResolvePendingReviewsInput,
  db?: Adapter | null,
): Promise<number> {
  const entryId = String(input.entryId ?? "").trim();
  if (!entryId) return 0;

  const adapter = requireDb(db);
  const tenantId = input.tenantId ? String(input.tenantId) : null;
  const options = tenantOptions(tenantId);

  const candidates = await adapter.crud.findMany<Message>(
    MESSAGES_COLLECTION,
    {
      tenantId: tenantId as string | null,
      threadId: entryId,
      kind: "notification",
      readAt: null,
    } as unknown as QueryFilter<Message>,
    { ...options, limit: MAX_INBOX_LIMIT, bypassCache: true },
  );
  if (!candidates.success || !Array.isArray(candidates.data) || candidates.data.length === 0) {
    if (!candidates.success) {
      logger.warn(
        `[Messaging] resolvePendingReviewNotifications read failed: ${describe(candidates)}`,
      );
    }
    return 0;
  }

  const resolvedAtDate = new Date();
  const resolvedAtIso = nowISODateString();
  let resolvedCount = 0;

  for (const row of candidates.data) {
    if (toEpochMs(row.readAt) !== null) continue;
    const subject = typeof row.subject === "string" ? row.subject : "";
    const dedupeKey = typeof row.dedupeKey === "string" ? row.dedupeKey : "";
    const isReviewNotification =
      subject.startsWith("Review required:") || dedupeKey.startsWith("workflow-transition:");
    if (!isReviewNotification) continue;

    const meta = parseMessageMetadata(row.metadata);
    if (
      input.collectionId &&
      typeof meta.collectionId === "string" &&
      meta.collectionId !== input.collectionId
    ) {
      continue;
    }
    if (
      input.fromStateId &&
      typeof meta.stateId === "string" &&
      meta.stateId !== input.fromStateId
    ) {
      continue;
    }

    const nextMetadata: Record<string, unknown> = {
      ...meta,
      resolvedAt: resolvedAtIso,
      ...(input.resolvedToState ? { resolvedToState: input.resolvedToState } : {}),
      ...(input.resolvedByUserId ? { resolvedBy: String(input.resolvedByUserId) } : {}),
    };

    const written = await adapter.crud.update<Message>(
      MESSAGES_COLLECTION,
      row._id as DatabaseId,
      {
        readAt: resolvedAtDate,
        metadata: nextMetadata,
      } as EntityUpdate<Message>,
      options,
    );
    if (written.success) {
      resolvedCount += 1;
    }
  }

  if (resolvedCount > 0) {
    invalidateUnreadCountCache(adapter, tenantId);
  }

  return resolvedCount;
}

/**
 * Mark rows addressed to the caller as read.
 *
 * Direct user messages stamp `readAt`; role-addressed messages leave `readAt`
 * untouched and record `metadata.readBy[userId]` so reading a shared role
 * notification never marks it read for other reviewers. Ids that belong to
 * another user/tenant, are already read by the caller, or no longer exist are
 * ignored — the count is what was newly marked.
 */
export async function markRead(
  ids: string[],
  scope: InboxScope,
  db?: Adapter | null,
): Promise<number> {
  const adapter = requireDb(db);
  if (!Array.isArray(ids) || ids.length === 0) return 0;
  const userId = String(scope.userId);
  const expectedTenant = scope.tenantId ? String(scope.tenantId) : null;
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

    const rowTenant = row.tenantId ? String(row.tenantId) : null;
    if (rowTenant !== expectedTenant) continue;

    const addressedToUser = Boolean(row.recipientUserId) && String(row.recipientUserId) === userId;
    const addressedToRole =
      !row.recipientUserId &&
      Boolean(row.recipientRoleId) &&
      roleIds.has(String(row.recipientRoleId));
    if (!addressedToUser && !addressedToRole) continue;

    if (readAtForUser(row, userId) !== null) continue;

    if (addressedToUser) {
      const written = await adapter.crud.update<Message>(
        MESSAGES_COLLECTION,
        id as DatabaseId,
        { readAt: new Date() } as EntityUpdate<Message>,
        options,
      );
      if (written.success) updated += 1;
      continue;
    }

    const existingMeta = parseMessageMetadata(row.metadata);
    const rawReadBy = existingMeta.readBy;
    const existingReadBy: Record<string, unknown> =
      rawReadBy && typeof rawReadBy === "object" && !Array.isArray(rawReadBy)
        ? { ...(rawReadBy as Record<string, unknown>) }
        : {};
    const nextMetadata: Record<string, unknown> = {
      ...existingMeta,
      readBy: {
        ...existingReadBy,
        [userId]: nowISODateString(),
      },
    };
    const written = await adapter.crud.update<Message>(
      MESSAGES_COLLECTION,
      id as DatabaseId,
      { metadata: nextMetadata } as EntityUpdate<Message>,
      options,
    );
    if (written.success) updated += 1;
  }
  if (updated > 0) {
    invalidateUnreadCountCache(adapter, expectedTenant, userId);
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
    invalidateUnreadCountCache(adapter);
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

/**
 * Best-effort opt-in email copy for direct inbox notifications.
 * Checks `messages.emailNotifications` (default off) and `SMTP_HOST` before
 * looking up the recipient address and calling `sendMail()`.
 */
async function sendOptionalEmailCopy(
  input: { tenantId: string | null; userId: string; subject: string; body: string },
  adapter: Adapter,
): Promise<void> {
  try {
    const enabled = await getEmailNotificationPreference(
      { userId: input.userId, tenantId: input.tenantId },
      adapter,
    );
    if (!enabled) return;

    const smtpRes = await adapter.system.preferences.get<string>("SMTP_HOST", {
      scope: "system",
    });
    if (!smtpRes.success || typeof smtpRes.data !== "string" || !smtpRes.data.trim()) return;

    const userRes = await adapter.auth.getUserById(input.userId as DatabaseId, {
      tenantId: (input.tenantId ?? undefined) as never,
    });
    const email = userRes.success ? userRes.data?.email : undefined;
    if (!email) return;

    const escapedBody = input.body
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/\r?\n/g, "<br />");

    const { sendMail } = await import("@utils/email.server");
    await sendMail({
      recipientEmail: email,
      subject: input.subject,
      templateName: "custom-email",
      props: { body: escapedBody },
    });
  } catch (err) {
    logger.debug("[Messaging] optional email copy skipped", err);
  }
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
