/**
 * @file src/routes/(app)/dashboard/widgets/last5-media/media-list.ts
 * @description Normalizes the `/api/dashboard/last5media` payload for the widget.
 *
 * Features:
 * - stable `id` from the stored `_id` (or a deterministic index fallback)
 * - accepts both the raw array and an `{ items }` envelope
 * - type/size defaults so the template never dereferences undefined
 *
 * The media adapter returns `_id` (the stored primary key); the widget rendered
 * keyed rows by `id`, which is absent, so Svelte's keyed `{#each}` threw
 * `each_key_duplicate` for multiple files and the tile showed its load error.
 */

export interface MediaFile {
  id: string;
  name?: string;
  filename?: string;
  originalFilename?: string;
  type: string;
  size: number;
  url?: string;
  thumbnails?: Record<string, { url: string; width: number; height: number } | undefined>;
  thumbnailUrl?: string;
  mimeType?: string;
  createdAt?: string;
  modified?: string;
  createdBy?: string;
}

interface RawMediaFile extends Omit<MediaFile, "id" | "type" | "size"> {
  _id?: string;
  id?: string;
  type?: string;
  size?: number;
}

/**
 * Accepts the raw adapter rows (or `{ items }` for older envelopes) and always
 * yields a stable `id` per row, so keyed rendering never collapses to
 * duplicates.
 */
export function toMediaFiles(data: unknown): MediaFile[] {
  const rows = Array.isArray(data)
    ? data
    : data && typeof data === "object" && Array.isArray((data as { items?: unknown }).items)
      ? ((data as { items: unknown[] }).items as unknown[])
      : [];

  const files: MediaFile[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row || typeof row !== "object") continue;
    const raw = row as RawMediaFile;
    const id = typeof raw._id === "string" ? raw._id : typeof raw.id === "string" ? raw.id : "";
    files.push({
      ...raw,
      id: id || `media-${i}`,
      type:
        typeof raw.type === "string"
          ? raw.type
          : typeof raw.mimeType === "string"
            ? raw.mimeType
            : "",
      size: typeof raw.size === "number" ? raw.size : 0,
    });
  }
  return files;
}
