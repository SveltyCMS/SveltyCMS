/**
 * @file src/routes/api/graphql/resolvers/users.ts
 * @description GraphQL type definitions and resolvers for user-related queries.
 */

import type { Role, User } from "@src/databases/auth/types";
import type {
  BaseQueryOptions,
  DatabaseAdapter,
  ISODateString,
  DatabaseId,
} from "@src/databases/db-interface";
import { isMultiTenantEnabled } from "@utils/tenant-isolation.server";
import { logger } from "@utils/logger";
import { hasPermissionWithRoles } from "@src/databases/auth/permissions";
import type { PublicationFilter } from "@src/utils/security/publication-policy";
import { sanitizeUserForClient } from "@src/databases/auth/session-user";
import { nowISODateString } from "@utils/date";

// GraphQL types
type GraphQLValue = string | number | boolean | Date | object | GraphQLValue[];

// Helper function to map TypeScript types to GraphQL types
function mapTypeToGraphQLType(value: GraphQLValue): string {
  if (Array.isArray(value)) {
    return `[${mapTypeToGraphQLType(value[0])}]`;
  }
  switch (typeof value) {
    case "string":
      return "String";
    case "boolean":
      return "Boolean";
    case "number":
      return Number.isInteger(value) ? "Int" : "Float";
    case "object":
      return value instanceof Date ? "String" : "JSON";
    default:
      return "String";
  }
}

// Helper function to generate GraphQL type definitions from a TypeScript type
function generateGraphQLTypeDefsFromType<T extends Record<string, GraphQLValue>>(
  type: T,
  typeID: string,
): string {
  const fields = Object.entries(type)
    .map(([key, value]) => `${key}: ${mapTypeToGraphQLType(value)}`)
    .join("\n");

  return `
        type ${typeID} {
            ${fields}
        }
    `;
}

// Use a sanitized User object to define the GraphQL type.
// Sensitive fields (password, resetToken, failedAttempts, lockoutUntil)
// are excluded so they never appear in GraphQL introspection or responses.
const userTypeSample: Partial<Record<keyof User, unknown>> = {
  _id: "" as DatabaseId,
  email: "",
  tenantId: "" as DatabaseId,
  role: "",
  username: "",
  avatar: "",
  lastAuthMethod: "",
  lastActiveAt: nowISODateString() as ISODateString,
  isRegistered: false,
  blocked: false,
  is2FAEnabled: false,
  permissions: [],
};

// TypeDefs
export function userTypeDefs() {
  return generateGraphQLTypeDefsFromType(userTypeSample as Record<string, GraphQLValue>, "User");
}

interface GraphQLContext {
  tenantId?: string | null;
  isTenantOverride?: boolean;
  user?: User;
  roles?: Role[];
  /** Publication visibility of the request (resolved in +server.ts context). */
  publicationFilter?: PublicationFilter;
}

// Resolvers with pagination support and validation
export function userResolvers(dbAdapter: DatabaseAdapter) {
  if (!dbAdapter) {
    throw new Error("Database adapter is not initialized");
  }

  return {
    users: async (
      _: unknown,
      args: { pagination?: { page?: number; limit?: number } },
      context: GraphQLContext,
    ) => {
      if (!context.user) {
        throw new Error("Authentication required");
      }

      // 🛡️ HARDENING: RBAC parity with REST — /api/user requires `user:read`.
      // GraphQL previously exposed the tenant directory to ANY logged-in user
      // (admin/editor) because it only checked `context.user` presence.
      if (!hasPermissionWithRoles(context.user, "user:read", context.roles)) {
        throw new Error("Forbidden: insufficient permissions");
      }

      const { page = 1, limit = 10 } = args.pagination || {};

      try {
        // Build filter + options bag for multi-tenant support. The tenant-bound
        // request proxy injects tenantId into the LAST argument, so the adapter
        // must also receive it explicitly as `dbOptions`; otherwise
        // `applyTenantFilter` / `safeQuery` fail closed under MULTI_TENANT.
        // The session user owns the tenant decision: a global admin (tenantId
        // null) queries the explicit global layer, while a tenant-bound user is
        // scoped to its own tenant. Fall back to the request context only when
        // the user carries no tenant field at all.
        const multiTenant = isMultiTenantEnabled();
        const filter: Record<string, unknown> = {};
        let effectiveTenantId: DatabaseId | null | undefined;
        if (context.isTenantOverride && context.tenantId) {
          // Verified master-admin ?tenantId= override scopes even when
          // MULTI_TENANT=false or the caller is a global admin (tenantId: null).
          effectiveTenantId = context.tenantId as DatabaseId;
        } else if (multiTenant) {
          if (context.user.tenantId !== undefined) {
            effectiveTenantId = context.user.tenantId;
          } else if (context.tenantId !== undefined) {
            effectiveTenantId = (context.tenantId ?? null) as DatabaseId | null;
          }
        }
        const applyTenantScope =
          Boolean(context.isTenantOverride && effectiveTenantId) ||
          (multiTenant && effectiveTenantId !== undefined);
        if (applyTenantScope && effectiveTenantId) {
          filter.tenantId = effectiveTenantId;
        }
        const dbOptions: BaseQueryOptions | undefined =
          applyTenantScope && effectiveTenantId !== undefined
            ? { tenantId: effectiveTenantId }
            : undefined;

        // Use auth.getAllUsers instead of queryBuilder for proper model access
        const result = await dbAdapter.auth.getAllUsers(
          {
            filter,
            sort: { updatedAt: "desc" },
            offset: (page - 1) * limit,
            limit,
          },
          dbOptions,
        );

        if (!result.success) {
          throw new Error(result.error?.message || "Query failed");
        }

        return sanitizeUserForClient(result.data || []);
      } catch (error) {
        logger.error("Error fetching users:", {
          error: error instanceof Error ? error.message : String(error),
          tenantId: context.tenantId,
        });
        throw new Error("Failed to fetch users");
      }
    },
    me: async (_: unknown, __: unknown, context: GraphQLContext) => {
      if (!context.user) {
        throw new Error("Authentication required");
      }
      return sanitizeUserForClient(context.user);
    },
  };
}
