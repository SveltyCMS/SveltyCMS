/**
 * @file src/utils/media/media-storage-cleanup.ts
 * @description Remove a deleted media row's whole storage folder.
 *
 * A media hash directory is `{tenant}/{hash}/` and holds the original plus every
 * generated size (`original/`, `thumbnail/`, configured ladder folders and the
 * `variants/` cache). Deleting only the row left all of it on disk and still
 * served by `/files/**` with the immutable one-year cache.
 *
 * ### Features:
 * - One directory removal per unreferenced hash (local `fs.rm`, S3 prefix delete)
 * - Explicit legacy paths are removed even when the folder call fails
 * - Failures are returned and logged — never silently swallowed
 */

import { logger } from "@src/utils/logger";
import { getStorageAdapter } from "./storage-adapters";

export interface MediaStorageRemovalResult {
  /** Storage paths that were removed successfully. */
  removed: string[];
  /** `path: reason` entries for removals that failed. */
  failed: string[];
}

export interface MediaStorageRemovalOptions {
  hash: string;
  tenantId?: string | null;
  /**
   * Additional legacy paths to unlink (e.g. a stored `path` that predates the
   * `{tenant}/{hash}/original/` layout). `/files/` prefixes and absolute URLs
   * are normalised to storage-relative paths.
   */
  extraPaths?: readonly (string | null | undefined)[];
}

/** Turn a stored URL/path into a storage-relative path. */
function toStorageRelPath(value: string): string {
  let rel = value.trim();
  if (!rel) return "";
  if (/^https?:\/\//i.test(rel)) {
    try {
      rel = new URL(rel).pathname;
    } catch {
      return "";
    }
  }
  return rel.replace(/^\/files\//, "").replace(/^\/+/, "");
}

function tenantSegment(tenantId?: string | null): string {
  return tenantId && tenantId !== "global" ? String(tenantId) : "global";
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Delete the folder that owns `hash` for this tenant, then any explicit legacy
 * paths. Never throws: the DB row is already gone, so a storage failure is
 * logged and reported for a retry/cleanup job instead of failing the request.
 */
export async function deleteMediaStorageFolders(
  options: MediaStorageRemovalOptions,
): Promise<MediaStorageRemovalResult> {
  const result: MediaStorageRemovalResult = { removed: [], failed: [] };
  const adapter = getStorageAdapter();
  const folder = `${tenantSegment(options.tenantId)}/${options.hash}`;

  if (typeof adapter.removeDirectory === "function") {
    try {
      await adapter.removeDirectory(folder);
      result.removed.push(folder);
    } catch (err: unknown) {
      const reason = errorMessage(err);
      result.failed.push(`${folder}: ${reason}`);
      logger.warn("[MediaStorageCleanup] Folder removal failed", { folder, error: reason });
    }
  } else {
    result.failed.push(`${folder}: storage adapter has no removeDirectory`);
    logger.warn("[MediaStorageCleanup] Storage adapter cannot remove a folder", { folder });
  }

  const seen = new Set<string>();
  for (const raw of options.extraPaths ?? []) {
    if (!raw) continue;
    const rel = toStorageRelPath(raw);
    // The folder removal already covers everything under `{tenant}/{hash}/`.
    if (!rel || rel === folder || rel.startsWith(`${folder}/`) || seen.has(rel)) continue;
    seen.add(rel);
    try {
      await adapter.remove(rel);
      result.removed.push(rel);
    } catch (err: unknown) {
      const reason = errorMessage(err);
      result.failed.push(`${rel}: ${reason}`);
      logger.warn("[MediaStorageCleanup] File removal failed", { path: rel, error: reason });
    }
  }

  return result;
}
