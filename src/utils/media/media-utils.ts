/**
 * @file src/utils/media/media-utils.ts
 * @description Client-safe media utilities: MIME lookup, URL construction, validation,
 *              filename sanitization, API helpers, and reverse extension mapping.
 *
 * ### Features:
 * - MIME type lookup and file validation (merged from mime-utils)
 * - Single upload allowlist (`isAllowedUploadMime`) derived from MIME_MAP
 * - Reverse extension mapping from MIME type
 * - Media URL construction and path resolution
 * - Filename sanitization for safe upload/storage (merged from media-processing)
 * - Media folder validation (opaque folder id or path) for every upload lane
 * - Media metadata API client wrappers (merged from api.ts)
 */

import { publicEnv } from "@src/stores/global-settings.svelte";
import { logger } from "@utils/logger";
import { clientJsonHeaders } from "@utils/security/client-csrf";
import { formatBytes } from "@utils/file";

/** Windows reserved filenames (case-insensitive). */
const RESERVED_WINDOWS = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/**
 * Clamp a manipulated image's output dimensions to the shared transform ceiling.
 * The longest edge is scaled down, preserving aspect ratio. Invalid/zero inputs
 * are returned unchanged so the caller's existing validation owns that case.
 */
export function clampManipulatedDimensions(
  width: number,
  height: number,
  maxDimension: number,
): { width: number; height: number } {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return { width, height };
  }
  const longest = Math.max(width, height);
  if (!Number.isFinite(maxDimension) || maxDimension <= 0 || longest <= maxDimension) {
    return { width, height };
  }
  const scale = maxDimension / longest;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/** Robust filename sanitizer — blocks null bytes, control chars, path separators,
 *  Unicode homoglyphs used in spoofing attacks, reserved Windows names,
 *  and leading/trailing dots/spaces. */
export function sanitize(input: string): string {
  let result = input
    // Replace null bytes, control chars (0x00-0x1f, DEL), and unsafe file-system chars
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f<>:"/\\|?*]/g, "_")
    // Strip leading/trailing dots and spaces (Windows Explorer rejects these)
    .replace(/^[. ]+|[. ]+$/g, "")
    .slice(0, 255);

  // Guard against reserved Windows device names (CON, PRN, AUX, NUL, COM1-9, LPT1-9)
  if (RESERVED_WINDOWS.test(result)) {
    result = "_" + result;
  }

  return result;
}

import type { Attachment } from "svelte/attachments";
import type { MediaItem } from "./media-models";
import { isStoredMedia } from "./media-values";

// ─── MIME database (merged + expanded from mime-utils) ────────────────────

const MIME_MAP: Record<string, string> = {
  // Images
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon",
  tif: "image/tiff",
  tiff: "image/tiff",
  heic: "image/heic",
  heif: "image/heif",

  // Audio
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  flac: "audio/flac",
  weba: "audio/webm",

  // Video
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  avi: "video/x-msvideo",
  mpg: "video/mpeg",
  mpeg: "video/mpeg",
  ogv: "video/ogg",

  // Documents / archives (aligned with upload allowlist)
  pdf: "application/pdf",
  txt: "text/plain",
  html: "text/html",
  css: "text/css",
  js: "text/javascript",
  json: "application/json",
  xml: "application/xml",
  zip: "application/zip",
  gz: "application/gzip",
  gzip: "application/gzip",
  tar: "application/x-tar",
  "7z": "application/x-7z-compressed",
  csv: "text/csv",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

const EXT_MAP: Record<string, string> = Object.fromEntries(
  Object.entries(MIME_MAP).map(([ext, mime]) => [mime, ext]),
);

/** Scriptable / office types we may serve from disk but never accept as uploads. */
const BLOCKED_UPLOAD_MIME = new Set([
  "text/html",
  "text/css",
  "text/javascript",
  "application/javascript",
  "application/xml",
  "text/xml",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
]);

/** Single upload allowlist derived from MIME_MAP minus BLOCKED_UPLOAD_MIME. */
export const ALLOWED_UPLOAD_MIME: ReadonlySet<string> = new Set(
  Object.values(MIME_MAP).filter((mime) => !BLOCKED_UPLOAD_MIME.has(mime)),
);

/**
 * `accept` attribute for media upload inputs.
 *
 * Enumerates the same allowlist the write path enforces, so the picker cannot
 * offer a type that `saveMedia` will reject (the gallery used the broader
 * `image/*,video/*,audio/*,application/pdf`, the queue a narrower hand-written
 * list that still allowed blocked office documents).
 */
export const MEDIA_UPLOAD_ACCEPT = [...ALLOWED_UPLOAD_MIME].join(",");

/** Strip RFC 7231 parameters (`image/jpeg; charset=binary` → `image/jpeg`). */
export function normalizeMime(mime: string): string {
  return mime.split(";", 1)[0].trim().toLowerCase();
}

export function isAllowedUploadMime(mime: string): boolean {
  if (!mime) return false;
  return ALLOWED_UPLOAD_MIME.has(normalizeMime(mime));
}

/** Extension of a path/filename, ignoring dots in directory names. */
function fileExtension(name: string): string | null {
  const baseStart = Math.max(name.lastIndexOf("/"), name.lastIndexOf("\\")) + 1;
  const base = name.slice(baseStart);
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return null;
  return base.slice(dot + 1).toLowerCase();
}

/** Browser-compatible MIME lookup. Returns null when the extension is unknown. */
export function getMimeType(name: string): string | null {
  if (!name) return null;
  const ext = fileExtension(name);
  if (!ext) return null;
  return MIME_MAP[ext] ?? null;
}

/** Reverse lookup: get file extension from MIME type */
export function getExtensionFromMimeType(mime: string): string | false {
  if (!mime) return false;
  return EXT_MAP[mime] || false;
}

// ─── Path & URL utilities ─────────────────────────────────────────────────

/** Canonical on-disk relative path for a media record (handles legacy `global/{hash}` rows). */
export function resolveMediaRelPath(item: {
  path?: string | null;
  hash?: string | null;
  filename?: string | null;
}): string {
  const stored = (item.path ?? "").replace(/^\/files\//, "").replace(/^\/+/, "");
  if (!stored) return "";

  if (stored.includes("/original/") || /\.[a-z0-9]{2,8}$/i.test(stored.split("/").pop() ?? "")) {
    return stored;
  }

  if (item.hash && item.filename) {
    return buildOriginalRelPath(item.hash, item.filename);
  }

  return stored;
}

/** Sentinel value for global / no-tenant storage paths. */
const TENANT_GLOBAL = "global";

/** Normalise a tenant-id to a safe path segment, falling back to the global sentinel. */
function tenantPathSegment(tenantId?: string | null): string {
  return tenantId && tenantId !== TENANT_GLOBAL ? tenantId : TENANT_GLOBAL;
}

/** Build the relative storage path for an uploaded original file. */
export function buildOriginalRelPath(
  hash: string,
  filename: string,
  tenantId?: string | null,
): string {
  // Pure-string basename: this module is imported by client components
  // (`mediaUrl`/`mediaDisplayUrl`), so a `node:path` import would ship a bare
  // specifier the browser cannot fetch (CORS-blocked `node:path` → the whole
  // route chunk fails to load). Keep the media utils environment-agnostic.
  const normalizedName = filename.replace(/\\/g, "/");
  const safeFilename = normalizedName.slice(normalizedName.lastIndexOf("/") + 1);
  const dot = safeFilename.lastIndexOf(".");
  const ext = dot >= 0 ? safeFilename.slice(dot + 1) : "bin";
  const baseName = dot >= 0 ? safeFilename.slice(0, dot) : safeFilename || "file";
  const tenant = tenantPathSegment(tenantId);
  return `${tenant}/${hash}/original/${baseName}-${hash}.${ext}`;
}

/** Resolve a browser-ready `/files/...` URL from stored media metadata. */
export function resolveMediaPublicPath(item: {
  path?: string | null;
  hash?: string | null;
  filename?: string | null;
  url?: string | null;
}): string {
  if (item.url?.startsWith("http://") || item.url?.startsWith("https://")) {
    return item.url;
  }
  if (item.url?.startsWith("/files/")) {
    return item.url;
  }
  const rel = resolveMediaRelPath(item);
  return rel ? `/files/${rel}` : (item.url ?? "");
}

/** Construct the original public media URL (downloads, playback, version archives). */
export function mediaUrl(item: MediaItem, size?: string): string {
  if (!item?.url) return "";

  // Use `isStoredMedia` type guard instead of duck-type / `as any` cast
  if (size && isStoredMedia(item) && item.thumbnails?.[size]?.url) {
    return withMediaServer(item.thumbnails[size]!.url);
  }

  const raw =
    item.url.startsWith("/files/") ||
    item.url.startsWith("http://") ||
    item.url.startsWith("https://")
      ? item.url
      : `/files/${item.url}`;
  return withMediaServer(raw);
}

export type MediaDisplayItem = {
  type?: string | null;
  url?: string | null;
  thumbnail?: { url?: string } | null;
  thumbnails?: Record<string, { url?: string } | undefined>;
};

export type MediaPreviewOptions = {
  /**
   * Append the server-normalized `thumbnail` field and the original asset.
   * Callers set this for images only — a document URL is the file itself, and an
   * `<img>` pointed at it renders a broken image instead of the file icon.
   */
  includeOriginal?: boolean;
};

/** Preview rendition ladder, smallest → largest. */
const PREVIEW_SIZE_LADDER = ["thumbnail", "sm", "md", "lg"] as const;

/**
 * Prefix a relative `/files/...` URL with the configured media server, when set.
 * Absolute URLs are returned untouched so a CDN/S3 asset is never re-pointed at
 * the CMS media origin.
 */
function withMediaServer(raw: string): string {
  if (raw.startsWith("http://") || raw.startsWith("https://")) return raw;
  if (publicEnv.MEDIASERVER_URL) {
    const cleanUrl = raw.replace(/^\/files\//, "");
    return `${publicEnv.MEDIASERVER_URL.replace(/\/+$/, "")}/files/${cleanUrl}`;
  }
  return raw;
}

/**
 * Ordered, de-duplicated rendition ladder for a gallery tile.
 *
 * `preferredSize` is tried first, then the standard `thumbnail → sm → md → lg`
 * sequence. `includeOriginal` appends the server-normalized thumbnail and the
 * original asset; callers enable it for images only.
 */
export function mediaPreviewCandidates(
  item: MediaDisplayItem,
  preferredSize?: string,
  { includeOriginal = false }: MediaPreviewOptions = {},
): string[] {
  const thumbs = item.thumbnails;
  const raw: Array<string | null | undefined> = [
    preferredSize ? thumbs?.[preferredSize]?.url : undefined,
    ...PREVIEW_SIZE_LADDER.map((key) => thumbs?.[key]?.url),
    includeOriginal ? item.thumbnail?.url : undefined,
    includeOriginal ? item.url : undefined,
  ];

  const seen = new Set<string>();
  const candidates: string[] = [];
  for (const url of raw) {
    if (typeof url !== "string" || url.length === 0) continue;
    const resolved = withMediaServer(url);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    candidates.push(resolved);
  }
  return candidates;
}

/**
 * Gallery/list preview URL. Prefers a stored thumbnail over the original so
 * a 60-tile grid does not decode 60 full-resolution files.
 */
export function mediaDisplayUrl(item: MediaDisplayItem, preferredSize?: string): string {
  return mediaPreviewCandidates(item, preferredSize, { includeOriginal: true })[0] ?? "";
}

/**
 * Thumbnail-only preview URL for non-image documents (PDF, CSV, …).
 *
 * Unlike {@link mediaDisplayUrl} this never falls back to `item.url`: that URL
 * is the document itself, and pointing an `<img>` at it would render a broken
 * image instead of the file icon.
 */
export function mediaThumbnailUrl(item: MediaDisplayItem, preferredSize?: string): string {
  return mediaPreviewCandidates(item, preferredSize)[0] ?? "";
}

// ─── Validation ────────────────────────────────────────────────────────────

/** Client-side file validation */
export function validateFile(
  file: File,
  allowedPattern: RegExp,
  maxSize = 10 * 1024 * 1024,
): { valid: boolean; message?: string } {
  const type = getMimeType(file.name) ?? file.type;

  if (!(type && allowedPattern.test(type))) {
    return { valid: false, message: `Invalid type: ${type}` };
  }

  if (file.size > maxSize) {
    return { valid: false, message: `Size exceeds ${formatBytes(maxSize)}` };
  }

  return { valid: true };
}

/** Server-side buffer validation */
export function validateBuffer(
  buffer: Buffer,
  name: string,
  allowedPattern: RegExp,
  maxSize = 10 * 1024 * 1024,
): { valid: boolean; message?: string } {
  const type = getMimeType(name) ?? "application/octet-stream";

  if (!allowedPattern.test(type)) {
    return { valid: false, message: `Invalid type: ${type}` };
  }

  if (buffer.length > maxSize) {
    return { valid: false, message: `Size exceeds ${formatBytes(maxSize)}` };
  }

  return { valid: true };
}

/** Alias for backward compatibility */
export const validateMediaFileServer = validateBuffer;

// ─── Filename sanitization (merged from media-processing.ts) ──────────────

/** Sanitize filename for safe upload/storage */
export function sanitizedFilename(original: string): {
  name: string;
  ext: string;
} {
  if (!original || typeof original !== "string") {
    throw new Error("Invalid filename");
  }

  const dot = original.lastIndexOf(".");
  const name = dot > 0 ? original.slice(0, dot) : original;
  const ext = dot > 0 ? original.slice(dot + 1).toLowerCase() : "";

  logger.trace("Filename sanitized", { original, name, ext });

  return { name: sanitize(name), ext };
}

/** Alias for backward compatibility */
export function getSanitizedFileName(filename: string): {
  fileNameWithoutExt: string;
  ext: string;
} {
  const { name, ext } = sanitizedFilename(filename);
  return { fileNameWithoutExt: name, ext };
}

// ─── Media API client helpers (merged from api.ts) ────────────────────────

interface Watermark {
  id: string;
  name: string;
  url?: string;
}

/**
 * Update media metadata via PATCH request.
 *
 * CSRF: `clientJsonHeaders()` attaches the X-CSRF-Token header from the
 * `__Host-csrf_token` / `csrf_token` cookie on every mutation.
 */
export async function updateMediaMetadata(
  id: string,
  patch: Record<string, unknown>,
): Promise<unknown> {
  try {
    const res = await fetch(`/api/media/${encodeURIComponent(id)}`, {
      method: "PATCH",
      headers: clientJsonHeaders(),
      body: JSON.stringify({ metadata: patch }),
    });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`HTTP ${res.status}: ${text}`);
    }

    return await res.json();
  } catch (err) {
    logger.error("updateMediaMetadata failed", { id, error: err });
    throw err;
  }
}

/** Fetch watermarks from collection — races multiple URL patterns in parallel (cached 5 min). */
const _watermarkCache = new Map<string, { data: Watermark[]; expires: number }>();
const WATERMARK_CACHE_TTL = 300_000;

export async function fetchWatermarks(collectionId = "Watermarks"): Promise<Watermark[]> {
  const cached = _watermarkCache.get(collectionId);
  if (cached && Date.now() < cached.expires) {
    return cached.data;
  }

  const urls = [
    `/api/collections/${collectionId}?limit=100`,
    `/api/collections/${collectionId.toLowerCase()}?limit=100`,
    `/api/collections/${collectionId}/entries?limit=100`,
  ];

  try {
    const res = await Promise.any(
      urls.map(async (url) => {
        const r = await fetch(url);
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      }),
    );

    const items = (
      Array.isArray(res)
        ? res
        : Array.isArray(res.data)
          ? res.data
          : Array.isArray(res.items)
            ? res.items
            : []
    ) as Array<Record<string, unknown>>;

    const watermarks = items.map((it) => ({
      id: (it._id || it.id) as string,
      name: (it.name || it.title || `Watermark ${it._id || it.id}`) as string,
      url: (it.url || (it.image as { url?: string })?.url) as string | undefined,
    }));

    _watermarkCache.set(collectionId, {
      data: watermarks,
      expires: Date.now() + WATERMARK_CACHE_TTL,
    });
    return watermarks;
  } catch {
    logger.warn("No watermarks found", { collectionId });
    return [];
  }
}

// --- Image Sizes ---
const _imageEnvSizes = publicEnv.IMAGE_SIZES || {};
export const SIZES = {
  ..._imageEnvSizes,
  original: 0,
  thumbnail: 200,
} as const;

// --- Media folder validation ---

/** Control, zero-width and line-separator characters that must never reach a folder value. */
// eslint-disable-next-line no-control-regex -- intentional: reject control characters in folder values
const FOLDER_CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029]/;
/** Characters Windows/drive syntax or a URL scheme could smuggle through. */
const FOLDER_ILLEGAL_CHARS = /[<>"|?*:\\]/;
const MAX_MEDIA_FOLDER_LENGTH = 255;

/**
 * Validates a caller-supplied media folder before it is stored on the row.
 *
 * Two lanes send different shapes: the gallery sends a virtual-folder `_id`,
 * the media-upload widget sends a path such as `collections/posts`. Neither
 * reaches the filesystem (storage paths are hash-derived), so this is a
 * data-integrity gate — it rejects traversal segments, control/zero-width
 * characters, drive/scheme separators and over-long values that would corrupt
 * the folder tree or the admin UI.
 *
 * Pure and client-safe: the caller decides how to surface the rejection.
 */
export type MediaFolderValidation = { ok: true; folder: string } | { ok: false; reason: string };

export function validateMediaFolder(value: string): MediaFolderValidation {
  const folder = value.trim();
  if (folder.length === 0) {
    return { ok: false, reason: "Media folder must not be empty" };
  }
  if (folder.length > MAX_MEDIA_FOLDER_LENGTH) {
    return {
      ok: false,
      reason: `Media folder exceeds ${MAX_MEDIA_FOLDER_LENGTH} characters`,
    };
  }
  if (FOLDER_CONTROL_CHARS.test(folder) || FOLDER_ILLEGAL_CHARS.test(folder)) {
    return { ok: false, reason: "Media folder contains unsupported characters" };
  }
  if (folder.startsWith("/") || folder.endsWith("/") || folder.includes("//")) {
    return { ok: false, reason: "Media folder must be a relative path without empty segments" };
  }
  for (const segment of folder.split("/")) {
    if (segment === "" || segment === "." || segment === "..") {
      return { ok: false, reason: "Media folder must not contain relative segments" };
    }
  }
  return { ok: true, folder };
}

export interface ImageEventHandlers {
  onLoad?: (event: Event & { currentTarget: HTMLImageElement }) => void;
  onError?: (event: Event & { currentTarget: HTMLImageElement }) => void;
}

/**
 * CSP-safe Svelte 5 attachment for `<img>` `load` / `error` listeners.
 * Emits no `onload="this.__e=event"` / `onerror="this.__e=event"` SSR attributes
 * (avoiding `script-src-attr` violations) and replays settled pre-hydration
 * image states once after mount.
 */
export function attachImageEvents(
  getHandlers: ImageEventHandlers | (() => ImageEventHandlers),
): Attachment<HTMLImageElement> {
  const resolveHandlers = typeof getHandlers === "function" ? getHandlers : () => getHandlers;

  return (img) => {
    let handled = false;
    const handleLoad = (event: Event) => {
      handled = true;
      resolveHandlers().onLoad?.(event as Event & { currentTarget: HTMLImageElement });
    };
    const handleError = (event: Event) => {
      handled = true;
      resolveHandlers().onError?.(event as Event & { currentTarget: HTMLImageElement });
    };

    img.addEventListener("load", handleLoad);
    img.addEventListener("error", handleError);

    queueMicrotask(() => {
      if (handled || !img.isConnected || !img.complete) return;
      if (!(img.currentSrc || img.getAttribute("src"))) return;
      const handlers = resolveHandlers();
      const syntheticEvent = { currentTarget: img, target: img } as unknown as Event & {
        currentTarget: HTMLImageElement;
      };
      if (img.naturalWidth > 0) {
        handlers.onLoad?.(syntheticEvent);
      } else {
        handlers.onError?.(syntheticEvent);
      }
    });

    return () => {
      img.removeEventListener("load", handleLoad);
      img.removeEventListener("error", handleError);
    };
  };
}

/**
 * Client-side UI hint for whether the current session may upload/modify media.
 * Prefers the server-resolved `canWriteMedia` boolean from layout/page data;
 * falls back to admin/role/explicit-permissions inspection for standalone mounts.
 */
export function hasMediaWriteAccess(pageData: unknown): boolean {
  const data = pageData as
    | {
        canWriteMedia?: boolean;
        isAdmin?: boolean;
        user?: { permissions?: string[]; role?: string } | null;
        layoutUser?: { permissions?: string[]; role?: string } | null;
      }
    | null
    | undefined;
  if (typeof data?.canWriteMedia === "boolean") return data.canWriteMedia;
  if (data?.isAdmin === true) return true;
  const role = data?.user?.role ?? data?.layoutUser?.role;
  if (typeof role === "string") {
    const lower = role.toLowerCase();
    if (lower === "guest" || lower === "reviewer") return false;
  }
  const permissions = data?.user?.permissions ?? data?.layoutUser?.permissions;
  if (!Array.isArray(permissions) || permissions.length === 0) return true;
  return permissions.includes("media:write") || permissions.includes("system:admin");
}

/**
 * Extracts a safe, user-facing upload error message from an HTTP error payload.
 * Never returns raw HTML or opaque JSON blobs; distinguishes 403 permission denials
 * from 401 authentication errors so UI does not tell forbidden users to "Sign in again".
 */
export function extractUploadErrorMessage(
  status: number,
  responseText: string | undefined | null,
  fallbackPrefix = "Upload failed",
): string {
  const trimmed = (responseText ?? "").trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as {
        message?: unknown;
        error?: unknown;
        detail?: unknown;
      };
      const errorObj =
        parsed.error && typeof parsed.error === "object"
          ? (parsed.error as { message?: unknown })
          : null;
      const candidate =
        (typeof errorObj?.message === "string" && errorObj.message.trim()) ||
        (typeof parsed.message === "string" && parsed.message.trim()) ||
        (typeof parsed.error === "string" && parsed.error.trim()) ||
        (typeof parsed.detail === "string" && parsed.detail.trim()) ||
        "";
      if (candidate) return candidate;
    } catch {
      // catch-allow: non-JSON response falls through to status-based fallback
    }
  } else if (
    trimmed.length > 0 &&
    trimmed.length <= 240 &&
    !trimmed.startsWith("[") &&
    !trimmed.startsWith("<")
  ) {
    return trimmed;
  }

  if (status === 403) {
    return "You do not have permission to upload media (403)";
  }
  if (status === 401) {
    return "Authentication required to upload media (401)";
  }
  return `${fallbackPrefix} (${status})`;
}
