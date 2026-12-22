/**
 * @file src/routes/(app)/[language]/[...collection]/+page.server.ts
 * @description Enterprise-level SSR for collection pages with optimized data loading and caching.
 *
 * ## Architecture Overview
 * This module implements a **two-tier data loading strategy** for optimal performance:
 *
 * ### Tier 1: EntryList (View Mode) - Language-Specific Partial Data
 * - Loads only the CURRENT language data for list display
 * - Prevents over-fetching (100s of entries × N languages)
 * - Cache key includes language: `collection:ID:page:1:lang:EN`
 * - Typical payload: ~50KB for 10 entries
 *
 * ### Tier 2: Fields (Edit Mode) - Full Multilingual Data
 * - Loads ALL language data for the single entry being edited
 * - Enables simultaneous translation editing
 * - Minimal overhead: 1 entry × N languages (~5KB)
 * - Cache key: `entry:ID` (language-agnostic)
 *
 * ## Translation Status Integration
 * The TranslationStatus component shows per-language completion:
 * - **Dropdown (View Mode)**: Switches language → triggers SSR reload with new `lang` param
 * - **Progress Bar (Edit Mode)**: Shows translation % → updates locally without reload
 * - **Cache Strategy**: Language change invalidates list cache, preserves entry cache
 *
 * ## Performance Characteristics
 * | Scenario | Data Size | Requests | Cache Hit Rate |
 * |----------|-----------|----------|----------------|
 * | List 100 entries (EN) | ~50KB | 1 | 95% |
 * | Switch to DE | ~50KB | 1 | 95% (new cache key) |
 * | Edit entry | ~5KB | 1 | 80% |
 * | Toggle language in edit | 0KB | 0 | 100% (local only) |
 *
 * ## Cache Invalidation Rules
 * - Entry save/update → Invalidates `entry:ID` + all `collection:ID:*` keys
 * - Language change → Natural cache miss (different `lang` in key)
 * - Pagination → Natural cache miss (different `page` in key)
 *
 * @see docs/architecture/collection-store-dataflow.mdx
 */

// Core SveltyCMS services
import { contentSystem } from "@src/content/index.server";
import type { User } from "@src/databases/auth/types";
import type { StatusFacetCounts } from "@src/services/core/collection-filter-engine";
import { getPublicSettingSync } from "@src/services/core/settings-service";
import { error, redirect } from "@sveltejs/kit";
import { parseCollectionListQuery } from "@utils/collection-query-filters.server";
import { logger } from "@utils/logger";
import { rethrow } from "@utils/error-handling";
import { summarizeListQueryMetrics } from "@utils/list-query-metrics";
import { getAuthenticatedUser } from "@utils/page-guards.server";
import { hasPermissionWithRoles } from "@src/databases/auth/permissions";
import { loadDraftResume } from "@utils/entry-drafts.server";
import { workflowService } from "@src/services/background/workflow-service";
import { explainFieldPermissions } from "@src/services/security/field-permission-service";
import type { PageServerLoad } from "./$types";

const SYSTEM_PAGES = new Set(["config", "user", "dashboard", "imageEditor", "email-previews"]);
const UUID_REGEX = /^[a-f0-9]{32}$/i;
/** Matches the UUID/dashless-UUID display guard used by the editor chrome. */
const DISPLAY_ID_REGEX = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

/** Display-name priority for entry authorship: username → full name → email. */
function authorDisplayName(user: {
  username?: unknown;
  firstName?: unknown;
  lastName?: unknown;
  email?: unknown;
}): string {
  const username = typeof user.username === "string" ? user.username.trim() : "";
  const fullName = [user.firstName, user.lastName]
    .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
    .map((part) => part.trim())
    .join(" ");
  const email = typeof user.email === "string" ? user.email.trim() : "";
  if (username && !DISPLAY_ID_REGEX.test(username)) return username;
  return fullName || email;
}

/** Distinct `createdBy` / `updatedBy` user ids referenced by a page of entries. */
function collectAuthorIds(entries: readonly unknown[]): string[] {
  const ids = new Set<string>();
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    for (const key of ["createdBy", "updatedBy"] as const) {
      const raw = row[key];
      if (typeof raw !== "string") continue;
      const id = raw.trim();
      if (!id || id.toLowerCase() === "system") continue;
      ids.add(id);
    }
  }
  return [...ids];
}

/**
 * Resolve entry author ids to display names for the editor chrome
 * (header, right sidebar, footer).
 *
 * Bounded to the distinct ids on the current page and tenant-scoped. Only the
 * label leaves this function — never the user record (password hash, 2FA
 * secrets, lockout state). Lookup failures stay unresolved so the UI falls
 * back to a shortened id instead of failing the page load.
 */
async function resolveAuthorNames(
  entries: readonly unknown[],
  cms: NonNullable<App.Locals["cms"]>,
  tenantId: App.Locals["tenantId"],
  currentUser: User | null,
): Promise<Record<string, string>> {
  const names: Record<string, string> = {};
  if (currentUser?._id) {
    const selfId = String(currentUser._id);
    const selfLabel = authorDisplayName(currentUser);
    if (selfLabel) names[selfId] = selfLabel;
  }

  const ids = collectAuthorIds(entries).filter((id) => !(id in names));
  if (ids.length === 0) return names;

  await Promise.all(
    ids.map(async (id) => {
      try {
        const result = await cms.auth.getUserById(id, { tenantId });
        const user = result?.success ? result.data : null;
        const label = user ? authorDisplayName(user) : "";
        if (label) names[id] = label;
      } catch (err) {
        logger.debug(`[collection load] could not resolve author ${id}`, err);
      }
    }),
  );

  return names;
}

export const load: PageServerLoad = async ({ locals, params, url }) => {
  const returnUrl = `${url.pathname}${url.search}`;
  const user = getAuthenticatedUser(locals, returnUrl);
  const typedUser = user as User;
  const { tenantId } = locals;
  const { language, collection } = params;
  logger.debug(
    `[collection load] path=${url.pathname} language=${language} collection=${collection}`,
  );

  // =================================================================
  // 1. PRE-FLIGHT CHECKS & REDIRECTS (moved outside try-catch)
  // =================================================================

  const availableLanguages = getPublicSettingSync("AVAILABLE_CONTENT_LANGUAGES") || ["en"];
  if (!availableLanguages.includes(language)) {
    throw error(404, "Not Found");
  }

  const collectionNameOnly = collection?.split("/").pop();
  if (collectionNameOnly && SYSTEM_PAGES.has(collectionNameOnly)) {
    throw redirect(302, `/${collectionNameOnly}${url.search}`);
  }

  if (
    typedUser?.locale &&
    typedUser.locale !== language &&
    availableLanguages.includes(typedUser.locale)
  ) {
    const newPath = url.pathname.replace(`/${language}/`, `/${typedUser.locale}/`);
    throw redirect(302, newPath);
  }

  try {
    // =================================================================
    // 2. GET COLLECTION SCHEMA
    // =================================================================
    // Ensure content-manager is initialized before use
    await contentSystem.initialize(tenantId ?? undefined);

    // Check if collection param is a UUID (32 char hex) or a path
    const isUUID = UUID_REGEX.test(collection || "");
    let currentCollection: any;
    if (isUUID) {
      // Direct UUID lookup
      logger.debug(`Loading collection by UUID: \x1b[33m${collection}\x1b[0m`);
      currentCollection = contentSystem.getCollection(collection!, tenantId);

      // SELF-HEALING: If not found, it might be a stalecontent-managerafter setup
      if (!currentCollection) {
        logger.warn(`Collection UUID ${collection} not found. Triggeringcontent-managerrefresh...`);
        await contentSystem.refresh(tenantId);
        currentCollection = contentSystem.getCollection(collection!, tenantId);
      }

      // Redirect to pretty path if available (Prevents UUID -> Path flicker on client)
      if (currentCollection?.path) {
        const newPath = `/${language}${currentCollection.path}${url.search}`;
        logger.debug(`Redirecting UUID to canonical path: ${newPath}`);
        throw redirect(302, newPath);
      }
    } else {
      // Path-based lookup (backward compatibility & collection-prefixed routes)
      const cleanPath = (collection || "").replace(/^\/+/, "").replace(/^collection\//, "");
      const collectionPath = `/${cleanPath}`;
      logger.debug(`Loading collection by path: \x1b[34m${collectionPath}\x1b[0m`);
      currentCollection =
        contentSystem.getCollection(collectionPath, tenantId) ||
        contentSystem.getCollection(cleanPath, tenantId) ||
        contentSystem.getCollection(`/${collection}`, tenantId);

      // SELF-HEALING: If not found, it might be a stale content-manager after setup
      // Optimization: Skip refresh for "Collections" root, as it will be handled by redirect logic below
      if (!currentCollection && collectionNameOnly?.toLowerCase() !== "collections") {
        logger.warn(
          `Collection path ${collectionPath} not found. Triggering content-manager refresh...`,
        );
        await contentSystem.refresh(tenantId);
        currentCollection =
          contentSystem.getCollection(collectionPath, tenantId) ||
          contentSystem.getCollection(cleanPath, tenantId) ||
          contentSystem.getCollection(`/${collection}`, tenantId);
      }
    }

    if (!currentCollection) {
      const colPath = collection || "";
      logger.debug(`[collection load] not found collection=${collection} path=/${colPath}`);
      if (collectionNameOnly?.toLowerCase() === "collections") {
        const allCollections = await contentSystem.getCollections(tenantId);
        if (allCollections.length > 0) {
          throw redirect(302, `/${language}${allCollections[0].path}`);
        }
        // FRESH INSTALL: If no collections exist, send admins to the builder
        if (locals.isAdmin) {
          throw redirect(302, "/config/collectionbuilder");
        }
        throw redirect(302, "/user/profile");
      }
      logger.warn(`Collection not found: ${collection}, returning 404.`, {
        tenantId,
        isUUID,
      });
      throw error(404, "Not Found");
    }

    // If accessed via a non-canonical path, it will be handled by the client-side to update the URL,
    // but the server will still serve the content to avoid a redirect.
    // This check is to prevent potential redirect loops if client-side logic fails.
    if (!isUUID && currentCollection.path && `/${collection}` !== currentCollection.path) {
      logger.warn(
        `Serving content from non-canonical path: /${collection}. Canonical is ${currentCollection.path}`,
      );
    }

    const editEntryId = url.searchParams.get("edit");
    const isCreateForm = url.searchParams.get("create") === "true";

    // The SDK enforces ownership, access rules and publication clamping, but it
    // does not grant a role-wide `collections:read` — an authenticated customer
    // with no content permissions could otherwise browse every collection. Gate
    // the page on the same capability the REST API requires, and require write
    // capability for the editor/create surface.
    let isReadOnlyReview = false;
    if (locals.isAdmin !== true) {
      const roles = locals.roles ?? [];
      const canRead =
        hasPermissionWithRoles(typedUser, "collections:read", roles) ||
        hasPermissionWithRoles(typedUser, "collection:read", roles);
      if (!canRead) throw error(403, "Forbidden");
      if (editEntryId || isCreateForm) {
        const canWrite =
          hasPermissionWithRoles(typedUser, "collections:write", roles) ||
          hasPermissionWithRoles(typedUser, "collection:write", roles);
        const canTransitionWorkflow = hasPermissionWithRoles(
          typedUser,
          "workflow:transition",
          roles,
        );
        if (isCreateForm && !canWrite) throw error(403, "Forbidden");
        if (editEntryId && !canWrite) {
          if (!canTransitionWorkflow) throw error(403, "Forbidden");
          isReadOnlyReview = true;
        }
      }
    }

    // =================================================================
    // 3. PARSE URL QUERY (search / filter_* / sort / page) — schema-whitelisted
    // =================================================================
    // Shared parser: whitelist field names against collection schema, stable
    // queryHash for L1/L2 cache keys (see collection-query-filters + cache-system.mdx).
    const listQuery = parseCollectionListQuery(url.searchParams, currentCollection);

    // =================================================================
    // 3b. DRAFT RESUME (draft/live separation)
    // =================================================================
    // Autosave writes `content_drafts`, not the live row; opening the form again
    // offers that draft as Restore/Discard. Read it through the SDK (never
    // `fetch()` to our own /api) and only for a form that is actually opening:
    // a list view pays nothing. `loadDraftResume` degrades to `null` when the
    // drafts namespace or the permission is missing, so this can never 500.
    const draftResumePromise =
      editEntryId || isCreateForm
        ? loadDraftResume(locals.cms, {
            collectionId: String(currentCollection._id),
            entryId: editEntryId || undefined,
            user: typedUser,
            tenantId: tenantId ? String(tenantId) : undefined,
          })
        : Promise.resolve(null);

    // =================================================================
    // 4. LOAD COLLECTION DATA (via LocalCMS collections.find + SWR)
    // =================================================================
    // SDK builds harmonized cache keys and uses SWR.
    // Content mutations must call invalidateCollection(id) (prefix clear).
    // Draft resume and the list query are independent — run them in parallel.
    if (!locals.cms) {
      throw error(500, "CMS service is not initialized");
    }
    const cms = locals.cms;
    const [draftResume, listResult, workflowDef, workflowInstance] = await Promise.all([
      draftResumePromise,
      cms.collections.find(String(currentCollection._id), {
        collection: currentCollection,
        page: listQuery.page,
        pageSize: listQuery.pageSize,
        sort: listQuery.sort,
        sorts: listQuery.sorts,
        orGroups: listQuery.orGroups,
        filter: listQuery.filter,
        search: listQuery.search,
        language,
        user: typedUser,
        roles: locals.roles,
        tenantId,
        editEntryId: editEntryId || undefined,
        swr: true,
        includeFacets: true,
      }),
      editEntryId
        ? workflowService
            .getWorkflowForCollection(String(currentCollection._id), tenantId ?? undefined)
            .catch(() => null)
        : Promise.resolve(null),
      editEntryId
        ? workflowService.getWorkflowInstance(editEntryId, tenantId ?? undefined).catch(() => null)
        : Promise.resolve(null),
    ]);

    const currentWorkflowState =
      workflowDef && workflowInstance
        ? (workflowDef.states.find((s) => s.id === workflowInstance.currentState) ?? null)
        : null;
    const isUnderReview = Boolean(
      currentWorkflowState && !currentWorkflowState.isInitial && !currentWorkflowState.isFinal,
    );
    const isLockedUnderReview = isUnderReview && locals.isAdmin !== true;
    const effectiveReadOnly = isReadOnlyReview || isLockedUnderReview;

    const entries = listResult.entries ?? listResult.data ?? [];
    const pagination = listResult.pagination;
    const revisions = listResult.revisions ?? [];
    const contentLanguage = listResult.contentLanguage ?? language;
    const collectionSchema = listResult.collectionSchema ?? currentCollection;

    // Editor chrome resolves `createdBy` / `updatedBy` to names. The map ships
    // with the list load because opening a row from the list loads the entry
    // client-side (`history.pushState`, no reload) — without it, editors who
    // lack `user:read` only ever see “User <id8>…”.
    const authorNames = await resolveAuthorNames(entries, cms, tenantId, typedUser);

    // Status facets for filter chips — streamed so the list paints without
    // waiting for the 5 × crud.count chain. Soft-fail is preserved: the
    // promise resolves to {} on any error and never rejects, so consumers can
    // {#await} it unconditionally. No rethrow here on purpose — rethrowing an
    // HttpError would reject the stream and take the whole page down.
    const statusFacets: Promise<StatusFacetCounts> = (
      listResult.facets
        ? Promise.resolve(listResult.facets)
        : cms.collections.getStatusFacets(currentCollection, {
            tenantId,
            totalItems: pagination?.totalItems,
            filter: listQuery.filter,
            search: listQuery.search,
            orGroups: listQuery.orGroups,
            user: typedUser,
            roles: locals.roles,
          })
    ).catch((err: unknown): StatusFacetCounts => {
      logger.debug("Status facets unavailable — chips render without counts", {
        error: err instanceof Error ? err.message : "unknown error",
        collection,
      });
      return {};
    });

    // In-process list metrics (SSR snapshot for ?debug=table badge)
    const listMetrics = summarizeListQueryMetrics("CollectionsNamespace.find");

    // =================================================================
    // 5. PREPARE FINAL RESPONSE
    // =================================================================

    const returnData = {
      // No `user` key on purpose: SvelteKit merges page data over layout data, so
      // returning a slim user here shadowed `(app)`'s full snapshot (firstName /
      // lastName / isAdmin / preferences) and the admin shell lost fields on this
      // route. The layout owns `user` (same rule as config/access-management).
      isAdmin: locals.isAdmin,
      hasManageUsersPermission: locals.hasManageUsersPermission,
      canCreate:
        locals.isAdmin === true ||
        hasPermissionWithRoles(typedUser, "collections:create", locals.roles ?? []) ||
        hasPermissionWithRoles(typedUser, "collections:write", locals.roles ?? []),
      roles: locals.roles,
      siteName: getPublicSettingSync("SITE_NAME") || "SveltyCMS",
      contentLanguage,
      collectionSchema,
      entries,
      authorNames,
      pagination,
      revisions,
      // null = no draft to resume / drafts lane not mounted yet (see
      // @utils/entry-drafts.server). The editor shows the banner only for a
      // payload it can apply to the form it is about to open.
      draftResume,
      readOnly: effectiveReadOnly,
      lockedUnderReview: isLockedUnderReview,
      reviewStateLabel: currentWorkflowState?.label ?? null,
      // ENTRY-13: fields the actor may read but not write stay visible (their
      // stored value is part of the record) and render disabled. Computed from
      // the same predicate the write guard enforces, so UI and server agree.
      fieldWriteDenied: explainFieldPermissions(collectionSchema?.fields ?? [], typedUser)
        .filter((decision) => !decision.write)
        .map((decision) => decision.path),
      statusFacets,
      listMetrics,
    };

    return returnData;
  } catch (err) {
    rethrow(err);

    logger.error("Error loading collection page", {
      error: err,
      collection,
      language,
      url: url.pathname,
    });
    throw err;
  }
};
