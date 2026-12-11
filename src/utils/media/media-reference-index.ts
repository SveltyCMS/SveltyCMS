/**
 * @file src/utils/media/media-reference-index.ts
 * @description
 * Lightweight in-memory reverse-index that maps media IDs/paths to the
 * collection entries that reference them.  Replaces the O(n × entries)
 * full-scan in `getMediaReferences()` with O(1) indexed lookups.
 *
 * ### Design
 * - The index lives in a `Map<string, MediaReference[]>` keyed by media
 *   identifier (hash, path, or URL fragment).
 * - On first query it triggers a **full rebuild** by scanning every
 *   entry in every collection.  Subsequent queries are O(1) reads.
 * - `isBuilt` tracks whether a rebuild has completed — empty results for
 *   an unknown mediaId must NOT re-trigger a full scan (that OOM'd
 *   integration tests on DELETE of nonexistent IDs).
 * - Circular object graphs are guarded with a WeakSet during scan.
 *
 * ### Features:
 * - Bulk `rebuild()` from entry arrays
 * - Atomic `setReferences()` for incremental hook updates
 * - `hasPublishedReferences()` for fast protection checks
 * - `isBuilt` / `markBuilt()` for stable empty lookups
 */

export interface MediaReference {
  mediaId: string;
  mediaPath: string;
  collectionId: string;
  collectionName: string;
  entryId: string;
  fieldPath: string;
  fieldName?: string;
  entryName?: string;
}

/** `/files/...` URLs inside plain text or rich-text HTML (stop at markup delimiters). */
const MEDIA_URL_PATTERN = /\/files\/[^\s"'<>()?#]+/g;

/** Turn a stored URL/path into a storage-relative path (no `/files/`, no query). */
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
  rel = rel.split(/[?#]/, 1)[0] ?? "";
  return rel.replace(/^\/files\//, "").replace(/^\/+/, "");
}

/** Extract every `/files/...` URL embedded in a string (plain text or HTML). */
export function extractMediaUrls(value: string): string[] {
  if (!value.includes("/files/")) return [];
  const matches = value.match(MEDIA_URL_PATTERN);
  return matches ? [...new Set(matches)] : [];
}

/**
 * Keys one URL can be referenced under: the public URL, the storage-relative
 * path and the content-hash path segment (`{tenant}/{hash}/original/...`).
 */
function keysForUrl(url: string): string[] {
  const keys = new Set<string>();
  const rel = toStorageRelPath(url);
  if (!rel) return [url];
  keys.add(rel);
  keys.add(`/files/${rel}`);
  const segments = rel.split("/");
  // `{tenant}/{hash}/original/x` → hash; legacy `{hash}/original/x` → hash.
  const hash = segments[1] === "original" ? segments[0] : segments[1];
  if (hash && hash.length >= 8) keys.add(hash);
  return [...keys];
}

/**
 * Every key a media record can be looked up by. Rich-text stores the file URL,
 * normal media fields store the record id — both must resolve to the same rows.
 */
export function mediaReferenceLookupKeys(record: {
  _id?: unknown;
  hash?: unknown;
  path?: unknown;
  url?: unknown;
}): string[] {
  const keys = new Set<string>();
  if (record._id != null && String(record._id)) keys.add(String(record._id));
  if (record.hash != null && String(record.hash)) keys.add(String(record.hash));
  for (const candidate of [record.path, record.url]) {
    if (typeof candidate !== "string" || !candidate) continue;
    const rel = toStorageRelPath(candidate);
    if (!rel) continue;
    keys.add(rel);
    keys.add(`/files/${rel}`);
  }
  return [...keys];
}

export class MediaReferenceIndex {
  private references = new Map<string, MediaReference[]>();
  /** True after a successful rebuild() or explicit markBuilt(). */
  private built = false;

  /** Whether a full rebuild has been performed for this index lifetime. */
  isBuilt(): boolean {
    return this.built;
  }

  /** Mark index ready without scanning (e.g. empty install). */
  markBuilt(): void {
    this.built = true;
  }

  /** Replace all references for a given mediaId atomically. */
  setReferences(mediaId: string, refs: MediaReference[]): void {
    this.references.set(mediaId, refs);
  }

  /** Get all references for a mediaId (O(1) after index is built). */
  getReferences(mediaId: string): MediaReference[] {
    return this.references.get(mediaId) ?? [];
  }

  /**
   * Union references across several keys (an id plus its hash/path/url aliases).
   * One reference per `entryId + fieldPath`, so the same entry/field is not
   * reported once per alias and an HTML value that embeds the same URL twice is
   * still reported once.
   */
  getReferencesByKeys(keys: Iterable<string>): MediaReference[] {
    const seen = new Set<string>();
    const out: MediaReference[] = [];
    for (const key of keys) {
      for (const ref of this.references.get(key) ?? []) {
        const identity = `${ref.entryId}\u0000${ref.fieldPath}`;
        if (seen.has(identity)) continue;
        seen.add(identity);
        out.push(ref);
      }
    }
    return out;
  }

  /** Check if media is referenced by any published content. */
  hasPublishedReferences(mediaId: string, checkStatus: (entryId: string) => boolean): boolean {
    const refs = this.getReferences(mediaId);
    return refs.some((r) => checkStatus(r.entryId));
  }

  /**
   * One pass over a gallery page of ids — O(n) map lookups after rebuild,
   * instead of N `getPublishedReferences()` calls that can stampede rebuild.
   */
  collectPublishedIds(
    mediaIds: Iterable<string>,
    checkStatus: (entryId: string) => boolean,
  ): string[] {
    const out: string[] = [];
    for (const id of mediaIds) {
      if (id && this.hasPublishedReferences(id, checkStatus)) out.push(id);
    }
    return out;
  }

  /**
   * Rebuild the entire index from a full scan of all collection entries.
   * Call this on first access or after a cache invalidation.
   */
  rebuild(
    entries: Array<{
      collectionId: string;
      collectionName: string;
      entryId: string;
      data: Record<string, unknown>;
      status?: string;
    }>,
  ): void {
    this.references.clear();
    for (const entry of entries) {
      // fieldPath starts empty — do NOT pass entry.status as fieldPath
      this.scanEntry(
        entry.collectionId,
        entry.collectionName,
        entry.entryId,
        entry.data,
        "",
        new WeakSet(),
      );
    }
    this.built = true;
  }

  /**
   * Recursively scan an entry data blob looking for media references.
   */
  private scanEntry(
    collectionId: string,
    collectionName: string,
    entryId: string,
    data: unknown,
    fieldPath = "",
    seen: WeakSet<object> = new WeakSet(),
  ): void {
    if (typeof data !== "object" || data === null) return;

    if (seen.has(data as object)) return;
    seen.add(data as object);

    if (Array.isArray(data)) {
      data.forEach((item, i) =>
        this.scanEntry(collectionId, collectionName, entryId, item, `${fieldPath}[${i}]`, seen),
      );
      return;
    }

    for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
      const fullPath = fieldPath ? `${fieldPath}.${key}` : key;

      if (typeof value === "string") {
        const urls = extractMediaUrls(value);
        if (urls.length > 0) {
          // Rich text (or a link list) embeds file URLs. Index every extracted URL
          // under its public path, storage path and hash instead of the whole HTML
          // document, which no lookup key could ever equal.
          for (const url of urls) {
            this.addReference(keysForUrl(url), collectionId, collectionName, entryId, fullPath);
          }
          continue;
        }
        if (this.looksLikeMediaPath(value)) {
          this.addReference([value], collectionId, collectionName, entryId, fullPath);
        }
        continue;
      }

      if (typeof value === "object" && value !== null) {
        this.scanEntry(collectionId, collectionName, entryId, value, fullPath, seen);
      }
    }
  }

  /** Index one reference under each of its aliases, deduped per field. */
  private addReference(
    keys: string[],
    collectionId: string,
    collectionName: string,
    entryId: string,
    fieldPath: string,
  ): void {
    for (const key of keys) {
      if (!key) continue;
      const refs = this.references.get(key) ?? [];
      if (
        refs.some(
          (ref) => ref.entryId === entryId && ref.fieldPath === fieldPath && ref.mediaPath === key,
        )
      ) {
        continue;
      }
      refs.push({
        mediaId: key,
        mediaPath: key,
        collectionId,
        collectionName,
        entryId,
        fieldPath,
      });
      this.references.set(key, refs);
    }
  }

  /**
   * Heuristic to detect whether a string value is a media reference.
   * Matches known storage paths, file-serving routes, or bare hex hashes.
   */
  private looksLikeMediaPath(value: string): boolean {
    return (
      value.includes("/original/") || value.includes("/files/") || /^[a-f0-9]{32,}$/.test(value)
    );
  }

  /** Drop the entire index (e.g. before a full rebuild). */
  clear(): void {
    this.references.clear();
    this.built = false;
  }
}
