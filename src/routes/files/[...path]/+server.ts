/**
 * @file src/routes/files/[...path]/+server.ts
 * @description Serves uploaded media files with streaming, cloud redirect support, cached
 * on-demand image transforms, and Range request handling.
 * Highly memory-efficient, secure, and cache-friendly.
 *
 * ### On-demand transforms (`?w=&h=&q=&fmt=`)
 * - Opt-in: handled only after the traversal guard, the tenant path gate and the signed-URL
 *   check have all passed, so a transform request can never bypass them.
 * - Only canonical originals (`{tenant}/{hash}/original/<file>`) with an encodable raster
 *   source MIME are transformed. SVG keeps its sanitised buffer path, GIF/TIFF/PDF/video and
 *   animated WebP/AVIF stream unchanged (`TRANSFORM_SOURCE_MIME`, `isAnimatedRaster`).
 * - `w`/`h` snap DOWN to `TRANSFORM_DIMENSION_STEPS` and `q` to `TRANSFORM_QUALITY_STEPS`
 *   (see `image-processor.ts`): no arbitrary resolutions, no one-file-per-pixel-width disk fill.
 * - Format: explicit `fmt`/`format` wins, otherwise `Accept` (`q=` ordered) is honoured and
 *   falls back to the source format. Wildcards mean "no preference".
 * - Serve-from-cache first; a miss is generated exactly once behind a process-local
 *   single-flight map (same coalescing idea as `CacheLockManager.coalesce` /
 *   `cacheService.coalesceQuery` in `routes/api/[...path]/handlers/media.ts`), written through
 *   `saveTransformVariant()` and then streamed. Variants are immutable → `immutable` + `Vary: Accept`.
 * - Any failure (oversized source, unsupported source, encoder error, disk error) falls back to
 *   streaming the original with a debug log — a bad `?w=` never breaks a page.
 * - `s3`/`cloudinary` keep the 302-to-CDN contract: transforms are not run in Node for cloud
 *   storage (the CDN owns them), so the query params stay inert on that path.
 */

import { createReadStream } from "node:fs";
import type { Stats } from "node:fs";
import { open, readFile, realpath, stat } from "node:fs/promises";
import { Readable } from "node:stream";
import path from "node:path";
import { getPublicSettingSync } from "@src/services/core/settings-service";
import {
  MAX_CONCURRENT_TRANSFORMS,
  MAX_TRANSFORM_SOURCE_BYTES,
  isAnimatedRaster,
  parseTransformParams,
  renderTransformVariant,
  transformFormatToMime,
} from "@src/services/media/image-processor";
import {
  getTransformVariantRelPath,
  saveTransformVariant,
  transformVariantExists,
} from "@src/services/media/image-variant-storage";
import { resolveConfiguredMediaFolder } from "@src/utils/media/storage-adapters";
import {
  decideMediaAccess,
  isPrivateAccessEnforced,
  type MediaAccessValue,
} from "@src/utils/media/media-access";
import { FastLRU } from "@utils/native-utils";
import { resolveMimeTypeFromPath } from "@src/utils/media/slim-sniffer.server";
import { getMimeType } from "@src/utils/media/media-utils";
import { apiHandler } from "@utils/api-handler";
import { MEDIA_RESOURCE_HEADERS } from "@utils/security/constants";
import { raise, rethrow } from "@utils/error-handling";
import { logger } from "@utils/logger";
import { isMultiTenantEnabled } from "@utils/tenant-isolation.server";

// Pre-compute headers once (shared across all responses)
const _baseHeaders = {
  ...MEDIA_RESOURCE_HEADERS,
  "Cache-Control": "public, max-age=31536000, immutable",
  "Accept-Ranges": "bytes",
};

/** Known derivative size keys that live at `{tenant}/{sizeKey}/{baseName}-{hash}.{ext}`. */
const DERIVATIVE_SIZE_KEYS = new Set(["thumbnail", "sm", "md", "lg"]);
/** Trailing `-{hexHash}.{ext}` suffix on derivative filenames (16..128 hex chars). */
const DERIVATIVE_HASH_RE = /-([a-f0-9]{16,128})\.[^./]+$/i;

/**
 * Cached `access` lookup for the private-media gate. Keyed by `tenant:hash`; the
 * 60 s TTL bounds staleness after a metadata edit and `max` bounds memory on a
 * large library. The lookup is skipped only when an operator explicitly sets
 * `MEDIA_ENFORCE_PRIVATE_ACCESS` to `false` (the emergency opt-out).
 */
type CachedAccess = MediaAccessValue | "unmarked" | "missing" | "lookup-failed";
const mediaAccessCache = new FastLRU<string, CachedAccess>({ max: 5000, ttl: 60_000 });

/** Internal test helper to clear the in-memory private-media access cache. */
export function _clearMediaAccessCache(): void {
  mediaAccessCache.clear();
}

async function resolveMediaAccess(
  pathTenant: string,
  relativePath: string,
): Promise<MediaAccessValue | "lookup-failed" | "derivative-unresolved"> {
  const segments = relativePath.split("/");
  const seg1 = segments[1];
  if (!seg1) return undefined;

  const isDerivative = DERIVATIVE_SIZE_KEYS.has(seg1);
  let hash: string;
  if (isDerivative) {
    const filename = segments.length >= 3 ? segments[segments.length - 1] : "";
    const match = filename ? DERIVATIVE_HASH_RE.exec(filename) : null;
    if (!match?.[1]) {
      return "derivative-unresolved";
    }
    hash = match[1].toLowerCase();
  } else {
    hash = seg1;
  }

  const key = `${pathTenant}:${hash}`;
  const cached = mediaAccessCache.get(key);
  if (cached !== undefined) {
    if (cached === "missing") return isDerivative ? "derivative-unresolved" : undefined;
    if (cached === "unmarked") return undefined;
    return cached;
  }

  let value: MediaAccessValue;
  let recordFound = false;
  try {
    const { dbAdapter } = await import("@src/databases/db");
    const result = await dbAdapter.media.files.getByHash(
      hash,
      pathTenant === "global" ? undefined : ({ tenantId: pathTenant } as never),
    );
    const mediaItem = result && result.success ? result.data : null;
    recordFound = Boolean(mediaItem);
    const stored = mediaItem?.access;
    value =
      stored === "private" || stored === "protected" || stored === "public" ? stored : undefined;
  } catch (err) {
    // A metadata outage must not silently downgrade a private asset to public.
    // The caller turns this sentinel into a 503 instead of serving the bytes.
    logger.warn("[files] private-access lookup failed; denying the read", err);
    mediaAccessCache.set(key, "lookup-failed");
    return "lookup-failed";
  }

  if (!recordFound) {
    mediaAccessCache.set(key, "missing");
    return isDerivative ? "derivative-unresolved" : undefined;
  }

  mediaAccessCache.set(key, value ?? "unmarked");
  return value;
}

/**
 * Normalize a media type: strip RFC 7231 parameters and lowercase, so
 * `text/html; charset=utf-8` cannot slip past the scriptable-type branch.
 */
function normalizeMediaType(mimeType: string): string {
  return mimeType.split(";", 1)[0].trim().toLowerCase();
}

/** Types that must never render inline from the CMS origin. */
const ATTACHMENT_ONLY_MIME = new Set([
  "text/html",
  "application/xhtml+xml",
  "application/xml",
  "text/xml",
  "text/javascript",
  "application/javascript",
  "application/x-javascript",
  "text/css",
]);

/**
 * Defense-in-depth for SVG responses: even if storage sanitization is bypassed,
 * block script execution when the browser treats the SVG as a document.
 */
function headersForMime(mimeType: string): Record<string, string> {
  const normalized = normalizeMediaType(mimeType);
  // Scriptable document types must never be rendered inline from the CMS origin:
  // a stored HTML/XHTML/XML/JS file would otherwise execute with session cookies.
  // (Uploads reject these types, but pre-existing files and future gaps exist.)
  if (ATTACHMENT_ONLY_MIME.has(normalized)) {
    return {
      ..._baseHeaders,
      "Content-Disposition": "attachment",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "X-Content-Type-Options": "nosniff",
    };
  }
  if (normalized === "image/svg+xml" || normalized.startsWith("image/svg")) {
    return {
      ..._baseHeaders,
      "Content-Security-Policy":
        "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'none'; sandbox",
      "X-Content-Type-Options": "nosniff",
      // Prefer download over navigable document when opened directly
      "Content-Disposition": "inline",
    };
  }
  return _baseHeaders;
}

// Lazy-load storage adapter once
let _storageAdapter: {
  getMetadata: (p: string) => Promise<{ etag?: string; size?: number; lastModified?: Date } | null>;
} | null = null;
async function getStorage() {
  if (!_storageAdapter) {
    const { getStorageAdapter } = await import("@src/utils/media/storage-adapters");
    _storageAdapter = getStorageAdapter();
  }
  return _storageAdapter!;
}

// Compute resolved media base path at request time (refreshed when configured folder changes)
let _mediaBase: string | null = null;
let _mediaFolder: string | null = null;
function getMediaPaths() {
  const rawFolder = resolveConfiguredMediaFolder() || "mediaFolder";
  if (!_mediaBase || _mediaFolder !== rawFolder) {
    _mediaFolder = rawFolder;
    if (path.isAbsolute(rawFolder)) {
      _mediaBase = path.resolve(rawFolder);
    } else {
      const mf = rawFolder.replace(/^\.\//, "").replace(/^\/+|\/+$/g, "");
      _mediaBase = path.resolve(process.cwd(), mf);
    }
  }
  return { folder: _mediaFolder!, base: _mediaBase! };
}

// ─── Streaming ──────────────────────────────────────────────────────────────

interface FileStreamOptions {
  resolvedPath: string;
  size: number;
  mtime: Date;
  mimeType: string;
  etag: string;
  request: Request;
  /** Extra response headers (e.g. `Vary: Accept` for negotiated variants). */
  headers?: Record<string, string>;
}

/**
 * Stream a file with Range / 206 / 416 support and client-abort teardown.
 * Shared by original responses and cached transform variants so both keep the
 * exact same caching and range semantics.
 */
function streamFile(options: FileStreamOptions): Response {
  const { resolvedPath, size, mtime, mimeType, etag, request } = options;
  const mimeHeaders = { ...headersForMime(mimeType), ...options.headers };
  const lastModified = mtime.toUTCString();
  const range = request.headers.get("range");

  // Range Requests (video/audio seeking)
  if (range?.startsWith("bytes=")) {
    const parts = range.replace(/bytes=/, "").split("-");
    const start = parts[0] ? Number.parseInt(parts[0], 10) : Number.NaN;
    const end = parts[1] ? Number.parseInt(parts[1], 10) : size - 1;

    if (
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      start < 0 ||
      start >= size ||
      end >= size ||
      start > end
    ) {
      return new Response(null, {
        status: 416,
        headers: { "Content-Range": `bytes */${size}` },
      });
    }

    const chunksize = end - start + 1;
    const fileStream = createReadStream(resolvedPath, { start, end });
    // Destroy the fs stream when the client disconnects — otherwise every aborted
    // thumbnail/video range request leaks an open handle + async frames (FSReqPromise
    // pile-up under parallel workers).
    request.signal.addEventListener("abort", () => fileStream.destroy(), { once: true });

    return new Response(Readable.toWeb(fileStream) as unknown as ReadableStream<Uint8Array>, {
      status: 206,
      headers: {
        ...mimeHeaders,
        "Content-Type": mimeType,
        "Content-Range": `bytes ${start}-${end}/${size}`,
        "Content-Length": chunksize.toString(),
        "Last-Modified": lastModified,
        ETag: etag,
      },
    });
  }

  // Full file stream
  const fileStream = createReadStream(resolvedPath);
  // Destroy the fs stream when the client disconnects (aborted thumbnails/assets
  // would otherwise keep the file descriptor + async frames alive).
  request.signal.addEventListener("abort", () => fileStream.destroy(), { once: true });

  return new Response(Readable.toWeb(fileStream) as unknown as ReadableStream<Uint8Array>, {
    status: 200,
    headers: {
      ...mimeHeaders,
      "Content-Type": mimeType,
      "Content-Length": size.toString(),
      "Last-Modified": lastModified,
      ETag: etag,
    },
  });
}

// ─── On-demand variant generation ───────────────────────────────────────────

/**
 * Coalesce concurrent generations of the same variant into one execution
 * (single-flight). Mirrors `CacheLockManager.coalesce` without the distributed
 * locking — the generation only writes a deterministic cache file, so losing a
 * race is harmless and a rejected generation retries on the next request.
 */
function coalesceByKey<T>(
  map: Map<string, Promise<T>>,
  key: string,
  factory: () => Promise<T>,
): Promise<T> {
  const existing = map.get(key);
  if (existing) return existing;

  const task = factory().finally(() => {
    if (map.get(key) === task) map.delete(key);
  });
  map.set(key, task);
  return task;
}

/** In-flight on-demand generations keyed by variant storage path. */
const _inflightTransforms = new Map<string, Promise<void>>();

/** `stat` that returns null instead of throwing for missing/unreadable paths. */
async function statOrNull(targetPath: string): Promise<Stats | null> {
  try {
    return await stat(targetPath);
  } catch {
    return null;
  }
}

/**
 * Multi-frame source check (animated WebP/AVIF) from the file header only —
 * transforming an animation would silently drop every frame but the first.
 */
async function hasAnimatedFrames(resolvedPath: string, mimeType: string): Promise<boolean> {
  if (mimeType !== "image/webp" && mimeType !== "image/avif") return false;

  const handle = await open(resolvedPath, "r");
  try {
    const head = Buffer.allocUnsafe(64);
    const { bytesRead } = await handle.read(head, 0, 64, 0);
    return isAnimatedRaster(head.subarray(0, bytesRead), mimeType);
  } finally {
    await handle.close();
  }
}

interface TransformContext {
  searchParams: URLSearchParams;
  request: Request;
  filePath: string;
  resolvedPath: string;
  size: number;
  mimeType: string;
  pathTenant: string;
  /** Media root already resolved by the route's traversal guards. */
  basePath: string;
  ifNoneMatch: string | null;
  ifModifiedSince: string | null;
  responseHeaders?: Record<string, string>;
}

/**
 * Serve a cached on-demand transform variant when the request asks for one.
 *
 * @returns the variant response, or null to let the caller stream the original
 *          (no transform requested, source not eligible, or generation failed).
 */
async function serveTransformVariant(ctx: TransformContext): Promise<Response | null> {
  const plan = parseTransformParams(
    ctx.searchParams,
    ctx.request.headers.get("accept"),
    ctx.mimeType,
  );
  if (!plan) return null;

  const segments = ctx.filePath.split("/");
  const hash = segments[1];
  // Only canonical originals carry a content hash → variant cache key.
  if (
    segments.length < 4 ||
    !hash ||
    segments[2] !== "original" ||
    !/^[a-f0-9]{16,64}$/i.test(hash)
  ) {
    logger.debug("[files] transform skipped: path is not a canonical original", {
      file: ctx.filePath,
    });
    return null;
  }

  const variantRelPath = getTransformVariantRelPath(hash, plan, ctx.pathTenant);
  const variantPath = path.resolve(ctx.basePath, variantRelPath);

  // Defense-in-depth: the derived variant path must stay inside the media root.
  const relativeVariant = path.relative(ctx.basePath, variantPath);
  if (relativeVariant.startsWith("..") || path.isAbsolute(relativeVariant)) {
    logger.warn("[files] transform variant path escaped the media root", {
      requested: ctx.filePath,
    });
    return null;
  }

  try {
    // 1. Cache hit → stream the stored variant, no encoder work.
    let variantStats = await statOrNull(variantPath);

    // 2. Cache miss → eligibility checks, then generate exactly once.
    if (!variantStats) {
      if (ctx.size > MAX_TRANSFORM_SOURCE_BYTES) {
        logger.debug("[files] transform skipped: source exceeds the buffering limit", {
          file: ctx.filePath,
          size: ctx.size,
        });
        return null;
      }
      if (await hasAnimatedFrames(ctx.resolvedPath, ctx.mimeType)) {
        logger.debug("[files] transform skipped: animated source streams unchanged", {
          file: ctx.filePath,
        });
        return null;
      }

      // Bounded generation concurrency: joining an in-flight generation for this
      // variant is free, but starting a new one is capped so a burst of distinct
      // variants of large sources cannot buffer unbounded source images at once.
      if (
        !_inflightTransforms.has(variantRelPath) &&
        _inflightTransforms.size >= MAX_CONCURRENT_TRANSFORMS
      ) {
        logger.debug("[files] transform skipped: generation queue is full", {
          file: ctx.filePath,
          inFlight: _inflightTransforms.size,
        });
        return null;
      }

      await coalesceByKey(_inflightTransforms, variantRelPath, async () => {
        // Re-check inside the single-flight: a previous request may have just written it.
        if (await transformVariantExists(hash, plan, ctx.pathTenant)) return;

        const source = await readFile(ctx.resolvedPath);
        const variant = await renderTransformVariant(source, plan);
        await saveTransformVariant(variant, hash, plan, ctx.pathTenant);
        logger.debug("[files] on-demand variant generated", {
          variant: variantRelPath,
          bytes: variant.length,
        });
      });

      variantStats = await statOrNull(variantPath);
      if (!variantStats) {
        logger.debug("[files] transform variant missing after generation", {
          variant: variantRelPath,
        });
        return null;
      }
    }

    const variantMime = transformFormatToMime(plan.format);
    const variantEtag = `W/"${variantStats.size}-${variantStats.mtimeMs}"`;
    if (
      ctx.ifNoneMatch === variantEtag ||
      ctx.ifModifiedSince === variantStats.mtime.toUTCString()
    ) {
      return new Response(null, { status: 304 });
    }

    return streamFile({
      resolvedPath: variantPath,
      size: variantStats.size,
      mtime: variantStats.mtime,
      mimeType: variantMime,
      etag: variantEtag,
      request: ctx.request,
      headers: {
        // Same URL can yield a different format depending on Accept → keep caches honest.
        Vary: "Accept",
        "X-Media-Transform": `w${plan.width}h${plan.height}q${plan.quality}.${plan.format}`,
        ...ctx.responseHeaders,
      },
    });
  } catch (err: unknown) {
    rethrow(err);
    logger.debug("[files] on-demand transform failed — serving original", {
      file: ctx.filePath,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

export const GET = apiHandler(async ({ params, request, locals, url }) => {
  let filePath = params.path?.trim();
  if (!filePath) {
    raise(400, "File path is required", "MISSING_PATH");
  }

  filePath = filePath.replace(/^\/?files\//, "").replace(/^\/+/, "");

  // Reject control characters, backslashes, and dot-dot / dot traversal segments before path resolution
  let hasControlChar = false;
  for (let i = 0; i < filePath.length; i++) {
    const code = filePath.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      hasControlChar = true;
      break;
    }
  }
  if (
    !filePath ||
    hasControlChar ||
    filePath.includes("\\") ||
    /(?:^|\/)\.\.?(?:\/|$)/.test(filePath)
  ) {
    logger.warn("Directory traversal or malformed file path blocked", { requested: filePath });
    raise(403, "Access denied", "ACCESS_DENIED");
  }

  const storageType = getPublicSettingSync("MEDIA_STORAGE_TYPE") || "local";
  const ifNoneMatch = request.headers.get("if-none-match");
  const ifModifiedSince = request.headers.get("if-modified-since");
  // `event.url` is already parsed by the adapter; re-wrapping `request.url` would
  // add a URL parse to every served file.
  const requestUrl = url;

  // ====================== SECURITY GATES (local & cloud) ======================
  const { base: basePath, folder: normalizedFolder } = getMediaPaths();
  const fullPath = path.join(basePath, filePath);
  const resolvedPath = path.resolve(fullPath);

  // Directory traversal guard (must run before cloud redirects too)
  const relative = path.relative(basePath, resolvedPath);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    logger.warn("Directory traversal attempt blocked", { requested: filePath });
    raise(403, "Access denied", "ACCESS_DENIED");
  }

  // Symlink escape guard for local filesystem storage
  if (storageType === "local") {
    try {
      const [realBase, realTarget] = await Promise.all([
        realpath(basePath),
        realpath(resolvedPath),
      ]);
      const realRel = path.relative(realBase, realTarget);
      if (realRel.startsWith("..") || path.isAbsolute(realRel)) {
        logger.warn("Symlink traversal attempt blocked", { requested: filePath });
        raise(403, "Access denied", "ACCESS_DENIED");
      }
    } catch (err: unknown) {
      const code = (err as { code?: string })?.code;
      // ENOENT is handled downstream as 404; rethrow explicit 403s
      if (code && code !== "ENOENT") {
        raise(403, "Access denied", "ACCESS_DENIED");
      }
      if (!code) rethrow(err);
    }
  }

  const normalizedRelative = relative.split(path.sep).join("/");
  filePath = normalizedRelative;

  // 🛡️ Tenant access control — extract tenant from normalized relative file path
  // Path format: {tenantId}/{hash}/original/file.jpg or global/{hash}/original/file.jpg
  const pathTenant = normalizedRelative.split("/")[0];
  if (isMultiTenantEnabled() && pathTenant && pathTenant !== "global") {
    const userTenantId = locals.tenantId;
    // The `global` tenant is the system/bootstrap scope: only a caller that is
    // *also* a system admin may use it to read another tenant's files. An ordinary
    // user row whose tenant happens to be `global` must not become a cross-tenant
    // reader (the tenant gate below is the only access control on this path).
    const isGlobalAdmin = userTenantId === "global" && locals.isAdmin === true;
    // Reject when: no tenantId (undefined/null), OR tenantId doesn't match the path tenant
    if (!userTenantId || (userTenantId !== pathTenant && !isGlobalAdmin)) {
      logger.warn("Cross-tenant file access blocked", {
        requested: filePath,
        userTenant: userTenantId,
        fileTenant: pathTenant,
      });
      raise(403, "Access denied: tenant mismatch", "TENANT_MISMATCH");
    }
  }

  // 🛡️ Signed URL enforcement (opt-in via MEDIA_SIGNED_URL_ENABLED)
  // Global files remain public unless explicitly signed; tenant-scoped files require a valid signature
  const signedUrlEnabled = getPublicSettingSync("MEDIA_SIGNED_URL_ENABLED");
  if (signedUrlEnabled && pathTenant !== "global") {
    const { validateSignedMediaUrl } = await import("@src/utils/media/signed-urls");
    const userTenantId = locals.tenantId;
    const validation = validateSignedMediaUrl(requestUrl, filePath, userTenantId);
    if (!validation.valid) {
      logger.warn("Signed URL validation failed", {
        requested: filePath,
        reason: validation.reason,
      });
      raise(403, "Signed URL required or invalid", "SIGNATURE_REQUIRED");
    }
  }

  // 🛡️ Private-media enforcement (on by default; `false` is the emergency opt-out)
  // The stored `access` field is authoritative: uploads default to `public`, and the
  // migration script (scripts/media/mark-media-public.ts) re-marks pre-existing
  // `private` rows if an operator must temporarily disable the gate.
  let privateMedia = false;
  if (isPrivateAccessEnforced(getPublicSettingSync("MEDIA_ENFORCE_PRIVATE_ACCESS"))) {
    const storedAccess = await resolveMediaAccess(pathTenant, normalizedRelative);
    if (storedAccess === "lookup-failed") {
      // Fail closed: a metadata outage must not turn a private asset public.
      raise(503, "Media access metadata unavailable", "MEDIA_ACCESS_UNAVAILABLE");
    }
    if (storedAccess === "derivative-unresolved") {
      // Fail closed: a known size-key derivative path without a resolvable hash or
      // matching media record must not bypass private-media access control.
      logger.warn("[files] Unresolved derivative media access denied", {
        requested: filePath,
      });
      raise(403, "Access denied for unresolved media derivative", "DERIVATIVE_ACCESS_DENIED");
    }
    const decision = decideMediaAccess({
      access: storedAccess,
      authenticated: Boolean(locals.user),
      callerTenantId: (locals.tenantId as string | null | undefined) ?? null,
      pathTenant,
      isAdmin: locals.isAdmin === true,
      // A non-global path that reached this point already passed the signed-URL check
      // when the feature is enabled (it raises above); global paths are never signed.
      signedUrlValid: Boolean(signedUrlEnabled) && pathTenant !== "global",
    });
    if (!decision.allowed) {
      logger.warn("[files] Private media access denied", {
        requested: filePath,
        reason: decision.reason,
      });
      raise(403, "Authentication required for private media", "PRIVATE_MEDIA_AUTH_REQUIRED");
    }
    privateMedia = storedAccess === "private" || storedAccess === "protected";
  }
  const privateCacheHeaders = privateMedia
    ? { "Cache-Control": "private, no-store", Vary: "Accept, Cookie" }
    : undefined;

  // A public bucket/CDN URL would bypass the private-media gate entirely.
  if (privateMedia && storageType !== "local") {
    raise(403, "Private media cannot be served from the public cloud bucket", "ACCESS_DENIED");
  }

  // ====================== CLOUD STORAGE REDIRECT ======================
  if (storageType !== "local") {
    // A 302 hands the response to the bucket/CDN, which decides the headers.
    // Scriptable document types must never be served from the CMS origin's
    // bucket without the attachment/CSP policy the local path enforces.
    const cloudMime = getMimeType(filePath);
    if (cloudMime && ATTACHMENT_ONLY_MIME.has(normalizeMediaType(cloudMime))) {
      logger.warn("[files] Blocked cloud redirect for a scriptable type", {
        requested: filePath,
        mime: cloudMime,
      });
      raise(403, "This file type must be downloaded through the media API", "ACCESS_DENIED");
    }

    const cloudPublicUrl =
      getPublicSettingSync("MEDIA_CLOUD_PUBLIC_URL") || getPublicSettingSync("MEDIASERVER_URL");

    if (cloudPublicUrl) {
      const storage = await getStorage();
      let etag: string | undefined;
      try {
        const metadata = await storage.getMetadata(filePath);
        etag = metadata?.etag;
      } catch {
        /* metadata optional */
      }

      if (etag && ifNoneMatch === etag) {
        return new Response(null, { status: 304 });
      }

      const baseUrl = cloudPublicUrl.replace(/\/+$/, "");
      const fullUrl = normalizedFolder
        ? `${baseUrl}/${normalizedFolder}/${filePath}`
        : `${baseUrl}/${filePath}`;

      return new Response(null, {
        status: 302,
        headers: {
          ...MEDIA_RESOURCE_HEADERS,
          Location: fullUrl,
          ...(etag && { ETag: etag }),
          "Cache-Control": "public, max-age=31536000, immutable",
        },
      });
    }

    raise(500, "Cloud storage misconfigured", "CLOUD_CONFIG_ERROR");
  }

  // ====================== LOCAL STORAGE SERVING ======================

  let stats;
  try {
    stats = await stat(resolvedPath);
  } catch (err: unknown) {
    rethrow(err);
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      raise(404, "File not found", "NOT_FOUND");
    }
    raise(500, "Internal server error", "FILE_ACCESS_ERROR");
  }

  if (!stats.isFile()) raise(400, "Not a file", "INVALID_FILE");

  // ====================== ON-DEMAND TRANSFORM (opt-in) ======================
  // Runs after the traversal guard, tenant gate and signature check above.
  let resolvedMimeType: string | undefined;
  if (pathTenant && (requestUrl.searchParams.has("w") || requestUrl.searchParams.has("h"))) {
    resolvedMimeType = await resolveMimeTypeFromPath(resolvedPath);
    const transformed = await serveTransformVariant({
      searchParams: requestUrl.searchParams,
      request,
      filePath,
      resolvedPath,
      size: stats.size,
      mimeType: resolvedMimeType,
      pathTenant,
      basePath,
      ifNoneMatch,
      ifModifiedSince,
      responseHeaders: privateCacheHeaders,
    });
    if (transformed) return transformed;
  }

  // ====================== ORIGINAL (Range + conditional) ======================
  const etag = `W/"${stats.size}-${stats.mtimeMs}"`;
  const lastModified = stats.mtime.toUTCString();

  if (ifNoneMatch === etag || ifModifiedSince === lastModified) {
    return new Response(null, { status: 304, headers: privateCacheHeaders });
  }

  return streamFile({
    resolvedPath,
    size: stats.size,
    mtime: stats.mtime,
    mimeType: resolvedMimeType ?? (await resolveMimeTypeFromPath(resolvedPath)),
    etag,
    request,
    headers: privateCacheHeaders,
  });
});
