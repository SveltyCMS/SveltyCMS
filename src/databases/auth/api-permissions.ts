/**
 * @file src/databases/auth/apiPermissions.ts
 * @description API endpoint permissions configuration for role-based access control
 *
 * This file defines which roles can access which API endpoints at the first level.
 * This provides coarse-grained but effective security for multi-tenant applications.
 *
 * Permission Structure:
 * - Key: API endpoint (first segment after /api/)
 * - Value: Array of roles that can access this endpoint
 *
 * Special roles:
 * - '*' means all authenticated users can access
 * - Only listed roles can access the endpoint
 */

import { Trie } from "@utils/trie";

export const API_PERMISSIONS: Record<string, string[]> = {
  // System Administration - Admin only
  "api:config": ["admin"], // System configuration
  "api:token": ["admin"], // Token management (user invitations)
  "api:permission": ["admin"], // Permission management
  "api:settings": ["admin"], // System settings (database-driven configuration)
  "api:system-preferences": ["admin"], // System preferences (user dashboard layout/sizes)
  "api:system-settings": ["admin"], // System settings export/import
  "api:config-sync": ["admin"], // Configuration sync (import/export)
  "api:export": ["admin"], // Full system export
  "api:import": ["admin"], // Full system import
  "api:export-data": ["admin"], // Collection export
  "api:import-data": ["admin"], // Collection import
  "api:system": ["admin", "editor"], // System status (version, health)
  "api:system/health": ["*"], // Public health check
  "api:system/prewarm-route": ["*"], // Predictive preload server-side route warming
  "api:system/penalize-bounce": ["*"], // Client navigation bounce telemetry
  "api:system/license-status": ["*"], // Client extension license verification
  "api:telemetry": ["admin", "developer", "editor"], // System telemetry

  // Admin area - Admin only
  "api:admin": ["admin"],

  // Website Tokens - Admin only
  "api:website-tokens": ["admin"],

  // API Keys (machine-to-machine) - Admin only
  "api:api-keys": ["admin"],

  // Authentication & Security - All authenticated users can manage their own auth/2FA
  "api:auth": ["*"], // Authentication endpoints (2FA setup, disable, backup codes, etc.)
  "api:events": ["*"], // Real-time collaboration stream

  // User Management — directory & admin writes stay admin/editor; self-service
  // profile/security sub-routes are open to any authenticated role (each handler
  // enforces `isSelf || isAdmin || user:write` and strips privileged fields).
  "api:user": ["admin", "editor"],
  "api:user/me": ["*"],
  "api:user/update-user-attributes": ["*"],
  "api:user/save-avatar": ["*"],
  "api:user/delete-avatar": ["*"],
  "api:user/verify-password": ["*"],
  "api:user/sessions": ["*"],
  "api:user/2fa": ["*"],

  // Workflow review/approval — the Reviewer seat needs this, transitions are
  // re-authorised per transition inside the handler/service.
  "api:workflows": ["admin", "developer", "editor", "reviewer"],

  // Content Management - Admin and Editor
  "api:collections": ["admin", "editor", "reviewer"], // Collection/content management
  "api:media": ["admin", "editor", "reviewer"], // Media management
  "api:system-virtual-folder": ["admin", "editor"], // System virtual folders

  // Dashboard & Analytics - Admin, Developer, Editor, and Reviewer
  "api:dashboard": ["admin", "developer", "editor", "reviewer"], // Dashboard data
  "api:security": ["admin"], // Security monitoring and incident management
  "api:search": ["admin", "editor"], // Search functionality
  "api:index": ["admin", "editor"], // Index/search operations
  "api:metrics": ["admin"], // Performance metrics
  "api:cache": ["admin"], // Cache management
  "api:version-check": ["admin"], // Version/updates

  // Content Structure - Admin and Editor
  "api:content-structure": ["admin", "editor"], // Content structure management
  "api:content": ["admin", "editor"], // Content version and management
  "api:seo": ["admin", "editor"], // Internal link suggestions and SEO tools
  "api:chat": ["admin", "editor"], // AI Assistant and collaboration chat

  // Theme Management - Admin and Editor (content creators need themes)
  "api:theme": ["admin", "editor"], // Theme management

  // Video/Media Processing - Admin and Editor
  "api:video": ["admin", "editor"], // Video processing

  // GraphQL - Admin and Editor (for complex queries)
  "api:graphql": ["admin", "editor"], // GraphQL endpoint

  // Widget Management - Admin and Developer
  "api:widgets": ["admin", "developer"], // Widget management and marketplace
  "api:marketplace": ["admin"], // Marketplace access

  // Public/Semi-public endpoints (authenticated users)
  "api:testing": ["*"], // Integration testing endpoints
  "api:settings/public": ["*"], // Public system settings (version, etc.)
  "api:send-mail": ["admin"], // Email sending (used internally, but needs auth)
  "api:get-tokens-provided": ["admin"], // Token information - admin only
};

// Pre-compiled Trie for O(L) lookups
const PERMISSION_TRIE = new Trie<string[]>();
const TRIE_FALLBACK_OPTS = { fallback: true } as const;

// Pre-compiled direct lookup Map for instantaneous O(1) checks without splitting or Trie traversal
const DIRECT_PERMISSIONS = new Map<string, string[]>();

// Initialize the trie and direct map once at startup
for (const [endpoint, roles] of Object.entries(API_PERMISSIONS)) {
  // Support both 'api:endpoint' and 'api:parent/child' formats
  const path = endpoint.replace(":", "/").split("/");
  PERMISSION_TRIE.insert(path, roles);

  if (endpoint.startsWith("api:")) {
    DIRECT_PERMISSIONS.set(endpoint.slice(4), roles);
  }
}

/**
 * Check if a user has permission to access an API endpoint.
 * Supports multiple roles — grants access if ANY role matches.
 * @param userRoles - The user's role(s) (single string or array)
 * @param apiEndpoint - The API endpoint (e.g., 'token', 'user', 'collections')
 * @param isAdmin - Whether the user is an admin
 * @returns boolean - true if access is allowed
 */
export function hasApiPermission(
  userRoles: string | string[],
  apiEndpoint: string,
  isAdmin = false,
): boolean {
  // Full access for administrators
  if (isAdmin) {
    return true;
  }

  // Admin role fast-path without array wrapping
  if (typeof userRoles === "string") {
    if (userRoles === "admin") {
      return true;
    }
  } else if (Array.isArray(userRoles) && userRoles.includes("admin")) {
    return true;
  }

  // Fast path: direct O(1) Map lookup for exact endpoints (>90% of requests)
  const directRoles = DIRECT_PERMISSIONS.get(apiEndpoint);
  if (directRoles !== undefined) {
    if (directRoles.includes("*")) {
      return true;
    }
    if (typeof userRoles === "string") {
      return directRoles.includes(userRoles);
    }
    for (let i = 0; i < userRoles.length; i++) {
      if (directRoles.includes(userRoles[i])) {
        return true;
      }
    }
    return false;
  }

  // Fallback: O(L) Trie Lookup for nested/hierarchical endpoints
  const path = ["api", ...apiEndpoint.split("/")];
  const allowedRoles = PERMISSION_TRIE.find(path, TRIE_FALLBACK_OPTS);

  if (!allowedRoles) {
    // If endpoint is not defined, deny access by default (secure by default)
    return false;
  }

  // Check for wildcard (all authenticated users)
  if (allowedRoles.includes("*")) {
    return true;
  }

  // Check if ANY of the user's roles is in the allowed roles
  if (typeof userRoles === "string") {
    return allowedRoles.includes(userRoles);
  }
  for (let i = 0; i < userRoles.length; i++) {
    if (allowedRoles.includes(userRoles[i])) {
      return true;
    }
  }

  return false;
}
