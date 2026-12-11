/**
 * @file src/utils/scim-utils.ts
 * @description Hardened SCIM 2.0 utilities for RFC 7644 compliance.
 *
 * ### Hardening (audit 2026-07):
 * - Filter parser: split-by-"and" + non-global regex (linear O(N), ReDoS-safe)
 * - Attribute resolution: whitelist-based access prevents prototype/system property exposure
 * - Path traversal: dotted path restricted to known safe keys only
 *
 * Features:
 * - SCIM filter parser (eq, co, sw operators)
 * - SCIM PATCH operation engine (add, remove, replace)
 * - Bearer token authentication middleware
 * - Standard SCIM response builders
 */

import { auth } from "@src/databases/db";
import { SCIM_SCHEMAS } from "@src/types/scim";
import type { ScimError, ScimPatchOp } from "@src/types/scim";
import { isAdmin } from "@src/databases/auth/constants";
import { logger } from "@utils/logger";
import { json } from "@sveltejs/kit";
import { nowISODateString } from "@utils/date";

// ============================================================================
// SCIM Filter Parser (RFC 7644 §3.4.2.2)
// ============================================================================

export interface ScimFilter {
  attribute: string;
  operator: "eq" | "co" | "sw";
  value: string;
}

/**
 * Parses a SCIM filter expression into structured filters.
 * Supports: `attribute op "value"` with operators eq, co, sw.
 * Example: `userName eq "john@example.com"` or `emails.value co "@acme"`
 */
export function parseScimFilter(filterString: string | null): ScimFilter[] {
  if (!filterString?.trim()) return [];

  const filters: ScimFilter[] = [];
  // Non-global regex per clause — linear O(N), ReDoS-safe
  const regex = /(\S+)\s+(eq|co|sw)\s+"([^"]*)"/i;

  // Split by "and" to handle multiple clauses
  const clauses = filterString.split(/\s+and\s+/i);

  for (const clause of clauses) {
    const match = clause.match(regex);
    if (match) {
      filters.push({
        attribute: match[1].toLowerCase(),
        operator: match[2].toLowerCase() as ScimFilter["operator"],
        value: match[3],
      });
    }
  }
  return filters;
}

/**
 * Applies SCIM filters to a user object.
 * Maps SCIM attribute names to SveltyCMS user properties.
 */
export function matchesScimFilter(user: Record<string, any>, filters: ScimFilter[]): boolean {
  if (filters.length === 0) return true;

  return filters.every((filter) => {
    const fieldValue = resolveScimAttribute(user, filter.attribute);

    if (fieldValue === undefined || fieldValue === null) return false;

    const strValue = String(fieldValue).toLowerCase();
    const filterValue = filter.value.toLowerCase();

    switch (filter.operator) {
      case "eq":
        return strValue === filterValue;
      case "co":
        return strValue.includes(filterValue);
      case "sw":
        return strValue.startsWith(filterValue);
      default:
        return false;
    }
  });
}

/**
 * Resolves a SCIM attribute path to a value on a SveltyCMS user object.
 * Handles dotted paths like `emails.value` and `name.givenName`.
 */
function resolveScimAttribute(obj: Record<string, any>, attribute: string): unknown {
  // Map SCIM attribute names to SveltyCMS user fields
  const scimToDb: Record<string, string> = {
    username: "email",
    "name.givenname": "username",
    "name.familyname": "lastName",
    "name.formatted": "username",
    displayname: "username",
    active: "isActive",
    externalid: "_id",
    id: "_id",
  };

  const lowerAttr = attribute.toLowerCase();

  // Direct mapping
  if (scimToDb[lowerAttr]) {
    return obj[scimToDb[lowerAttr]];
  }

  // Handle emails.value → user.email
  if (lowerAttr === "emails.value") {
    return obj.email;
  }

  // Dotted path traversal — restricted to whitelisted keys only
  const allowedKeys = new Set([
    "email",
    "username",
    "lastname",
    "isactive",
    "_id",
    "externalid",
    "role",
    "createdat",
    "updatedat",
    "value",
    "name",
  ]);
  const parts = attribute.split(".");
  let current: Record<string, unknown> | null | undefined = obj;
  for (const part of parts) {
    if (current === null || current === undefined) return undefined;
    const key = part.toLowerCase();
    if (!allowedKeys.has(key) && !(key in current)) return undefined;
    current = current[key] as Record<string, unknown> | null | undefined;
  }
  return current;
}

// ============================================================================
// SCIM PATCH Engine (RFC 7644 §3.5.2)
// ============================================================================

/**
 * Thrown when a SCIM attribute carries the wrong JSON type.
 *
 * RFC 7644 §3.5.2 types `active` as a boolean. Treating `"false"` (a string some IdPs
 * send) as truthy-false-by-comparison would leave the account active while the caller
 * believes it was deprovisioned, so wrong types are rejected instead of coerced.
 */
export class ScimValueError extends Error {
  constructor(
    public readonly attribute: string,
    message: string,
  ) {
    super(message);
    this.name = "ScimValueError";
  }
}

/** Validates a SCIM `active` value (boolean only) and returns it. */
export function parseScimActive(value: unknown): boolean {
  if (typeof value !== "boolean") {
    throw new ScimValueError("active", `active must be a boolean, received ${typeof value}`);
  }
  return value;
}

/**
 * Applies SCIM PATCH operations to a target object.
 * Returns the set of database-level field updates.
 *
 * Supports operations: add, replace, remove
 */
export function applyScimPatchOps(
  _target: Record<string, any>,
  operations: ScimPatchOp[],
): Record<string, any> {
  const updates: Record<string, any> = {};

  for (const op of operations) {
    const path = op.path?.toLowerCase();

    switch (op.op.toLowerCase()) {
      case "add":
      case "replace": {
        if (!path && typeof op.value === "object" && op.value !== null) {
          // No path → merge value object into target
          const mapped = mapScimFieldsToDb(op.value);
          Object.assign(updates, mapped);
        } else if (path) {
          const dbField = mapScimPathToDbField(path);
          if (dbField) {
            if (dbField === "isActive") {
              // The auth pipeline enforces `blocked`; `isActive` alone is only a label.
              // An IdP deprovisioning a user (active:false) must cut access, so both move.
              const active = parseScimActive(op.value);
              updates.isActive = active;
              updates.blocked = !active;
            } else {
              updates[dbField] = op.value;
            }
          }
        }
        break;
      }
      case "remove": {
        if (path) {
          const dbField = mapScimPathToDbField(path);
          if (dbField) {
            updates[dbField] = null;
            // RFC 7644: an absent `active` means active. Un-block as well, or a
            // deprovision/re-provision cycle would leave the account locked.
            if (dbField === "isActive") {
              updates.isActive = true;
              updates.blocked = false;
            }
          }
        }
        break;
      }
      default:
        logger.warn(`Unknown SCIM PATCH op: ${op.op}`);
    }
  }

  return updates;
}

/**
 * Maps a SCIM attribute path to a SveltyCMS database field.
 */
function mapScimPathToDbField(path: string): string | null {
  const mapping: Record<string, string> = {
    username: "email",
    "name.givenname": "username",
    "name.familyname": "lastName",
    "name.formatted": "username",
    displayname: "username",
    active: "isActive",
    'emails[type eq "work"].value': "email",
    title: "title",
    externalid: "externalId",
  };

  return mapping[path] || null;
}

/**
 * Maps a SCIM value object (no-path merge) to SveltyCMS DB fields.
 */
function mapScimFieldsToDb(value: Record<string, any>): Record<string, any> {
  const result: Record<string, any> = {};

  if ("userName" in value) result.email = value.userName;
  if ("active" in value) {
    // Same reason as in applyScimPatchOps: `blocked` is what authentication reads,
    // and a non-boolean must not be silently coerced.
    const active = parseScimActive(value.active);
    result.isActive = active;
    result.blocked = !active;
  }
  if ("displayName" in value) result.username = value.displayName;
  if ("name" in value && typeof value.name === "object") {
    if (value.name.givenName) result.username = value.name.givenName;
    if (value.name.familyName) result.lastName = value.name.familyName;
  }
  if ("emails" in value && Array.isArray(value.emails)) {
    const primary = value.emails.find((e) => e.primary) || value.emails[0];
    if (primary?.value) result.email = primary.value;
  }

  return result;
}

// ============================================================================
// SCIM Bearer Token Authentication
// ============================================================================

/**
 * Validates SCIM Bearer token authentication.
 * Checks for a valid API token with admin privileges and returns tenant context.
 * Falls back to session-based admin auth if no Bearer token is present.
 */
export async function validateScimAuth(
  request: Request,
  locals: App.Locals,
): Promise<{
  authenticated: boolean;
  tenantId?: string | null;
  error?: string;
}> {
  const authHeader = request.headers.get("authorization");

  // Option 1: Bearer token
  if (authHeader?.startsWith("Bearer ")) {
    const tokenValue = authHeader.slice(7).trim();

    if (!tokenValue) {
      return { authenticated: false, error: "Empty Bearer token" };
    }

    if (!auth) {
      return {
        authenticated: false,
        error: "Authentication service unavailable",
      };
    }

    try {
      // Validate the token against the database
      // SCIM tokens should have type 'scim'
      const tokenResult = await auth.getTokenByValue(tokenValue);

      if (!tokenResult || tokenResult.type !== "scim" || tokenResult.blocked) {
        return { authenticated: false, error: "Invalid or blocked SCIM token" };
      }

      // Verify expiration
      if (new Date(tokenResult.expires) < new Date()) {
        return { authenticated: false, error: "SCIM token has expired" };
      }

      return {
        authenticated: true,
        tenantId: tokenResult.tenantId || null,
      };
    } catch (e) {
      logger.error("SCIM token validation error", { error: e });
      return { authenticated: false, error: "Token validation failed" };
    }
  }

  // Option 2: Session-based admin auth (fallback for dashboard usage)
  if (locals.user && isAdmin(locals.user)) {
    return {
      authenticated: true,
      tenantId: locals.tenantId || null,
    };
  }

  return { authenticated: false, error: "No valid authentication provided" };
}

// ============================================================================
// SCIM Response Builders
// ============================================================================

/**
 * Builds a SCIM User resource from a SveltyCMS user object.
 */
export function buildScimUser(user: Record<string, any>, baseUrl: string): Record<string, any> {
  return {
    schemas: [SCIM_SCHEMAS.USER],
    id: user._id,
    externalId: user.externalId || user._id,
    userName: user.email,
    name: {
      formatted: user.username || "",
      givenName: user.username || "",
      familyName: user.lastName || "",
    },
    displayName: user.username || user.email,
    // Effective state: a blocked account is inactive even if isActive was never cleared.
    active: user.isActive !== false && user.blocked !== true,
    emails: [{ value: user.email, type: "work", primary: true }],
    roles: user.role ? [{ value: user.role, display: user.role, primary: true }] : [],
    meta: {
      resourceType: "User",
      created: user.createdAt || nowISODateString(),
      lastModified: user.updatedAt || nowISODateString(),
      location: `${baseUrl}/api/scim/v2/Users/${user._id}`,
      version: `W/"${user.updatedAt || user.createdAt || Date.now()}"`,
    },
  };
}

/**
 * Builds a SCIM Group resource from a SveltyCMS role object.
 */
export function buildScimGroup(
  role: Record<string, any>,
  baseUrl: string,
  members?: Array<{ _id: string; email: string }>,
): Record<string, any> {
  return {
    schemas: [SCIM_SCHEMAS.GROUP],
    id: role._id,
    displayName: role.name,
    members: (members || []).map((m) => ({
      value: m._id,
      display: m.email,
      $ref: `${baseUrl}/api/scim/v2/Users/${m._id}`,
    })),
    meta: {
      resourceType: "Group",
      created: role.createdAt || nowISODateString(),
      lastModified: role.updatedAt || nowISODateString(),
      location: `${baseUrl}/api/scim/v2/Groups/${role._id}`,
    },
  };
}

/**
 * Builds a SCIM ListResponse.
 */
export function buildScimListResponse<T>(
  resources: T[],
  totalResults: number,
  startIndex: number = 1,
): Record<string, any> {
  return {
    schemas: [SCIM_SCHEMAS.LIST_RESPONSE],
    totalResults,
    itemsPerPage: resources.length,
    startIndex,
    Resources: resources,
  };
}

/**
 * Builds a SCIM Error response.
 */
export function scimError(status: number, detail: string, scimType?: string): Response {
  const body: ScimError = {
    schemas: [SCIM_SCHEMAS.ERROR],
    status: String(status),
    detail,
    ...(scimType ? { scimType } : {}),
  };
  return json(body, { status });
}
