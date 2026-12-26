/**
 * @file src/routes/api/[...path]/handlers/tokens.ts
 * @description
 * Authentication token handlers for managing invites, password resets, and API keys.
 * Handles validation, creation, listing, updating, deletion, and batch actions.
 *
 * ### Features:
 * - Dynamic token validation and CRUD
 * - Batch operations (block, unblock, delete)
 * - Multi-tenant token isolation
 */

import { type RequestEvent } from "@sveltejs/kit";
import { type LocalCMS } from "@src/services/sdk";
import { type DatabaseId } from "@src/databases/db-interface";
import { rawResponse, successResponse, validateRequestBody } from "./base";
import { raise } from "@utils/error-handling";
import { nowISODateString, toISOString } from "@utils/date";
import { getClientIp, isAdmin } from "@utils/hook-utils";
import { hasPermissionWithRoles } from "@src/databases/auth/permissions";
import { evaluateSystemAdmin, isMasterOnlyRoleIdentifier } from "@src/databases/auth/system-admin";
import { parsePaginationQueryParams } from "@src/utils/api-params";
import { recordListQuery } from "@utils/list-query-metrics";
import { lazyModule } from "@utils/lazy-module";
import * as v from "valibot";

const loadCacheServiceModule = /* @__PURE__ */ lazyModule(
  () => import("@src/databases/cache/cache-service"),
);
const loadDbModule = /* @__PURE__ */ lazyModule(() => import("@src/databases/db"));
const loadApiKeysModule = /* @__PURE__ */ lazyModule(() => import("@src/databases/auth/api-keys"));

const createApiKeySchema = v.object({
  name: v.pipe(v.string(), v.minLength(1, "Name is required")),
  userId: v.optional(v.string()),
  permissions: v.optional(v.array(v.string()), []),
  scopes: v.optional(v.array(v.string()), []),
  expiresAt: v.optional(v.string()),
});

const KNOWN_TOKEN_ACTIONS = new Set(["list", "create-token", "validate-token", "batch", "resolve"]);

/**
 * Emit every stored token timestamp as canonical UTC ISO-8601 (`...Z`).
 *
 * A `Date` is read back through `.toISOString()` and an epoch number or SQL
 * wall-clock string is parsed and re-serialized, so a local time can no longer
 * leave the API labelled as UTC. Values the adapter already canonicalized pass
 * through unchanged.
 */
function normalizeWebsiteTokenTimestamps(data: unknown): unknown {
  if (!Array.isArray(data)) return data;
  return data.map((row) => {
    if (!row || typeof row !== "object") return row;
    const record = row as Record<string, unknown>;
    for (const key of ["createdAt", "updatedAt", "expiresAt"] as const) {
      const value = record[key];
      if (value === null || value === undefined) continue;
      if (typeof value === "string" && value.trim() === "") continue;
      if (typeof value === "string" || typeof value === "number" || value instanceof Date) {
        record[key] = toISOString(value);
      }
    }
    return record;
  });
}

export async function handleTokenRoutes(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  segments: string[],
) {
  const { request, url, locals } = event;

  // segments[0] is always "token" or "website-tokens"
  // segments[1] can be an action (list, create-token, validate-token) or a tokenId
  let action = segments[1];
  let tokenId = segments[2];

  // If segments[1] is NOT a known action, and it exists, it might be the tokenId
  if (action && !KNOWN_TOKEN_ACTIONS.has(action)) {
    tokenId = action;
    if (request.method === "DELETE") {
      action = "delete";
    } else if (request.method === "PUT" || request.method === "PATCH") {
      action = "update";
    } else {
      action = "validate-token"; // Default action for /api/token/[tokenId] (GET)
    }
  }

  // Default action for /api/token
  if (!action) {
    action = request.method === "POST" ? "create-token" : "list";
  }

  // GET /api/token or /api/token/list -> List all tokens (requires admin)
  if (request.method === "GET" && action === "list") {
    // Accept either the hook-computed admin flag or the canonical isAdmin(user)
    // check. Admins authenticated via the authorization fast-path carry a
    // UUID/role-name role rather than the literal "admin", so the old
    // `role !== "admin"` string compare wrongly 403'd them.
    if (!locals.user || !(locals.isAdmin || isAdmin(locals.user))) {
      raise(403, "Forbidden", "FORBIDDEN");
    }
    const isWebsite = segments[0] === "website-tokens";
    const { page, limit, search, sort, order, raw } = parsePaginationQueryParams(
      url.searchParams,
      10,
    );

    const t0 = performance.now();
    if (isWebsite) {
      const result = await cms.websiteTokens.list({
        tenantId,
        page,
        limit,
        sort,
        order,
      });
      const rows = normalizeWebsiteTokenTimestamps(result.data);

      const durationMs = performance.now() - t0;
      recordListQuery({
        source: "Tokens.list",
        durationMs,
        cache: "miss",
        rowCount: Array.isArray(rows) ? rows.length : 0,
      });

      if (raw) {
        return rawResponse(event, { success: true, data: rows });
      }

      return rawResponse(event, {
        success: true,
        data: rows,
        pagination: result.pagination,
      });
    }

    const result = await cms.auth.tokens.list({
      tenantId,
      search,
      page,
      limit,
      sort,
      order,
    });

    const durationMs = performance.now() - t0;
    recordListQuery({
      source: "Tokens.list",
      durationMs,
      cache: "miss",
      rowCount: result.success && Array.isArray(result.data) ? result.data.length : 0,
    });

    if (!result.success) return successResponse(event, result);

    if (raw) {
      return rawResponse(event, result.data);
    }

    return rawResponse(event, {
      success: true,
      data: result.data,
      pagination: (result as any).meta?.pagination,
    });
  }

  // GET /api/token/validate-token/:tokenId or /api/token/:tokenId -> Public validation
  if (request.method === "GET" && action === "validate-token") {
    if (!tokenId) raise(400, "Token ID is required", "BAD_REQUEST");

    // Try validating using the auth system
    const validateRes = await cms.auth.validateToken(tokenId, {
      tenantId,
      type: (url.searchParams.get("type") as any) || "invite-token",
    });

    if (validateRes.success && validateRes.data?.success) {
      return successResponse(event, {
        valid: true,
        email: validateRes.data.email,
        details: validateRes.data.details,
      });
    }

    raise(404, "Token not found or invalid", "NOT_FOUND");
  }

  // All other methods require authentication
  if (!locals.user) raise(401, "Authentication required", "UNAUTHORIZED");

  // Token management is a privileged surface — API_PERMISSIONS maps `api:token`
  // to admin only. Previously any authenticated session passed this point, and
  // the public-route catch-all kept the dispatcher's endpoint-permission gate
  // out of the picture (including for PUT/DELETE on /api/token/:id).
  const isAdminUser = !!(locals.isAdmin || isAdmin(locals.user));
  const isWebsite = segments[0] === "website-tokens";
  if (isWebsite) {
    // Website tokens are bearer credentials — strictly admin-only, never delegated.
    if (!isAdminUser) raise(403, "Forbidden", "FORBIDDEN");
  } else if (
    !isAdminUser &&
    !hasPermissionWithRoles(locals.user, "api:token", locals.roles ?? [])
  ) {
    raise(403, "Forbidden", "FORBIDDEN");
  }

  if (request.method === "POST") {
    const body = await request.json().catch(() => ({}));

    if (action === "create-token") {
      // Rate limit password reset token creation (1 per 60s per IP)
      if (body.type === "reset") {
        const clientIp = getClientIp(event);
        const resetKey = `rate:reset:${clientIp}`;
        const { cacheService } = await loadCacheServiceModule();
        const recent = await cacheService.get(resetKey);
        if (recent) {
          raise(429, "Password reset already requested. Please wait 60 seconds.", "RATE_LIMITED");
        }
        await cacheService.set(resetKey, "1", 60);
      }

      if (isWebsite) {
        if (!body.name) raise(400, "Name is required", "VALIDATION_FAILED");
        // A tenant admin may mint tokens for its own tenant only. Cross-tenant or
        // global (`null`) tokens are a system-operator action.
        let tokenTenantId: DatabaseId | null = tenantId ?? null;
        if (body.tenantId !== undefined) {
          const requested = body.tenantId === null ? null : (String(body.tenantId) as DatabaseId);
          const isGlobalAdmin = isAdminUser && !locals.user?.tenantId;
          if (String(requested ?? "") !== String(tokenTenantId ?? "") && !isGlobalAdmin) {
            raise(403, "Cross-tenant website tokens require system admin", "FORBIDDEN");
          }
          tokenTenantId = requested;
        }
        const result = await cms.websiteTokens.create({
          name: body.name,
          permissions: body.permissions,
          expiresAt: body.expiresAt,
          user: locals.user,
          tenantId: tokenTenantId,
        });
        return rawResponse(event, result, 201);
      }

      // Privilege escalation guard on invite/auth token creation:
      // - Non-admins may never invite admin roles.
      // - Non-system-admins may never invite master-only system roles.
      const requestedRoles: string[] = [];
      if (typeof body.role === "string" && body.role.trim().length > 0) {
        requestedRoles.push(body.role.trim());
      }
      if (Array.isArray(body.roleIds)) {
        for (const r of body.roleIds) {
          if (typeof r === "string" && r.trim().length > 0) requestedRoles.push(r.trim());
        }
      }
      if (requestedRoles.length > 0) {
        const tenantRoles = (locals.roles ?? []) as Array<{
          _id?: string;
          name?: string;
          isAdmin?: boolean;
        }>;
        const { isSystemAdmin } = evaluateSystemAdmin(
          locals.user,
          tenantRoles as unknown as Parameters<typeof evaluateSystemAdmin>[1],
        );
        for (const roleId of requestedRoles) {
          if (isMasterOnlyRoleIdentifier(roleId)) {
            if (!isSystemAdmin) {
              raise(
                403,
                "Forbidden: system administrator privileges required to invite system roles",
                "FORBIDDEN_SYSTEM_ROLE",
              );
            }
          }
          const matchedRole = tenantRoles.find(
            (r) =>
              String(r._id ?? "").toLowerCase() === roleId.toLowerCase() ||
              String(r.name ?? "").toLowerCase() === roleId.toLowerCase(),
          );
          const grantsAdmin = roleId.toLowerCase() === "admin" || matchedRole?.isAdmin === true;
          if (grantsAdmin && !isAdminUser) {
            raise(
              403,
              "Forbidden: non-administrators cannot invite administrator roles",
              "FORBIDDEN_ADMIN_ROLE",
            );
          }
        }
      }

      if (body.expiresIn && !body.expires) body.expires = body.expiresIn;
      const result = await cms.auth.tokens.create({
        ...body,
        userId: locals.user?._id,
        tenantId,
      });
      if (!(result as any).success)
        raise(400, (result as any).message || "Failed to create token", "BAD_REQUEST");

      // Test expects { success: true, token: { value: ... } }
      return rawResponse(event, {
        success: true,
        token: { value: (result as any).data },
      });
    }

    if (action === "batch") {
      const ids = body.ids || body.tokenIds;
      const op = body.op || body.action;
      if (!ids || !Array.isArray(ids) || ids.length === 0) {
        raise(400, "Array of IDs required", "INVALID_BATCH_IDS");
      }

      const MAX_BATCH_SIZE = 100;
      if (ids.length > MAX_BATCH_SIZE) {
        raise(400, `Batch size exceeds maximum limit of ${MAX_BATCH_SIZE}`, "INVALID_BATCH_SIZE");
      }

      switch (op) {
        case "delete": {
          if (isWebsite) {
            const res = await cms.websiteTokens.deleteMany(ids.map(String), { tenantId });
            return successResponse(event, { deletedCount: res.deletedCount ?? ids.length });
          }
          const res = await cms.auth.tokens.deleteMany(ids.map(String), { tenantId });
          const deletedCount =
            (res as any)?.data?.deletedCount ?? (res as any)?.deletedCount ?? ids.length;
          return successResponse(event, { deletedCount });
        }
        case "block":
          if (isWebsite) raise(400, "Block not supported for website tokens", "BAD_REQUEST");
          return successResponse(event, await cms.auth.tokens.block(ids, { tenantId }));
        case "unblock":
          if (isWebsite) raise(400, "Unblock not supported for website tokens", "BAD_REQUEST");
          return successResponse(event, await cms.auth.tokens.unblock(ids, { tenantId }));
        default:
          raise(400, `Unsupported batch operation: ${op}`, "INVALID_BATCH_ACTION");
      }
    }
  }

  if (request.method === "DELETE" && action === "delete") {
    if (!tokenId) raise(400, "Token ID is required", "BAD_REQUEST");
    if (isWebsite) {
      return successResponse(event, await cms.websiteTokens.delete(tokenId, { tenantId }));
    }
    const result = await cms.auth.tokens.delete(tokenId, { tenantId });
    // Honest delete: an unresolvable id must not answer 200 "deleted" — the UI
    // used to toast success while nothing was removed (e.g. the list's hashed
    // token value instead of the row _id).
    const deletedCount = (result as { data?: { deletedCount?: number } })?.data?.deletedCount;
    if (result?.success && deletedCount === 0) raise(404, "Token not found", "NOT_FOUND");
    return successResponse(event, result);
  }

  if (request.method === "PUT" && action === "update") {
    if (!tokenId) raise(400, "Token ID is required");
    const body = await request.json().catch(() => ({}));
    const rawUpdateData: unknown = body.newTokenData || body.data || body;

    if (isWebsite) {
      // Website token update: strict allowlist (admin-only above) — never allow
      // mass-assigning `type`, `tenantId`, `token`, `_id`, `createdBy`, or `revoked`.
      const websiteUpdateData = pickWebsiteTokenUpdateFields(rawUpdateData);
      if (Object.keys(websiteUpdateData).length === 0) {
        raise(400, "No updatable website token fields provided", "VALIDATION_FAILED");
      }
      const result = await cms.websiteTokens.update(tokenId, websiteUpdateData, {
        tenantId,
      });
      if (!result) raise(404, "Website token not found", "NOT_FOUND");
      return successResponse(event, result);
    }

    // Auth-token updates go through a strict allowlist — never forward the raw
    // client body (see pickTokenUpdateFields).
    const updateData = pickTokenUpdateFields(rawUpdateData, isAdminUser);
    if (Object.keys(updateData).length === 0) {
      raise(400, "No updatable token fields provided", "VALIDATION_FAILED");
    }

    const result = await cms.auth.tokens.update(tokenId, updateData, {
      tenantId,
    });
    if (!result) raise(404, "Token not found");
    return successResponse(event, result);
  }

  raise(404, `Method ${request.method} or action ${action} not implemented`);
}

/**
 * Client-writable fields for `PUT /api/token/:id` (auth tokens).
 *
 * - Lifecycle — `expires`, `blocked`, `consumed`: activate/deactivate an invite;
 *   safe for a caller holding the mapped `api:token` permission.
 * - Identity (admin only) — `email`, `role`: decide who the invite binds and which
 *   role acceptance grants, so they are gated on isAdmin.
 *
 * NEVER client-writable: `user_id`, `type`, `token`, `_id`, `tenantId` (and the
 * `createdAt`/`updatedAt` timestamps). Re-pointing a reset token at another user
 * (`user_id`) or changing its flow (`type`) was the account-takeover vector of
 * the raw-body forward. `expiresInHours` is intentionally dropped — it is not a
 * token column (adapters store `expires` only; the legacy modal payload already
 * no-op'd).
 */
const WEBSITE_TOKEN_UPDATE_FIELDS = ["name", "permissions", "expiresAt"] as const;

/** Strict allowlist for `PUT /api/website-tokens/:id` (prevents mass assignment). */
export function pickWebsiteTokenUpdateFields(data: unknown): Record<string, unknown> {
  const update: Record<string, unknown> = {};
  if (!data || typeof data !== "object" || Array.isArray(data)) return update;
  const source = data as Record<string, unknown>;
  for (let i = 0; i < WEBSITE_TOKEN_UPDATE_FIELDS.length; i++) {
    const key = WEBSITE_TOKEN_UPDATE_FIELDS[i];
    if (Object.prototype.hasOwnProperty.call(source, key)) {
      update[key] = source[key];
    }
  }
  return update;
}

const TOKEN_UPDATE_LIFECYCLE_FIELDS = ["expires", "blocked", "consumed"] as const;
const TOKEN_UPDATE_ADMIN_FIELDS = ["email", "role"] as const;
const TOKEN_UPDATE_ALL_ADMIN_FIELDS = [
  ...TOKEN_UPDATE_LIFECYCLE_FIELDS,
  ...TOKEN_UPDATE_ADMIN_FIELDS,
] as const;

/** Exported for the allowlist unit test (tests/unit/api/token-update-allowlist.test.ts). */
export function pickTokenUpdateFields(data: unknown, admin: boolean): Record<string, unknown> {
  const allowed = admin ? TOKEN_UPDATE_ALL_ADMIN_FIELDS : TOKEN_UPDATE_LIFECYCLE_FIELDS;
  const update: Record<string, unknown> = {};
  if (!data || typeof data !== "object" || Array.isArray(data)) return update;

  const source = data as Record<string, unknown>;
  for (let i = 0; i < allowed.length; i++) {
    const key = allowed[i];
    if (Object.prototype.hasOwnProperty.call(source, key)) {
      update[key] = source[key];
    }
  }
  return update;
}

function scrubApiKey(key: Record<string, unknown>) {
  const { hash: _hash, ...safe } = key;
  return safe;
}

/**
 * Admin API key lifecycle — create, list, revoke machine-to-machine credentials.
 */
export async function handleApiKeyRoutes(
  event: RequestEvent,
  cmsOrTenantId: LocalCMS | DatabaseId,
  tenantIdOrSegments: DatabaseId | string[],
  maybeSegments?: string[],
) {
  const { request, locals, url } = event;
  const tenantId = (maybeSegments !== undefined ? tenantIdOrSegments : cmsOrTenantId) as DatabaseId;
  const segments = (maybeSegments !== undefined ? maybeSegments : tenantIdOrSegments) as string[];
  const keyId = segments[1];

  const [{ auth, getDbInitPromise }, { generateApiKey }] = await Promise.all([
    loadDbModule(),
    loadApiKeysModule(),
  ]);
  const schema = createApiKeySchema;

  await getDbInitPromise();
  if (!auth) {
    raise(503, "Authentication system unavailable", "SERVICE_UNAVAILABLE");
  }

  if (!locals.user) {
    raise(401, "Unauthorized", "UNAUTHORIZED");
  }

  const userIsAdmin = !!(locals.isAdmin || isAdmin(locals.user));
  const dbOptions = { tenantId: tenantId ?? undefined };

  if (request.method === "GET" && !keyId) {
    const page = parseInt(url.searchParams.get("page") || "1", 10);
    const limit = Math.min(parseInt(url.searchParams.get("limit") || "20", 10), 100);
    const skip = (page - 1) * limit;

    const filter: { userId?: DatabaseId; tenantId?: DatabaseId | null } = {
      tenantId,
    };
    if (!userIsAdmin) {
      filter.userId = locals.user._id as DatabaseId;
    } else {
      const userIdFilter = url.searchParams.get("userId");
      if (userIdFilter) filter.userId = userIdFilter as DatabaseId;
    }

    const result = await auth!.listApiKeys(filter, { limit, skip });
    if (!result.success) {
      raise(500, result.message || "Failed to list API keys");
    }

    return rawResponse(event, {
      success: true,
      data: (result.data || []).map(scrubApiKey),
      pagination: { page, limit, totalItems: result.data?.length || 0 },
    });
  }

  if (request.method === "POST" && !keyId) {
    // Defense-in-depth: API keys grant bearer permissions and may specify userId;
    // keep creation strictly admin-only (matches API_PERMISSIONS "api:api-keys": ["admin"]).
    if (!userIsAdmin) {
      raise(403, "Admin privileges required to manage API keys", "FORBIDDEN");
    }

    const body = await validateRequestBody(event, schema);

    const { full, prefix, hash } = generateApiKey();
    const createResult = await auth!.createApiKey(
      {
        name: body.name,
        hash,
        prefix,
        userId: (body.userId as DatabaseId) || (locals.user._id as DatabaseId),
        permissions: body.permissions || [],
        scopes: body.scopes || [],
        expiresAt: body.expiresAt,
        tenantId,
        revoked: false,
        usageCount: 0,
        createdAt: nowISODateString() as any,
      },
      dbOptions,
    );

    if (!createResult.success || !createResult.data) {
      raise(500, createResult.message || "Failed to create API key");
    }

    return rawResponse(
      event,
      {
        success: true,
        data: {
          ...scrubApiKey(createResult.data),
          key: full,
          apiKey: full,
        },
      },
      201,
    );
  }

  if (request.method === "DELETE" && keyId) {
    const existing = await auth!.getApiKeyById(keyId, dbOptions);
    if (!existing.success || !existing.data) {
      raise(404, "API key not found", "NOT_FOUND");
    }

    if (!userIsAdmin && existing.data.userId !== locals.user._id) {
      raise(403, "Forbidden", "FORBIDDEN");
    }

    const result = await auth!.revokeApiKey(keyId, dbOptions);
    if (!result.success) {
      raise(500, result.message || "Failed to revoke API key");
    }

    return successResponse(event, { revoked: true });
  }

  raise(405, `Method ${request.method} not allowed for /api/api-keys`);
}
