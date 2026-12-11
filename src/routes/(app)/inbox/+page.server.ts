/**
 * @file src/routes/(app)/inbox/+page.server.ts
 * @description Server side of the inbox — the ONE messages UI.
 *
 * Every notification the system produces (workflow transitions today, anything
 * else tomorrow) lands in `messages` through `deliver()`. This route is the read
 * side of that same table: unread count, the inbox list, mark-as-read and the
 * per-user email preference (off by default).
 *
 * ### Features:
 * - inbox scope = current user + every role they hold, always tenant-scoped
 * - unread count from indexed counts, never a full list scan
 * - mark one / mark all as read (ownership re-checked server-side)
 * - email-notification preference stored as a user-scoped system preference
 */

import { fail } from "@sveltejs/kit";
import type { Actions, PageServerLoad } from "./$types";
import { getAuthenticatedUser } from "@utils/page-guards.server";
import { resolveCallerRoles } from "@src/databases/auth/permissions";
import { rethrow } from "@utils/error-handling";
import { logger } from "@utils/logger";
import type { Role, User } from "@src/databases/auth/types";
import {
  getEmailNotificationPreference,
  listInbox,
  markAllRead,
  markRead,
  parseMessageMetadata,
  setEmailNotificationPreference,
  unreadCount,
  type InboxScope,
  type Message,
} from "@src/services/messaging/deliver";
import { workflowService } from "@src/services/background/workflow-service";
import type { WorkflowQueueItem } from "@src/types/workflow-types";

/** One page of the inbox; older rows stay reachable through the count + prune. */
const INBOX_LIMIT = 100;

interface InboxMessageDto {
  id: string;
  subject: string;
  body: string;
  kind: string;
  threadId: string | null;
  /** Role key the row was addressed to, when it is a role broadcast. */
  recipientRoleId: string | null;
  senderUserId: string | null;
  createdAt: string;
  readAt: string | null;
  /** Set when a workflow transition resolved this review request (F-014). */
  resolvedAt: string | null;
  /** Validated internal navigation path from `metadata.url`, else `null`. */
  url: string | null;
}

function isoOrNull(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  // SQLite hands timestamp columns back as epoch milliseconds.
  if (typeof value === "number") return new Date(value).toISOString();
  const parsed = Date.parse(String(value));
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
}

/** Allow only same-origin root-relative paths (reject external, protocol-relative, and control chars). */
function safeInternalUrl(meta: Record<string, unknown>): string | null {
  if (typeof meta.url !== "string") return null;
  const trimmed = meta.url.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.startsWith("/\\")) {
    return null;
  }
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return null;
  }
  return trimmed;
}

function toDto(row: Message): InboxMessageDto {
  const metadata = parseMessageMetadata(row.metadata);
  const resolvedAt = isoOrNull(metadata.resolvedAt);

  // A resolved review request must stop reading like it is still waiting
  // (older notifications are not rewritten when the workflow moves on).
  let subject = String(row.subject ?? "");
  let body = String(row.body ?? "");
  if (resolvedAt) {
    if (!/^resolved\b/i.test(subject)) subject = `Resolved: ${subject}`;
    body = body.replace(/\bis waiting (at|for)\b/i, "was reviewed $1");
  }

  return {
    id: String(row._id),
    subject,
    body,
    kind: String(row.kind ?? "notification"),
    threadId: row.threadId ? String(row.threadId) : null,
    recipientRoleId: row.recipientRoleId ? String(row.recipientRoleId) : null,
    senderUserId: row.senderUserId ? String(row.senderUserId) : null,
    createdAt: isoOrNull(row.createdAt) ?? new Date(0).toISOString(),
    readAt: isoOrNull(row.readAt),
    resolvedAt,
    url: safeInternalUrl(metadata),
  };
}

/**
 * Role keys a message can be addressed to: role `_id`s AND role names, because
 * workflow `requiredRole` accepts either form.
 *
 * `roles` MUST already be narrowed to the roles the caller holds — passing the
 * whole tenant role table here would put every tenant role in the inbox scope
 * and let an author read (and mark read) a row addressed to `reviewer`.
 */
function roleKeysFor(user: User, roles: Role[] = []): string[] {
  const keys = new Set<string>();
  for (const role of roles) {
    if (role._id) keys.add(String(role._id));
    if (role.name) keys.add(String(role.name));
  }
  for (const id of user.roleIds ?? []) keys.add(String(id));
  if (user.role) keys.add(String(user.role));
  return [...keys];
}

function scopeFor(locals: App.Locals): InboxScope {
  const user = getAuthenticatedUser(locals);
  // locals.roles is the WHOLE tenant role table (the access matrix renders from
  // it); the inbox scope may only carry the roles this caller actually holds.
  const callerRoles = resolveCallerRoles(locals);
  return {
    tenantId: (locals.tenantId as string | null | undefined) ?? null,
    userId: String(user._id),
    roleIds: roleKeysFor(user, callerRoles),
  };
}

export const load: PageServerLoad = async ({ locals }) => {
  const scope = scopeFor(locals);
  const user = getAuthenticatedUser(locals);
  const callerRoles = resolveCallerRoles(locals);
  const tenantId = scope.tenantId ?? undefined;
  try {
    const [rows, unread, emailNotifications, pendingQueue] = await Promise.all([
      listInbox({ ...scope, limit: INBOX_LIMIT }),
      unreadCount(scope),
      getEmailNotificationPreference({ userId: scope.userId, tenantId: scope.tenantId }),
      workflowService.getPendingQueue(user, callerRoles, tenantId).catch((err) => {
        logger.warn("[Inbox] could not load pending review queue:", err);
        return [] as WorkflowQueueItem[];
      }),
    ]);
    return {
      messages: rows.map(toDto),
      unread,
      emailNotifications,
      pendingQueue,
      unavailable: false,
    };
  } catch (error) {
    rethrow(error);
    logger.warn("[Inbox] could not load messages:", error);
    return {
      messages: [],
      unread: 0,
      emailNotifications: false,
      pendingQueue: [] as WorkflowQueueItem[],
      unavailable: true,
    };
  }
};

export const actions: Actions = {
  /** Mark one message read. Ownership is re-checked in markRead(). */
  markRead: async ({ request, locals }) => {
    const scope = scopeFor(locals);
    const form = await request.formData();
    const id = String(form.get("id") ?? "").trim();
    if (!id) return fail(400, { success: false, message: "Missing message id" });
    try {
      const updated = await markRead([id], scope);
      return { success: true, updated };
    } catch (error) {
      rethrow(error);
      logger.warn("[Inbox] markRead failed:", error);
      return fail(500, { success: false, message: "Could not mark the message as read" });
    }
  },

  /** Mark every unread message in the caller's inbox read. */
  markAllRead: async ({ locals }) => {
    const scope = scopeFor(locals);
    try {
      const updated = await markAllRead(scope);
      return { success: true, updated };
    } catch (error) {
      rethrow(error);
      logger.warn("[Inbox] markAllRead failed:", error);
      return fail(500, { success: false, message: "Could not mark the inbox as read" });
    }
  },

  /** Flip the per-user "email me a copy" toggle (default: off). */
  setEmailPreference: async ({ request, locals }) => {
    const scope = scopeFor(locals);
    const form = await request.formData();
    const enabled = ["true", "on", "1"].includes(String(form.get("enabled") ?? "").toLowerCase());
    try {
      const ok = await setEmailNotificationPreference(
        { userId: scope.userId, tenantId: scope.tenantId },
        enabled,
      );
      if (!ok) return fail(500, { success: false, message: "Could not save the preference" });
      return { success: true, emailNotifications: enabled };
    } catch (error) {
      rethrow(error);
      logger.warn("[Inbox] setEmailPreference failed:", error);
      return fail(500, { success: false, message: "Could not save the preference" });
    }
  },

  /** Bulk-approve selected pending review items (first allowed forward transition). */
  bulkApprove: async ({ request, locals }) => {
    const form = await request.formData();
    return runBulkTransition(locals, form, "approve");
  },

  /** Bulk-reject selected pending review items (first allowed backward transition). */
  bulkReject: async ({ request, locals }) => {
    const form = await request.formData();
    return runBulkTransition(locals, form, "reject");
  },
};

async function runBulkTransition(
  locals: App.Locals,
  form: FormData,
  direction: "approve" | "reject",
) {
  const user = getAuthenticatedUser(locals);
  const callerRoles = resolveCallerRoles(locals);
  const tenantId = (locals.tenantId as string | null | undefined) ?? undefined;
  const selected = form
    .getAll("selected")
    .map((v) => String(v).trim())
    .filter(Boolean);
  const comment = String(form.get("comment") ?? "").trim();

  if (selected.length === 0) {
    return fail(400, { success: false, message: "Select at least one review item." });
  }
  if (direction === "reject" && !comment) {
    return fail(400, { success: false, message: "A rejection reason is required." });
  }

  let succeeded = 0;
  let failed = 0;

  for (const key of selected) {
    const sep = key.indexOf("::");
    if (sep <= 0) {
      failed += 1;
      continue;
    }
    const collectionId = key.slice(0, sep);
    const entryId = key.slice(sep + 2);
    try {
      const [workflow, instance] = await Promise.all([
        workflowService.getWorkflowForCollection(collectionId, tenantId),
        workflowService.getWorkflowInstance(entryId, tenantId, collectionId),
      ]);
      if (!workflow || !instance) {
        failed += 1;
        continue;
      }
      const currentIndex = workflow.states.findIndex((s) => s.id === instance.currentState);
      if (currentIndex === -1) {
        failed += 1;
        continue;
      }
      const entryAuthorId = await workflowService.resolveEntryAuthorId(
        collectionId,
        entryId,
        tenantId,
      );
      const options = workflowService.getTransitionOptions(
        workflow,
        instance,
        user,
        callerRoles,
        entryAuthorId,
      );
      const target = options.find((opt) => {
        if (!opt.allowed) return false;
        const toIndex = workflow.states.findIndex((s) => s.id === opt.to);
        if (toIndex === -1) return false;
        return direction === "approve" ? toIndex > currentIndex : toIndex < currentIndex;
      });
      if (!target) {
        failed += 1;
        continue;
      }
      await workflowService.transition(
        entryId,
        target.to,
        user,
        callerRoles,
        tenantId,
        comment || undefined,
        undefined,
        collectionId,
      );
      succeeded += 1;
    } catch (error) {
      rethrow(error);
      logger.warn(`[Inbox] bulk ${direction} failed for ${key}:`, error);
      failed += 1;
    }
  }

  return { success: true, bulkAction: direction, succeeded, failed };
}
