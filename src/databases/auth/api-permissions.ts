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
  // Any authenticated role may reach the namespace: the endpoint gate requires a
  // dashboard capability and the handler keeps `scope=system` admin-only, while
  // `scope=user` is the caller's personal dashboard layout.
  "api:system-preferences": ["*"],
  "api:system-settings": ["admin"], // System settings export/import
  "api:config-sync": ["admin"], // Configuration sync (import/export)
  "api:export": ["admin"], // Full system export
  "api:import": ["admin"], // Full system import
  "api:export-data": ["admin"], // Collection export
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
  // GDPR self-service: any authenticated principal; the handler enforces self-or-admin.
  "api:gdpr": ["*"],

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
  // Read-only roles reach the namespace so the dispatcher capability gate
  // (media:read vs write/delete per method) decides; writes stay denied there.
  "api:system-virtual-folder": ["admin", "editor", "reviewer", "guest"],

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
  // The endpoint gate requires `ai:use`; seeded editors carry it.
  "api:ai": ["admin", "editor"], // AI assistant, enrichment and scoring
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

interface CompiledApiPermission {
  readonly wildcard: boolean;
  readonly roles: readonly string[];
  hasSubroutes: boolean;
}

// Pre-compiled Trie for O(L) fallback when sub-routes deeper than 2 segments exist
const PERMISSION_TRIE = new Trie<CompiledApiPermission>();
const TRIE_FALLBACK_OPTS = { fallback: true } as const;

// Pre-compiled direct lookup Map for instantaneous O(1) checks without splitting or Trie traversal
const DIRECT_PERMISSIONS = new Map<string, CompiledApiPermission>();
// Namespaces that have child rules (even if the parent itself wasn't declared)
const SUBROUTE_NAMESPACES = new Set<string>();
let hasDeepSubroutes = false;

// Initialize the lookup structures once at startup
for (const [endpoint, roles] of Object.entries(API_PERMISSIONS)) {
  const compiled: CompiledApiPermission = {
    wildcard: roles.includes("*"),
    roles,
    hasSubroutes: false,
  };
  const path = endpoint.replace(":", "/").split("/");
  PERMISSION_TRIE.insert(path, compiled);

  if (endpoint.startsWith("api:")) {
    const rel = endpoint.slice(4);
    DIRECT_PERMISSIONS.set(rel, compiled);
    const firstSlash = rel.indexOf("/");
    if (firstSlash !== -1) {
      SUBROUTE_NAMESPACES.add(rel.slice(0, firstSlash));
      if (rel.indexOf("/", firstSlash + 1) !== -1) {
        hasDeepSubroutes = true;
      }
    }
  }
}
for (const ns of SUBROUTE_NAMESPACES) {
  const parent = DIRECT_PERMISSIONS.get(ns);
  if (parent) parent.hasSubroutes = true;
}

function matchesCompiledPermission(
  entry: CompiledApiPermission | undefined | null,
  userRoles: string | string[],
): boolean {
  if (!entry) return false;
  if (entry.wildcard) return true;
  const roles = entry.roles;
  if (typeof userRoles === "string") {
    return roles.includes(userRoles);
  }
  for (let i = 0; i < userRoles.length; i++) {
    if (roles.includes(userRoles[i])) return true;
  }
  return false;
}

/**
 * Check if a user has permission to access an API endpoint.
 * Supports multiple roles — grants access if ANY role matches.
 * @param userRoles - The user's role(s) (single string or array)
 * @param apiEndpoint - The API endpoint (e.g., 'token', 'user/me', 'collections/posts/123')
 * @param isAdmin - Whether the user is an admin
 * @returns boolean - true if access is allowed
 */
export function hasApiPermission(
  userRoles: string | string[],
  apiEndpoint: string,
  isAdmin = false,
): boolean {
  if (isAdmin) return true;

  // Admin role fast-path without array wrapping
  if (typeof userRoles === "string") {
    if (userRoles === "admin") return true;
  } else if (Array.isArray(userRoles) && userRoles.includes("admin")) {
    return true;
  }

  const firstSlash = apiEndpoint.indexOf("/");
  if (firstSlash === -1) {
    return matchesCompiledPermission(DIRECT_PERMISSIONS.get(apiEndpoint), userRoles);
  }

  // Sub-path request (e.g. `collections/posts/123`, `user/me`, `system/health`):
  // Single Map lookup on root `ns` handles every namespace without child overrides (>95% of traffic).
  const ns = apiEndpoint.slice(0, firstSlash);
  const rootEntry = DIRECT_PERMISSIONS.get(ns);
  if (rootEntry !== undefined && !rootEntry.hasSubroutes) {
    return matchesCompiledPermission(rootEntry, userRoles);
  }
  if (rootEntry === undefined && !SUBROUTE_NAMESPACES.has(ns)) {
    return false;
  }

  // 2-segment O(1) lookup (`user/me`, `system/health`, `settings/public`) with parent fallback.
  if (!hasDeepSubroutes) {
    const secondSlash = apiEndpoint.indexOf("/", firstSlash + 1);
    const twoSeg = secondSlash === -1 ? apiEndpoint : apiEndpoint.slice(0, secondSlash);
    return matchesCompiledPermission(DIRECT_PERMISSIONS.get(twoSeg) ?? rootEntry, userRoles);
  }

  // Fallback for >2-segment hierarchical rules
  const path = ["api", ...apiEndpoint.split("/")];
  return matchesCompiledPermission(PERMISSION_TRIE.find(path, TRIE_FALLBACK_OPTS), userRoles);
}
