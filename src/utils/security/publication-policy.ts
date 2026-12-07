/**
 * @file src/utils/security/publication-policy.ts
 * @description Centralized publication visibility policy for content queries.
 *
 * Rules:
 * - Actors holding a draft grant — admins/system, or an assigned role that
 *   carries `collections:read_drafts` / `content:read_drafts` (Editor, Reviewer)
 *   — can access any publication state as requested (defaulting to "all").
 *   The grant lives on the role row, so `roles` must be part of the actor.
 * - Unprivileged / public visitors are strictly clamped to "published" status.
 *   Even if an unprivileged visitor explicitly passes publicationFilter="all" or "draft",
 *   the policy forces "published" to eliminate draft leaks.
 */

import { isAdmin } from "@src/databases/auth/constants";
import {
  PUBLISHED_STATUS_VALUES as CANONICAL_PUBLISHED_STATUS_VALUES,
  StatusTypes,
  isPublishedStatusValue,
  normaliseContentStatus,
} from "@content/status";

export type PublicationFilter = "published" | "draft" | "all";

/**
 * Every status value that counts as *published* — sourced from the canonical
 * vocabulary in `@content/status`, so writer, read clamp and query filter can
 * never disagree again.
 *
 * The canonical writer (importers, `toggleEntryStatus`, `StatusTypes.publish`)
 * stores `"publish"`; legacy imports stored `"published"`. Both are accepted
 * here; `scripts/content-status-repair.ts` migrates the legacy rows.
 */
export const PUBLISHED_STATUS_LIST: readonly string[] = CANONICAL_PUBLISHED_STATUS_VALUES;

/** True when a row's `status` means "published" (either spelling, case-insensitive). */
export function isPublishedStatus(row: unknown): boolean {
  if (!row || typeof row !== "object") return false;
  return isPublishedStatusValue((row as { status?: unknown }).status);
}

/** Minimal shape of a role row needed to evaluate publication privilege. */
export interface ActorRole {
  _id?: unknown;
  name?: unknown;
  isAdmin?: unknown;
  permissions?: readonly string[] | null;
}

export interface ActorContext {
  user?: {
    _id?: string;
    role?: string;
    /** Additional assigned roles (multi-role users). */
    roleIds?: string[];
    isAdmin?: boolean;
    permissions?: string[];
    /** Some session hydrators attach the assigned role rows to the user. */
    roles?: ActorRole[] | null;
  } | null;
  /**
   * Installed role rows for the actor's tenant (`locals.roles`). This is the
   * whole table, so the caller's own grants are looked up through
   * `user.role` / `user.roleIds` — never by assuming every installed role
   * belongs to the actor (that would make every editor an admin).
   * Typed `unknown` because the SDK option bag carries it as an opaque value;
   * `assignedRoles` narrows it before use.
   */
  roles?: unknown;
  system?: boolean;
}

/** Grants that let an actor read rows that are not published. */
const DRAFT_READ_PERMISSIONS = new Set(["content:read_drafts", "collections:read_drafts", "admin"]);

function grantsDraftRead(permissions: unknown): boolean {
  if (!Array.isArray(permissions)) return false;
  for (const permission of permissions) {
    if (typeof permission === "string" && DRAFT_READ_PERMISSIONS.has(permission)) return true;
  }
  return false;
}

function roleLooksAdmin(role: ActorRole | null | undefined): boolean {
  if (!role) return false;
  if (role.isAdmin === true || role.isAdmin === 1 || role.isAdmin === "1") return true;
  const name = typeof role.name === "string" ? role.name.trim().toLowerCase() : "";
  return name === "admin" || name === "super-admin";
}

function normalizeRoleKey(value: unknown): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  return trimmed ? trimmed.toLowerCase() : "";
}

function roleGrantsDraftAccess(role: ActorRole): boolean {
  return roleLooksAdmin(role) || grantsDraftRead(role.permissions);
}

function listGrantsDraftForSingleRole(list: unknown, roleKey: string): boolean {
  if (!Array.isArray(list)) return false;
  for (let i = 0; i < list.length; i++) {
    const role = list[i] as ActorRole | null | undefined;
    if (!role || typeof role !== "object") continue;
    if (
      (normalizeRoleKey(role._id) === roleKey || normalizeRoleKey(role.name) === roleKey) &&
      roleGrantsDraftAccess(role)
    ) {
      return true;
    }
  }
  return false;
}

function listGrantsDraftForRoleSet(list: unknown, assigned: ReadonlySet<string>): boolean {
  if (!Array.isArray(list)) return false;
  for (let i = 0; i < list.length; i++) {
    const role = list[i] as ActorRole | null | undefined;
    if (!role || typeof role !== "object") continue;
    const id = normalizeRoleKey(role._id);
    const name = normalizeRoleKey(role.name);
    if ((assigned.has(id) || assigned.has(name)) && roleGrantsDraftAccess(role)) {
      return true;
    }
  }
  return false;
}

/**
 * Whether the actor may read unpublished (draft) rows.
 *
 * The user row carries only *direct* grants; the built-in Editor and Reviewer
 * roles hold `collections:read_drafts` on the role row. Consulting only
 * `user.permissions` therefore clamped editors exactly like guests, which is
 * how an editor ended up seeing the same list as an anonymous visitor.
 *
 * Hot path: single-role users (the common case) evaluate with zero array/Set/closure
 * allocations across `user.roles` and `actor.roles`.
 */
export function actorCanReadDrafts(actor?: ActorContext | null): boolean {
  if (!actor) return false;
  if (actor.system === true) return true;
  const user = actor.user;
  if (!user) return false;
  if (isAdmin(user)) return true;
  if (grantsDraftRead(user.permissions)) return true;

  const extraIds = Array.isArray(user.roleIds) && user.roleIds.length > 0 ? user.roleIds : null;
  const primary = normalizeRoleKey(user.role);

  if (!extraIds) {
    if (!primary) return false;
    return (
      listGrantsDraftForSingleRole(user.roles, primary) ||
      listGrantsDraftForSingleRole(actor.roles, primary)
    );
  }

  const assigned = new Set<string>();
  if (primary) assigned.add(primary);
  for (let i = 0; i < extraIds.length; i++) {
    const key = normalizeRoleKey(extraIds[i]);
    if (key) assigned.add(key);
  }
  if (assigned.size === 0) return false;

  return (
    listGrantsDraftForRoleSet(user.roles, assigned) ||
    listGrantsDraftForRoleSet(actor.roles, assigned)
  );
}

/**
 * Resolves the effective publication filter based on caller privilege.
 *
 * @param actor - The user/system context executing the query
 * @param requested - The publication filter requested by the client (optional)
 * @returns "published" | "draft" | "all"
 */
export function resolvePublicationFilter(
  actor?: ActorContext | null,
  requested?: string | null,
): PublicationFilter {
  // Fast path: Unprivileged / anonymous visitors are unconditionally clamped to "published"
  if (!actor || (!actor.system && !actor.user)) {
    return "published";
  }

  const isPrivileged = actorCanReadDrafts(actor);

  if (isPrivileged) {
    // Normalise the requested spelling: `?status=publish` / "published" / "DRAFT"
    // must select that filter, not fall through to the unconstrained "all".
    const normalised = normaliseContentStatus(requested);
    if (normalised === "publish") return "published";
    if (normalised === "draft" || normalised === "unpublish") return "draft";
    return "all";
  }

  return "published";
}

/**
 * Push the resolved publication filter into a DB query so unpublished rows
 * never leave the adapter when the caller is clamped to published/draft.
 * `"all"` leaves the query unchanged.
 */
export function applyPublicationToQuery<T extends Record<string, unknown>>(
  query: T,
  filter: PublicationFilter,
): T {
  if (filter === "published") {
    // Bind the canonical stored value. Writers canonicalise before insert
    // (importer `bulkInsert`) and `scripts/content-status-repair.ts` migrates
    // legacy adjective rows, so the single-value equality stays index-friendly.
    (query as Record<string, unknown>).status = StatusTypes.publish;
  } else if (filter === "draft") {
    (query as Record<string, unknown>).status = {
      $in: [StatusTypes.draft, StatusTypes.unpublish],
    };
  }
  return query;
}

/** Precomputed suffixes so the hot path never allocates a template string. */
const PUBLICATION_CACHE_SUFFIXES: Partial<Record<PublicationFilter, string>> = {
  all: "",
  published: ":published",
  draft: ":draft",
};

/**
 * Cache-key suffix for a publication filter.
 * `"all"` is unconstrained (same query as pre-policy keys) so it MUST stay
 * suffix-free — otherwise every privileged findById fragments the L1 keyspace
 * and 10k-id random reads thrash a 2k LRU. Published/draft keep a suffix so
 * a cached "all" document can never be served to a clamped caller.
 */
export function publicationCacheSuffix(filter: PublicationFilter): string {
  // Precomputed lookup avoids a per-call template-string allocation on the
  // published/draft hot path; the fallback keeps out-of-type inputs identical.
  return PUBLICATION_CACHE_SUFFIXES[filter] ?? `:${filter}`;
}
