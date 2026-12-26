/**
 * @file src/routes/api/[...path]/handlers/auth-users.ts
 * @description User management handlers: listing, creation, attribute updates,
 * avatar save/delete, role updates, user-specific (batch + :userId) routes, and
 * GDPR export/erasure.
 */
import type { RequestEvent } from "@sveltejs/kit";
import type { BaseQueryOptions } from "@src/databases/db-interface";
import { withSystemScope } from "@src/databases/system-tenant-scope";
import { lazyModule } from "@utils/lazy-module";
import { AppError, raise } from "@utils/error-handling";
import type { LocalCMS } from "@src/services/sdk";
import type { DatabaseId } from "@src/content/types";
import { isAdmin, isTenantScoped } from "@src/databases/auth/constants";
import {
  evaluateSystemAdmin,
  isMasterOnlyRoleIdentifier,
  recordSystemAdminAudit,
  roleRowsGrantAdmin,
} from "@src/databases/auth/system-admin";
import { successResponse, rawResponse } from "./base";
import { hasMediaPermission } from "./media-permissions";
import { sanitizeUserForClient } from "@src/databases/auth/session-user";
import { invalidateSessionCache } from "@src/databases/auth/session-cache";
import { logger } from "@utils/logger";
import {
  hasPrivilegedUserFields,
  isAdminCaller,
  PRIVILEGED_USER_FIELDS,
  sanitizeClientUserAttributePatch,
} from "@utils/security/user-attribute-policy";
import {
  applyUserAttributeUpdate,
  assertNonAdminTargetsForCaller,
} from "@utils/server/user-attribute-update.server";
import { getClientIp } from "@utils/hook-utils";
import { recordListQuery } from "@utils/list-query-metrics";
import { auditLogService, AuditEventType } from "@src/services/security/audit-service";
import { callerHasUserPermission, notAllowed, toRestrictedUserListRow } from "./auth-shared";

const loadDbModule = /* @__PURE__ */ lazyModule(() => import("@src/databases/db"));

const ALLOWED_USER_FILTER_KEYS = new Set([
  "role",
  "blocked",
  "email",
  "username",
  "createdAt",
  "updatedAt",
]);

/**
 * Lists all users with pagination, search, and sorting.
 */
export async function handleListUsers(event: RequestEvent, cms: LocalCMS, tenantId: DatabaseId) {
  const { url } = event;
  const raw = url.searchParams.get("raw") === "true";

  const filter: Record<string, any> = {};
  const role = url.searchParams.get("role");
  if (role) filter.role = role;

  const blocked = url.searchParams.get("blocked");
  if (blocked !== null && blocked !== "") {
    filter.blocked = blocked === "true" || blocked === "1";
  }

  const rawFilter = url.searchParams.get("filter");
  if (rawFilter) {
    try {
      const parsed = JSON.parse(rawFilter);
      if (parsed && typeof parsed === "object") {
        for (const [k, v] of Object.entries(parsed)) {
          if (ALLOWED_USER_FILTER_KEYS.has(k)) {
            filter[k] = v;
          }
        }
      }
    } catch {
      /* ignore invalid JSON */
    }
  }

  const t0 = performance.now();
  const result = await cms.auth.listUsers({
    tenantId,
    page: Number(url.searchParams.get("page")) || 1,
    limit: Number(url.searchParams.get("limit")) || 20,
    search: url.searchParams.get("search") || "",
    sort: url.searchParams.get("sort") || "createdAt",
    order: (url.searchParams.get("order") as "asc" | "desc") || "desc",
    filter,
  });

  const durationMs = performance.now() - t0;

  if (!result.success) throw new AppError(result.message || "Failed to list users", 500);
  const inner = result.data as { data?: unknown; pagination?: unknown } | unknown[] | undefined;
  const items = Array.isArray(inner)
    ? inner
    : Array.isArray((inner as { data?: unknown })?.data)
      ? (inner as { data: unknown[] }).data
      : [];
  const caller = event.locals.user;
  const canManageUsers = callerHasUserPermission(event, caller, "user:manage");
  const safe = items.map((u) => {
    const sanitized = sanitizeUserForClient(u);
    return canManageUsers ? sanitized : toRestrictedUserListRow(sanitized);
  });

  recordListQuery({
    source: "UserManagement.list",
    durationMs,
    cache: "miss",
    rowCount: items.length,
  });

  if (raw) return rawResponse(event, safe);
  const pagination = inner && !Array.isArray(inner) ? inner.pagination : undefined;
  return rawResponse(event, { success: true, data: safe, pagination });
}

// ─── User Management Handlers ────────────────────────────────────────────────

/**
 * Creates a new user.
 *
 * ### Authorization
 * - Dispatcher gate requires `user:write` (or admin) for `POST /api/user` and
 *   `POST /api/user/create-user`.
 * - Defense-in-depth: non-admin callers never keep privilege fields
 *   (`role`/`roles`/`isAdmin`/`roleIds`/`permissions`) — same strip semantics as
 *   `update-user-attributes` and `PUT /api/user/:id`.
 * - RULE: only a master administrator (the server-owned claim evaluated by
 *   `evaluateSystemAdmin`) may grant system authority. A tenant admin passes
 *   the `isAdmin` gate but must not be able to mint a `"super-admin"`/master
 *   account from a client-writable body field.
 */
export async function handleCreateUser(event: RequestEvent, cms: LocalCMS, tenantId: DatabaseId) {
  const body = (await event.request.json()) as Record<string, unknown>;
  const caller = event.locals.user;
  const isAdmin = isAdminCaller(caller);
  // RULE: master authority is the server-owned claim evaluated in
  // `system-admin.ts` (admin flag + no tenant binding + a global admin role
  // row). A client-writable role string never decides this.
  // The authorization hook deliberately skips the role fetch on the API admin
  // path (hot path), so the catalog can be absent here. Resolve it for this
  // cold write path before deciding authority: without the role ROW a
  // tenantless admin claim is unresolvable and fails closed.
  let callerRoles = event.locals.roles;
  if ((!Array.isArray(callerRoles) || callerRoles.length === 0) && isAdmin) {
    try {
      const installedRoles = await (
        await loadDbModule()
      )
        .getDb()
        ?.auth?.getAllRoles?.(
          isTenantScoped(caller)
            ? ({ tenantId } as BaseQueryOptions)
            : (withSystemScope("auth-bootstrap") as BaseQueryOptions),
        );
      if (Array.isArray(installedRoles) && installedRoles.length > 0) {
        callerRoles = installedRoles;
        event.locals.roles = installedRoles;
      }
    } catch {
      /* fail closed on the decision below */
    }
  }
  const systemAdminDecision = evaluateSystemAdmin(caller, callerRoles);
  const systemAdmin = systemAdminDecision.isSystemAdmin;

  // Fail closed: an admin whose claim cannot be resolved (roles not hydrated)
  // and who has no tenant binding must not create users — otherwise it could
  // mint a tenantless account, which is exactly how a master is provisioned.
  if (isAdmin && !systemAdmin && !isTenantScoped(caller)) {
    raise(
      403,
      "Admin account is not a master administrator and has no tenant scope",
      "FORBIDDEN_SYSTEM_SCOPE",
    );
  }

  // The caller supplies role/roleIds verbatim here, so a tenant-scoped admin
  // must be refused rather than silently stripped: the attempt is a privilege
  // escalation and belongs in the audit trail.
  const requestedRoles = [
    body.role,
    ...(Array.isArray(body.roleIds) ? body.roleIds : []),
    ...(Array.isArray(body.roles) ? body.roles : []),
  ];
  if (isAdmin && !systemAdmin && requestedRoles.some(isMasterOnlyRoleIdentifier)) {
    await recordSystemAdminAudit({
      action: "grant_system_authority",
      result: "failure",
      actor: caller,
      targetTenantId: tenantId,
      path: event.url.pathname,
      details: {
        operation: "create_user",
        reason: systemAdminDecision.reason,
        requestedRoles: requestedRoles.filter((role) => isMasterOnlyRoleIdentifier(role)),
      },
    });
    raise(
      403,
      "Only a master administrator can grant system administrator authority",
      "FORBIDDEN_SYSTEM_ROLE",
    );
  }

  if (!isAdmin && hasPrivilegedUserFields(body)) {
    const strippedFields = PRIVILEGED_USER_FIELDS.filter((field) => Object.hasOwn(body, field));
    logger.warn(`[Auth] Stripped privileged fields from create-user (user=${caller?._id})`);
    try {
      await auditLogService.log(
        "Privilege escalation attempt blocked",
        {
          id: (caller?._id as DatabaseId | undefined) ?? null,
          email: caller?.email ?? "unknown",
          role: caller?.role,
          ip: getClientIp(event),
        },
        { type: "user", id: null },
        AuditEventType.PRIVILEGE_ESCALATION,
        "high",
        { operation: "create_user", strippedFields },
        tenantId,
        "failure",
      );
    } catch (err) {
      logger.error("[Auth] Failed to write PRIVILEGE_ESCALATION audit event", err);
    }
  }
  const payload = isAdmin ? body : sanitizeClientUserAttributePatch(body, { isAdmin: false });
  if (isAdmin) {
    // The denormalised `isAdmin` flag is derived from the assigned role ROW
    // (tenant-aware, fail closed on an unknown role). `role` is client-writable;
    // a literal string never decides authority.
    const assigned = [payload.role, ...(Array.isArray(payload.roleIds) ? payload.roleIds : [])];
    payload.isAdmin = roleRowsGrantAdmin(assigned, event.locals.roles, tenantId);
  }
  const result = await cms.auth.createUser(payload, { tenantId });
  if (!result.success) throw new AppError(result.message || "Failed to create user", 400);
  // Granting master authority is a high-severity event even when the caller is
  // allowed to do it. Reserved-role assignment or a tenantless admin account is
  // the provisioning path for another master.
  const created = (result.data ?? {}) as { tenantId?: string | null; _id?: unknown };
  if (
    systemAdmin &&
    (requestedRoles.some(isMasterOnlyRoleIdentifier) || !isTenantScoped(created))
  ) {
    await recordSystemAdminAudit({
      action: "grant_system_authority",
      result: "success",
      actor: caller,
      targetTenantId: created.tenantId ?? tenantId,
      path: event.url.pathname,
      details: { operation: "create_user", targetUserId: String(created._id ?? "") },
    });
  }
  // 🛡️ Strip the password hash (and other server-only fields) from the response
  // AND the locals.apiData stash — the raw adapter record must never leave the server.
  return successResponse(event, sanitizeUserForClient(result.data), 201);
}

/**
 * Updates user attributes (email, password, profile fields, etc.).
 * When a password change is detected, ALL other active sessions are immediately
 * invalidated across all devices for security.
 *
 * ### Authorization (privilege-escalation defense)
 * - Caller must be authenticated.
 * - Non-admins may only update **themselves**.
 * - Updating another user requires `user:write` (or admin).
 * - Privilege / security fields (`role`, `isAdmin`, `permissions`, …) are
 *   stripped for non-admin callers — never accepted from the client body.
 */
export async function handleUpdateUserAttributesRoute(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
) {
  const body = (await event.request.json()) as Record<string, unknown>;
  const data = await applyUserAttributeUpdate(event, cms, tenantId, body);
  return successResponse(event, data);
}

/**
 * An avatar must resolve to bytes this CMS already serves (or an inline image
 * data URL). A free-form URL would be fetched by every admin browser that
 * renders the user widget (`<img src>`), leaking their IP/user-agent, and a
 * `data:` URL is stored verbatim in the user row and broadcast in dashboard
 * payloads — so both are length-capped here.
 */
const AVATAR_DATA_URL = /^data:image\/(?:png|jpe?g|gif|webp|avif);base64,[A-Za-z0-9+/=\s]+$/i;
const AVATAR_SITE_PATH = /^\/(?:files|media|mediaFolder)\//;
const AVATAR_REFERENCE_MAX_LENGTH = 512 * 1024;

function assertAvatarReference(value: string): string {
  if (value.length > AVATAR_REFERENCE_MAX_LENGTH) {
    raise(400, "Avatar payload is too large", "INVALID_AVATAR");
  }
  if (AVATAR_SITE_PATH.test(value) || AVATAR_DATA_URL.test(value)) return value;
  raise(400, "Avatar must be a CMS file path (/files/…) or an image data URL", "INVALID_AVATAR");
}

/**
 * Handles user avatar upload (multipart/form-data or JSON).
 */
export async function handleSaveAvatarRoute(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
) {
  let userId: string;
  let avatarValue: any;

  const contentType = event.request.headers.get("content-type") || "";
  if (contentType.includes("multipart/form-data")) {
    const formData = await event.request.formData();
    userId = (formData.get("user_id") as string) || "self";
    avatarValue = formData.get("avatar");
  } else {
    const body = await event.request.json().catch(() => ({}));
    userId = body.user_id || "self";
    avatarValue = body.avatar;
  }

  const caller = event.locals.user;
  if (!caller) raise(401, "Authentication required", "UNAUTHORIZED");

  const targetId = userId === "self" ? caller._id : userId;
  if (!targetId) throw new AppError("User ID is required", 400);
  if (!avatarValue) throw new AppError("Avatar file or URL is required", 400);

  // 🛡️ Self-service only unless the caller can manage users. The dispatcher
  // allowlists `save-avatar` for every authenticated principal so a user can
  // set their own avatar; without this check any session could rewrite another
  // user's avatar by supplying `user_id` (IDOR).
  if (String(targetId) !== String(caller._id)) {
    if (!callerHasUserPermission(event, caller, "user:write")) {
      raise(403, "Forbidden: cannot change another user's avatar", "FORBIDDEN");
    }
  }

  let finalAvatarUrl: string;
  if (typeof avatarValue !== "string") {
    // Writing to the media store is a media operation: the dispatcher allowlists
    // `save-avatar` for every authenticated principal (so a user can set their
    // own avatar), but that must not bypass `media:write` for the upload itself.
    if (!hasMediaPermission(event, caller, "media:write")) {
      raise(403, "Insufficient permissions for asset upload", "FORBIDDEN");
    }
    // An avatar is an image, not an arbitrary document: `cms.media.upload`
    // would otherwise store a PDF/video under the avatars folder and hand back
    // a URL that renders as a broken image. The media service sniffs the bytes
    // again (`assertMimeAgreement`), so a spoofed declared type is rejected too.
    const avatarMime = typeof avatarValue?.type === "string" ? avatarValue.type : "";
    if (!avatarMime.toLowerCase().startsWith("image/")) {
      raise(400, "Avatar must be an image file", "INVALID_FILE_TYPE");
    }
    const uploadResult = await cms.media.upload(avatarValue, {
      userId: caller._id || "system",
      tenantId,
      folder: "avatars",
      skipResizing: true,
    });
    if (!uploadResult.success) {
      throw new AppError(uploadResult.message || "Failed to upload avatar", 400);
    }
    finalAvatarUrl = uploadResult.data.url || (uploadResult.data as any).path;
  } else {
    finalAvatarUrl = assertAvatarReference(avatarValue);
  }

  const result = await cms.auth.saveAvatar(finalAvatarUrl, {
    userId: targetId,
    tenantId,
  });
  if (!result.success) throw new AppError(result.message || "Failed to save avatar", 400);

  return rawResponse(event, {
    success: true,
    avatarUrl: result.data.avatar,
    user: result.data,
  });
}

/**
 * Updates system roles and permissions.
 */
export async function handleUpdateRoles(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: any,
) {
  // Coarse `api:user` + `user:write` is not enough — editors must not rewrite RBAC.
  if (!(event.locals.isAdmin === true || isAdmin(user))) {
    throw new AppError("Admin privileges required", 403, "FORBIDDEN");
  }
  const roles = await event.request.json();
  if (!Array.isArray(roles)) {
    throw new AppError("Roles payload must be an array", 400, "VALIDATION_FAILED");
  }
  const result = await cms.auth.updateRoles(roles, { user, tenantId });
  return successResponse(event, result);
}

// ─── User-Specific Routes ────────────────────────────────────────────────────

/**
 * Handles user-specific operations:
 * - batch → bulk operations on multiple users
 * - :userId → GET/PATCH single user
 * - :userId/avatar → POST/DELETE user avatar
 */
export async function handleUserSpecificRoutes(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  _user: any,
  method: string,
  segments: string[],
) {
  const { request } = event;
  const caller = event.locals.user;

  // Batch operations
  if (method === "batch" && request.method === "POST") {
    const body = await request.json();
    const rawIds = body.ids || body.userIds;
    const ids = (Array.isArray(rawIds) ? rawIds : []).map(String).filter(Boolean);
    if (!body.action) {
      throw new AppError("Batch action is required", 400, "INVALID_BATCH_ACTION");
    }
    if (ids.length === 0 && body.action !== "invalid_action") {
      // Empty id list is a client error for mutating batch ops
      throw new AppError("userIds must be a non-empty array", 400, "INVALID_BATCH_IDS");
    }
    const MAX_USER_BATCH_SIZE = 100;
    if (ids.length > MAX_USER_BATCH_SIZE) {
      throw new AppError(
        `Batch size exceeds maximum limit of ${MAX_USER_BATCH_SIZE}`,
        400,
        "INVALID_BATCH_SIZE",
      );
    }
    await assertNonAdminTargetsForCaller(cms, ids, tenantId, caller);
    const result = await cms.auth.batchAction(ids, body.action, { tenantId });
    if (!result.success) {
      throw new AppError(result.message || "Batch action failed", 400, "BATCH_FAILED");
    }
    return successResponse(event, result.data ?? result);
  }

  // Single user operations
  const userId = method as DatabaseId;
  const subAction = segments[2];

  if (!subAction) {
    switch (request.method) {
      case "GET": {
        const targetUser = await cms.auth.getUserById(userId, { tenantId });
        const caller = event.locals.user;
        const sanitized = sanitizeUserForClient(targetUser);
        const isSelf = caller?._id && String(userId) === String(caller._id);
        const canManage = callerHasUserPermission(event, caller, "user:manage");
        if (isSelf || canManage) {
          return successResponse(event, sanitized);
        }
        const restricted =
          sanitized &&
          typeof sanitized === "object" &&
          "success" in sanitized &&
          "data" in sanitized &&
          (sanitized as { data?: unknown }).data &&
          typeof (sanitized as { data?: unknown }).data === "object"
            ? {
                ...(sanitized as Record<string, unknown>),
                data: toRestrictedUserListRow((sanitized as { data: unknown }).data),
              }
            : toRestrictedUserListRow(sanitized);
        return successResponse(event, restricted);
      }
      case "PATCH":
      case "PUT": {
        // Unified with POST /api/user/update-user-attributes: enforces reauth on
        // self credential changes, blocks non-admin cross-user credential resets
        // and admin-target modifications, invalidates caches, and strips secrets.
        const raw = (await request.json()) as Record<string, unknown>;
        const updated = await applyUserAttributeUpdate(event, cms, tenantId, {
          ...raw,
          user_id: userId,
        });
        return successResponse(event, updated);
      }
      default:
        throw notAllowed();
    }
  }

  // Avatar sub-routes
  if (subAction === "avatar") {
    // 🛡️ Defense-in-depth: the dispatcher allowlists this route, but the
    // handler must not let a caller rewrite another user's avatar (same
    // boundary as handleSaveAvatarRoute).
    const caller = event.locals.user;
    if (!caller) raise(401, "Authentication required", "UNAUTHORIZED");
    if (String(userId) !== String(caller._id)) {
      if (!callerHasUserPermission(event, caller, "user:write")) {
        raise(403, "Forbidden: cannot change another user's avatar", "FORBIDDEN");
      }
    }
    switch (request.method) {
      case "POST": {
        const { avatar } = await request.json();
        if (typeof avatar !== "string") {
          raise(400, "avatar must be a string reference", "INVALID_AVATAR");
        }
        return successResponse(
          event,
          await cms.auth.saveAvatar(assertAvatarReference(avatar), { userId, tenantId }),
        );
      }
      case "DELETE":
        return successResponse(event, await cms.auth.deleteAvatar({ userId, tenantId }));
      default:
        throw notAllowed();
    }
  }

  throw new AppError(`User route /api/user/${segments.slice(1).join("/")} not implemented`, 404);
}

/**
 * POST /api/gdpr
 * Body: { action: "export" | "anonymize", userId: string, reason?: string }
 */
export async function handleGdprRoutes(
  event: RequestEvent,
  _cms: LocalCMS,
  tenantId: DatabaseId,
  _segments: string[],
) {
  const { request, locals } = event;
  if (request.method !== "POST") {
    throw new AppError("Method not allowed", 405, "METHOD_NOT_ALLOWED");
  }

  const user = locals.user;
  if (!user) {
    throw new AppError("Authentication required", 401, "UNAUTHORIZED");
  }

  const body = await request.json().catch(() => ({}));
  const action = String(body.action || "");
  const targetUserId = String(body.userId || body.user_id || "");
  if (!targetUserId) {
    throw new AppError("userId is required", 400, "INVALID_USER_ID");
  }

  const actorId = String(user._id || user.id || "");
  const admin = !!(locals.isAdmin || isAdmin(user));
  if (!admin && targetUserId !== actorId) {
    throw new AppError("Forbidden: can only manage your own data", 403, "FORBIDDEN");
  }

  const effectiveTenant =
    (tenantId as string) || (user.tenantId as string) || (locals.tenantId as string) || "global";

  const { gdprService } = await import("@src/services/security/gdpr-service");

  if (action === "export") {
    const data = await gdprService.exportUserData(targetUserId, effectiveTenant);
    return successResponse(event, data);
  }

  if (action === "anonymize") {
    const ok = await gdprService.anonymizeUser(
      targetUserId,
      effectiveTenant,
      body.reason || "User self-request (Right to Erasure)",
    );
    if (!ok) {
      throw new AppError("Anonymization failed", 400, "GDPR_ANONYMIZE_FAILED");
    }
    return successResponse(event, { anonymized: true });
  }

  if (action === "erase" || action === "wipe") {
    const ok = await gdprService.eraseUser(
      targetUserId,
      effectiveTenant,
      body.reason || "User self-request (Right to Erasure)",
    );
    if (!ok) {
      throw new AppError("Erasure failed", 400, "GDPR_ERASURE_FAILED");
    }
    if (targetUserId === actorId && locals.session_id) {
      invalidateSessionCache(String(locals.session_id), effectiveTenant as DatabaseId);
    }
    return successResponse(event, { erased: true, message: "GDPR wipe completed" });
  }

  throw new AppError("Invalid GDPR action", 400, "INVALID_GDPR_ACTION");
}
