/**
 * @file src/routes/(app)/mediagallery/+page.server.ts
 * @description Server-side logic for the media gallery page.
 *
 * This module handles:
 * - Fetching media files from various collections (images, documents, audio, video)
 * - Fetching virtual folders
 * - File upload processing for different media types
 * - Error handling and logging
 *
 * The load function prepares data for the media gallery, including user information,
 * a list of all media files, and virtual folders. The actions object defines the
 * server-side logic for handling file uploads.
 *
 * ### Security
 * - Mutations require media:write (action-level — not only page load)
 * - Remote URLs go through saveRemoteMediaUrls → MediaService.saveRemoteMedia
 *   (validateEgressUrl + safeFetch egress-guard SSRF defense, re-checked per
 *   redirect hop)
 */

import type { DatabaseId } from "@root/src/content/types";

const loadCacheServiceModule = /* @__PURE__ */ lazyModule(
  () => import("@src/databases/cache/cache-service"),
);

// Utils
import type { MediaItem, SystemVirtualFolder } from "@root/src/databases/db-interface";
import type { MediaAccess } from "@root/src/utils/media/media-values";
// Auth
import { dbAdapter } from "@src/databases/db";
import {
  allowMediaSortDirection,
  allowMediaSortField,
} from "@src/services/sdk/namespaces/media-namespace";
import { cacheService } from "@src/databases/cache/cache-service";
import { isAdmin } from "@src/databases/auth/constants";
import { error, isHttpError, isRedirect } from "@sveltejs/kit";
import { getAuthenticatedUser, requirePagePermission } from "@utils/page-guards.server";
// System Logger
import { type LoggableValue, logger } from "@utils/logger";
import { getImageSizes, moveMediaToTrash } from "@utils/media/media-storage.server";
import { resolveMediaPublicPath } from "@utils/media/media-utils";
import type { Actions, PageServerLoad } from "./$types";
import { matchesJsonPathFilter } from "@utils/json-path-filter";
import {
  readMediaStructuredFilters,
  type MediaStructuredFilters,
} from "@utils/media/media-query-filters";
import { toGalleryListItem } from "./gallery-list-item";
import { syncQueryHash } from "@src/services/sdk/namespaces/collections/read-pipeline";
import { CacheCategory } from "@src/databases/cache/types";
import { lazyModule } from "@utils/lazy-module";

/**
 * One server page of gallery rows. The grid/table reveal more via `?page=`;
 * `total` is the adapter's COUNT, so the UI can say "100 of 2,431" instead of
 * pretending the first slice is the whole folder.
 */
const GALLERY_PAGE_SIZE = 100;
/** Absurd `?page=` values would otherwise become a huge OFFSET scan. */
const MAX_GALLERY_PAGE = 10_000;

interface GalleryPage {
  items: Record<string, unknown>[];
  page: number;
  pageSize: number;
  total: number;
  hasNextPage: boolean;
  hasPreviousPage: boolean;
  error?: string | null;
}

function parseGalleryPage(raw: string | null): number {
  const parsed = Number.parseInt(raw ?? "", 10);
  if (!Number.isFinite(parsed) || parsed < 1) return 1;
  return Math.min(parsed, MAX_GALLERY_PAGE);
}

/** One-line debug summary of the structured filters (never logs the raw URL). */
function describeMediaFilters(filters: MediaStructuredFilters): string {
  const parts: string[] = [];
  if (filters.mimeTypes?.length) parts.push(`mime: ${filters.mimeTypes.join(",")}`);
  if (filters.minSize !== undefined) parts.push(`minSize: ${filters.minSize}`);
  if (filters.maxSize !== undefined) parts.push(`maxSize: ${filters.maxSize}`);
  if (filters.minWidth !== undefined) parts.push(`minWidth: ${filters.minWidth}`);
  if (filters.maxWidth !== undefined) parts.push(`maxWidth: ${filters.maxWidth}`);
  if (filters.minHeight !== undefined) parts.push(`minHeight: ${filters.minHeight}`);
  if (filters.maxHeight !== undefined) parts.push(`maxHeight: ${filters.maxHeight}`);
  return parts.length > 0 ? `, ${parts.join(", ")}` : "";
}

export const load: PageServerLoad = async ({ locals, url }) => {
  // Add url parameter
  if (!dbAdapter) {
    logger.error("Database adapter is not initialized");
    throw error(500, "Internal Server Error");
  }

  try {
    const user = getAuthenticatedUser(locals);
    const isAdminUser = locals.isAdmin === true || isAdmin(user);
    // Admin early-return in handleAuthorization can leave locals.roles undefined — never
    // call Object.values on undefined (that 500s the whole media gallery).
    const tenantRoles = (locals.roles ?? []) as Array<{ permissions?: string[] }>;

    // Check if user has permission to access media gallery
    const hasMediaPermission =
      isAdminUser ||
      tenantRoles.some(
        (role) =>
          (role.permissions || []).includes("media:read") ||
          (role.permissions || []).includes("media:write"),
      );

    if (!hasMediaPermission) {
      logger.warn(`User ${user._id} does not have permission to access media gallery`);
      throw error(403, "Insufficient permissions to access media gallery");
    }

    const folderId = url.searchParams.get("folderId"); // Get folderId from URL
    const recursive = url.searchParams.get("recursive") === "true";
    // 1-based server page — the gallery used to hardcode page 1 and silently
    // drop every asset past the first 100.
    const mediaPage = parseGalleryPage(url.searchParams.get("page"));
    // Server-side search filter (?q= or ?search=)
    const searchQuery = (url.searchParams.get("q") || url.searchParams.get("search") || "")
      .trim()
      .slice(0, 100);
    // Server-side JSON path filter (shareable via URL; same syntax as client filter)
    const jsonPath = (url.searchParams.get("jsonPath") || url.searchParams.get("jsonpath") || "")
      .trim()
      .slice(0, 500);
    // Server-side advanced-search filters (size / dimensions / MIME). Parsed with
    // the shared validator, so `?minSize=abc` or an inverted range is ignored
    // here instead of reaching the query builder.
    const mediaFilters = readMediaStructuredFilters(url.searchParams);
    const filterLog = describeMediaFilters(mediaFilters);
    logger.debug(
      `Loading media gallery for folderId: ${folderId || "root"} (recursive: ${recursive}${searchQuery ? `, search: "${searchQuery}"` : ""}${jsonPath ? `, jsonPath` : ""}${filterLog})`,
    );

    // 🚀 Fetch virtual folders with SWR (5 min fresh, 30 min stale)
    // Soft-fail: empty tree is preferable to a 500 on the whole gallery.
    // 🔐 Explicit tenant scope: this load uses the raw module adapter (no request
    // binding), so an omitted tenantId fails closed under MULTI_TENANT. `null` is
    // the documented global scope for the global administrator.
    const tenantId = (locals.tenantId ?? null) as DatabaseId | null;
    const vfCacheKey = `mediagallery:virtualFolders:${locals.tenantId || "global"}`;

    // 🚀 The folder tree and the media listing are independent reads — run them
    // together instead of paying both round-trips back to back. Each branch keeps
    // its own soft-fail (an empty tree/list beats a 500 on the whole gallery).
    const [virtualFolders, mediaResultPage] = await Promise.all([
      (async (): Promise<SystemVirtualFolder[]> => {
        try {
          const cached = await cacheService.getOrSetSWR<SystemVirtualFolder[]>(
            vfCacheKey,
            async () => {
              const result = await dbAdapter.system.virtualFolder.getAll({ tenantId });
              if (!result.success) {
                logger.warn("Virtual folder fetch failed — returning empty list");
                return [];
              }
              return Array.isArray(result.data) ? result.data : [];
            },
            300_000, // Fresh: 5 min
            1_800_000, // Stale: 30 min (serve stale while refreshing)
            tenantId, // Scope invalidation/tags to the tenant, not just the key
          );
          return cached ?? [];
        } catch (vfErr) {
          logger.warn(
            `Virtual folder load failed (non-fatal): ${vfErr instanceof Error ? vfErr.message : String(vfErr)}`,
          );
          return [];
        }
      })(),
      (async (): Promise<GalleryPage> => {
        const emptyPage: GalleryPage = {
          items: [],
          page: mediaPage,
          pageSize: GALLERY_PAGE_SIZE,
          total: 0,
          hasNextPage: false,
          hasPreviousPage: false,
          error: null,
        };
        const failedPage = (message: string): GalleryPage => ({
          ...emptyPage,
          error: message,
        });
        // Use db-agnostic adapter method to fetch media (soft-fail: inline Retry card > 500)
        try {
          const getByFolder = dbAdapter.media?.files?.getByFolder;
          if (typeof getByFolder !== "function") {
            logger.warn("media.files.getByFolder is unavailable — returning empty media list");
            return failedPage("Media storage is temporarily unavailable. Please try again.");
          }
          const mediaResult = await getByFolder(folderId as DatabaseId | undefined, {
            pageSize: GALLERY_PAGE_SIZE,
            page: mediaPage,
            sortField: allowMediaSortField(url.searchParams.get("sort")),
            sortDirection: allowMediaSortDirection(url.searchParams.get("dir")),
            recursive,
            user, // Pass user for ownership filtering
            tenantId, // Explicit scope (raw adapter — see note above)
            ...(searchQuery ? { search: searchQuery } : {}),
            // Structured advanced-search filters: applied by the adapter before
            // LIMIT/COUNT, so they cover the whole library, not this page.
            ...mediaFilters,
            // Push metadata.* clauses into SQLite JSON1 / PG jsonb / Mongo when possible
            ...(jsonPath ? { jsonPath } : {}),
          });
          if (!mediaResult?.success || !mediaResult.data) {
            return failedPage("Could not load media assets for this folder. Please try again.");
          }
          const { items, total, hasNextPage, hasPreviousPage } = mediaResult.data;
          const pageItems = (items as unknown as Record<string, unknown>[]) || [];
          return {
            items: pageItems,
            page: mediaPage,
            pageSize: GALLERY_PAGE_SIZE,
            total: typeof total === "number" ? total : pageItems.length,
            hasNextPage: hasNextPage === true,
            hasPreviousPage: hasPreviousPage === true,
            error: null,
          };
        } catch (mediaErr) {
          logger.warn(
            `Media getByFolder failed (non-fatal): ${mediaErr instanceof Error ? mediaErr.message : String(mediaErr)}`,
          );
          return failedPage("Could not load media assets for this folder. Please try again.");
        }
      })(),
    ]);

    const allMediaResults = mediaResultPage.items;

    // Determine current folder (id compare without a JSON round-trip per folder)
    const currentFolder = folderId
      ? virtualFolders.find((f) => String(f?._id ?? "") === folderId) || null
      : null;
    logger.trace("Current folder determined:", currentFolder);

    logger.debug(
      `Fetched ${allMediaResults.length} items (page ${mediaResultPage.page}, total ${mediaResultPage.total}) folder ${folderId || "root"}`,
    );

    if (allMediaResults.length === 0) {
      logger.debug("No media items found");
    }

    // Optional server-side JSON path filter — must run on the RAW adapter rows,
    // NOT the mapped gallery items: toGalleryListItem → slimMetadata strips
    // arbitrary metadata fields (camera, iso, … are not in META_KEEP), so a
    // second pass over the slimmed shape would drop every row even when the DB
    // query already matched it via json_extract (media-jsonpath regression).
    let filteredSource = allMediaResults;
    if (jsonPath) {
      filteredSource = allMediaResults.filter((item) => matchesJsonPathFilter(item, jsonPath));
      logger.debug(
        `JSON path filter "${jsonPath}" reduced media ${allMediaResults.length} → ${filteredSource.length}`,
      );
    }

    const processedMedia = filteredSource
      .map((item) => {
        if (!item) return null;
        const mediaItem = item as unknown as MediaItem;
        const publicUrl = resolveMediaPublicPath(mediaItem);
        const row = toGalleryListItem({
          ...mediaItem,
          url: publicUrl,
          _id: mediaItem._id,
        } as unknown as Record<string, unknown>);
        if (!row) {
          logger.warn("Skipping invalid media item", {
            reason: "Missing required fields or invalid types",
          });
        }
        return row;
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);

    logger.debug(`Fetched ${processedMedia.length} media items for folder ${folderId || "root"}`);
    logger.debug(`Fetched ${virtualFolders.length} total virtual folders`);

    // 🚀 Check which media items are referenced by published content via short-lived SWR cache
    // Uses syncQueryHash over all IDs so changes anywhere in the 100-item page update correctly.
    let publishedMediaIds: string[] = [];
    try {
      const tenantKey = locals.tenantId || "global";
      const mediaIdList = processedMedia.map((item) => String(item._id));
      if (mediaIdList.length > 0) {
        const { MediaService } = await import("@src/utils/media/media-service.server");
        const mediaService = new MediaService(dbAdapter);
        const refCacheKey = `mediagallery:pubrefs:${tenantKey}:${syncQueryHash(mediaIdList.join(","))}`;
        const cachedRefs = await cacheService.getOrSetSWR<string[]>(
          refCacheKey,
          () =>
            mediaService.getPublishedReferencedIds(
              mediaIdList,
              (locals.tenantId as DatabaseId | null) ?? null,
            ),
          60_000, // 1 min fresh
          300_000, // 5 min stale
          locals.tenantId,
          CacheCategory.MEDIA,
        );
        publishedMediaIds = cachedRefs ?? [];
      }
      logger.debug(`Found ${publishedMediaIds.length} media items referenced by published content`);
    } catch (refErr) {
      logger.warn(
        `Published-content reference scan failed (non-fatal): ${refErr instanceof Error ? refErr.message : String(refErr)}`,
      );
    }

    // Safe payload: processedMedia is already converted to slim GalleryListItem by toGalleryListItem,
    // and virtualFolders are already fully validated SystemVirtualFolder objects.
    return {
      media: processedMedia,
      systemVirtualFolders: virtualFolders as SystemVirtualFolder[],
      currentFolder: currentFolder as SystemVirtualFolder | null,
      publishedMediaIds,
      /** Echo server-applied JSON path filter for client sync / shareable URLs */
      jsonPathFilter: jsonPath || "",
      /** Echo the normalized structured filters so the modal reopens on them */
      mediaFilters,
      /** Server pagination — `total` is the folder count, not the rendered slice */
      mediaPagination: {
        page: mediaResultPage.page,
        pageSize: mediaResultPage.pageSize,
        total: mediaResultPage.total,
        hasNextPage: mediaResultPage.hasNextPage,
        hasPreviousPage: mediaResultPage.hasPreviousPage,
      },
      /** Non-fatal media fetch error — surfaced inline with a Retry control */
      mediaLoadError: mediaResultPage.error ?? null,
    };
  } catch (err) {
    if (isRedirect(err) || isHttpError(err)) {
      throw err;
    }
    const message = `Error in media gallery load function: ${err instanceof Error ? err.message : String(err)}`;
    logger.error(message);
    throw error(500, message);
  }
};

export const actions: Actions = {
  // Upload action for file upload
  upload: async ({ request, locals }) => {
    if (!dbAdapter) {
      logger.error("Database adapter is not initialized");
      throw error(500, "Internal Server Error");
    }

    try {
      // 🛡️ Action-level RBAC (load gates UI only — never rely on load for mutations)
      const user = getAuthenticatedUser(locals);
      requirePagePermission(locals, "media:write", "Insufficient permissions to upload media");

      const formData = await request.formData();
      const files = formData.getAll("files");
      const folder = (formData.get("folder") as string) || "global";
      const { MediaService } = await import("@src/utils/media/media-service.server");
      const mediaService = new MediaService(dbAdapter);
      const access: MediaAccess = "public";

      // 🚀 Parallelize independent file uploads (N× speedup for multi-file uploads)
      const _results = await Promise.allSettled(
        files
          .filter((f): f is File => f instanceof File)
          .map(async (file) => {
            const result = await mediaService.saveMedia(
              file,
              user._id as any,
              access,
              (locals.tenantId as DatabaseId | null) ?? null,
              folder, // _basePath — target virtual folder; "global" keeps root
            );
            if (!result.success) {
              throw new Error(result.message || "Failed to save media file");
            }
            logger.debug(`File uploaded successfully to ${folder}: ${file.name}`);
          }),
      );

      // Check for failures
      const firstFailure = _results.find((r) => r.status === "rejected");
      if (firstFailure && firstFailure.status === "rejected") {
        const err = firstFailure.reason;
        const errorMessage = err instanceof Error ? err.message : String(err);
        if (errorMessage.includes("duplicate")) {
          throw new Error(errorMessage);
        }
        throw new Error(errorMessage);
      }

      // Invalidate the media list caches so API consumers see the new rows
      // immediately (the delete action already does this; uploads were missing it).
      try {
        const { cacheService } = await loadCacheServiceModule();
        await cacheService.invalidateByCategory("media" as any, locals.tenantId);
      } catch {
        // Non-critical: cache invalidation best-effort
      }

      return { success: true };
    } catch (err) {
      // Preserve 401/403 from getAuthenticatedUser / requirePagePermission
      if (isHttpError(err) || isRedirect(err)) throw err;
      let userMessage = "Error uploading file";
      if (err instanceof Error) {
        if (err.message.includes("duplicate")) {
          userMessage = err.message;
        } else if (err.message.includes("invalid file type")) {
          userMessage = "Unsupported file type";
        } else {
          userMessage = err.message;
        }
      }
      logger.error(`Error during file upload: ${err instanceof Error ? err.message : String(err)}`);
      throw error(400, userMessage);
    }
  },

  // Action to delete a media file
  deleteMedia: async ({ request, locals }) => {
    try {
      requirePagePermission(locals, "media:delete", "Insufficient permissions to delete media");

      const formData = await request.formData();
      const imageDataStr = formData.get("imageData");

      logger.debug("Delete request received, imageDataStr:", imageDataStr);

      if (!imageDataStr || typeof imageDataStr !== "string") {
        logger.error("Invalid image data received - not a string");
        throw error(400, "Invalid image data received");
      }

      // Trust boundary: the body carries the row id only. Paths and thumbnails are
      // read from the stored record below — a caller holding media:delete could
      // otherwise pair a legitimate id with a crafted path and move any file under
      // mediaFolder to trash.
      let image: { _id?: string };
      try {
        image = JSON.parse(imageDataStr) as { _id?: string };
      } catch {
        logger.error("Invalid image data received - malformed JSON");
        throw error(400, "Invalid image data received");
      }
      logger.debug("Delete request parsed for image:", image?._id);

      if (!image?._id) {
        logger.error("Invalid image data received - no _id");
        throw error(400, "Invalid image data received");
      }

      if (!dbAdapter) {
        logger.error("Database adapter is not initialized.");
        throw error(500, "Internal Server Error");
      }

      // 🔒 Resolve the row from the database by id; never trust paths from the request.
      // Tenant scope lives in the OPTIONS bag — the adapter contract is
      // `crud.findOne(collection, query, options)`. Passing `tenantId` inside the
      // filter matched no row on the real adapter and made every gallery delete 404
      // (caught by the E2E media shard, 2 Dec 2026).
      const tenantId = (locals.tenantId as DatabaseId | null) ?? null;
      const activeDb = (locals.dbAdapter ?? dbAdapter) as typeof dbAdapter;
      const storedResult = await activeDb.crud.findOne<MediaItem>(
        "media",
        // The id arrives as a plain string from the request; the filter is branded.
        { _id: image._id as DatabaseId },
        { tenantId },
      );
      const stored = storedResult.success ? storedResult.data : null;
      if (!stored) {
        logger.warn("Delete requested for a media item that does not exist:", image._id);
        throw error(404, "Media item not found");
      }

      // Move files to trash before deleting from database
      // Explicitly delete from ALL size folders to ensure complete cleanup
      try {
        const sanitizePath = (p: string) => {
          if (!p) {
            return "";
          }
          let clean = p;
          // Remove web prefixes
          clean = clean.replace(/^\/files\//, "").replace(/^files\//, "");
          // Remove storage root prefix if present
          clean = clean.replace(/^mediaFolder\//, "");
          // Ensure no leading slashes
          return clean.replace(/^\/+/, "");
        };

        // Extract base path and filename from the stored path
        // Path format: "global/original/filename-hash.ext"
        // `path` is the canonical storage location; legacy rows may only carry `url`.
        const targetPath = stored.path || (stored as unknown as { url?: string }).url;
        if (targetPath) {
          const cleanPath = sanitizePath(targetPath);
          // Parse the path to extract components
          const pathParts = cleanPath.split("/");

          if (pathParts.length >= 3) {
            // Format: basePath/sizeFolder/filename
            const basePath = pathParts[0]; // e.g., "global"
            const fileName = pathParts.at(-1); // e.g., "image-hash.ext"

            // Get configured sizes dynamically + ensure standard folders
            const configuredSizes = getImageSizes();
            const standardFolders = ["original", "thumbnail"];
            const dynamicFolders = Object.keys(configuredSizes);
            const allSizes = [...new Set([...standardFolders, ...dynamicFolders])];

            logger.debug(
              `Deleting all variants for file: ${fileName} in ${basePath} - Sizes: ${allSizes.join(", ")}`,
            );

            await Promise.allSettled(
              allSizes.map(async (size) => {
                const sizePath = `${basePath}/${size}/${fileName}`;
                try {
                  await moveMediaToTrash(sizePath);
                  logger.debug(`Deleted ${size} variant:`, sizePath);
                } catch {
                  // File might not exist in this size folder - that's OK
                  logger.debug(`No ${size} variant found (or already deleted):`, sizePath);
                }
              }),
            );
          } else {
            // Fallback: just try to delete the exact path
            await moveMediaToTrash(cleanPath);
            logger.debug("File moved to trash (fallback):", cleanPath);
          }
        } else {
          logger.warn("No path or url found for file deletion:", image._id);
        }

        // Also delete any thumbnails explicitly listed (for backwards compatibility) in parallel
        if (stored.thumbnails && typeof stored.thumbnails === "object") {
          const thumbUrls = Object.values(stored.thumbnails as Record<string, { url?: string }>)
            .map((t) => (t?.url ? sanitizePath(t.url) : ""))
            .filter(Boolean);
          if (thumbUrls.length > 0) {
            await Promise.allSettled(
              thumbUrls.map((cleanThumbUrl) =>
                moveMediaToTrash(cleanThumbUrl)
                  .then(() => logger.debug("Additional thumbnail cleaned up:", cleanThumbUrl))
                  .catch(() => {
                    // Already deleted above or doesn't exist
                  }),
              ),
            );
          }
        }
      } catch (trashError) {
        logger.error("Error moving files to trash:", trashError);
        // Continue with database deletion even if trash move fails
      }

      // Use db-agnostic media adapter for deletion with tenant scoping
      logger.debug(`Deleting media item: ${image._id}`);

      // Explicit tenant scope: module-level dbAdapter has no request binding, so passing
      // `undefined` fails closed under MULTI_TENANT even for global-scope (`null`) admins.
      const result = await activeDb.media.files.delete(image._id.toString() as DatabaseId, {
        tenantId,
      });

      if (result.success) {
        logger.debug("Media item deleted successfully");
        // Invalidate media gallery cache after deletion
        try {
          const { cacheService } = await loadCacheServiceModule();
          await cacheService.invalidateByCategory("media" as any, locals.tenantId);
        } catch {
          // Non-critical: cache invalidation best-effort
        }
        return { success: true };
      }
      logger.error("Failed to delete image from database:", result);
      throw error(500, result.message || "Failed to delete image");
    } catch (err) {
      if (isHttpError(err) || isRedirect(err)) throw err;
      logger.error("Error in deleteMedia action:", err as LoggableValue);
      throw error(500, err instanceof Error ? err.message : "Internal Server Error");
    }
  },

  remoteUpload: async ({ request, locals }) => {
    if (!dbAdapter) {
      logger.error("Database adapter is not initialized");
      throw error(500, "Internal Server Error");
    }

    try {
      // 🛡️ Action-level RBAC — load media:read alone must not allow remote fetch/upload
      const user = getAuthenticatedUser(locals);
      requirePagePermission(locals, "media:write", "Insufficient permissions to upload media");

      const formData = await request.formData();
      const rawUrls = formData.get("remoteUrls");
      const parsedUrls: unknown = typeof rawUrls === "string" ? JSON.parse(rawUrls) : null;
      if (
        !Array.isArray(parsedUrls) ||
        parsedUrls.length === 0 ||
        !parsedUrls.every((u): u is string => typeof u === "string" && u.trim().length > 0)
      ) {
        throw error(400, "Invalid remoteUrls payload");
      }
      const remoteUrls = parsedUrls;
      const folder = (formData.get("folder") as string) || "global";
      const { saveRemoteMediaUrls } = await import("./save-remote-urls.server");
      const result = await saveRemoteMediaUrls({
        urls: remoteUrls,
        folder,
        userId: String(user._id),
        tenantId: (locals.tenantId as DatabaseId | null) ?? null,
      });
      if (!result.success) throw new Error(result.error || "No URLs provided");
      return { success: true };
    } catch (err) {
      // Preserve 403 from requirePagePermission / redirects from getAuthenticatedUser
      if (isHttpError(err) || isRedirect(err)) throw err;
      let userMessage = "Error uploading file";
      if (err instanceof Error) {
        userMessage = err.message;
      }
      logger.error(
        `Error during remote file upload: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw error(400, userMessage);
    }
  },
};
