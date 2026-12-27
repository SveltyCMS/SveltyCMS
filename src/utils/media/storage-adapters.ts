/**
 * @file src/utils/media/storage-adapters.ts
 * @description Formal StorageAdapter implementations for Local, S3/R2, and Cloudinary storage.
 */

import path from "node:path";
import fs from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { getPublicSettingSync } from "@src/services/core/settings-service";
import { getConfigStamp } from "@src/databases/config-state";
import { error } from "@sveltejs/kit";
import { isAppError, getErrorMessage } from "@utils/error-handling";
import { logger } from "@utils/logger";
import { FastLRU } from "@utils/native-utils";
import { isAutomatedTestHarness } from "@utils/private-config-policy";
import { safeFetch, validateEgressUrl } from "../egress-guard";
import { lazyModule } from "@utils/lazy-module";
import type { StorageType } from "./media-models";

const loadS3Sdk = /* @__PURE__ */ lazyModule(() => import("@aws-sdk/client-s3"));
const loadNodeHttpHandler = /* @__PURE__ */ lazyModule(() => import("@smithy/node-http-handler"));
const loadSlimSniffer = /* @__PURE__ */ lazyModule(() => import("./slim-sniffer.server"));

type S3ClientInstance = InstanceType<typeof import("@aws-sdk/client-s3").S3Client>;
type PutObjectBody = import("@aws-sdk/client-s3").PutObjectCommandInput["Body"];
type CloudinaryClient = typeof import("cloudinary").v2;

// SSRF Protection: blocked IP ranges and hostnames for S3 endpoint validation
const BLOCKED_ENDPOINT_IPS = [
  /^127\./, // 127.0.0.0/8 — loopback
  /^10\./, // 10.0.0.0/8 — private
  /^172\.(1[6-9]|2\d|3[01])\./, // 172.16.0.0/12 — private
  /^192\.168\./, // 192.168.0.0/16 — private
  /^169\.254\./, // 169.254.0.0/16 — link-local / cloud metadata
  /^0\.0\.0\.0$/, // 0.0.0.0
  /^::1$/, // IPv6 loopback
  /^fe80:/, // IPv6 link-local
  /^fc00:/, // IPv6 unique local
  /^::ffff:/, // IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1)
  /^2002:/, // 6to4 encapsulation
  /^2001:/, // Teredo tunneling
];

const BLOCKED_ENDPOINT_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "0.0.0.0",
  "[::1]",
  "metadata.google.internal",
  "169.254.169.254",
]);

function validateS3Endpoint(endpoint: string | undefined): void {
  if (!endpoint) return;

  let hostname: string;
  try {
    const url = new URL(endpoint);
    hostname = url.hostname.toLowerCase();

    // Block non-HTTP protocols (e.g., file://, gopher://)
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw error(500, `S3 endpoint has blocked protocol: ${url.protocol}`);
    }
  } catch (e) {
    // Re-throw SvelteKit HttpError (status 500) and AppError instances;
    // swallow parse errors from invalid URLs and fall through to raw hostname check.
    if ((e as { status?: unknown })?.status === 500 || isAppError(e)) throw e;
    hostname = endpoint.toLowerCase();
  }

  if (BLOCKED_ENDPOINT_HOSTS.has(hostname)) {
    throw error(500, `S3 endpoint blocked (internal host): ${hostname}`);
  }

  const ipv4Match = hostname.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (ipv4Match) {
    if (BLOCKED_ENDPOINT_IPS.some((r) => r.test(hostname))) {
      throw error(500, `S3 endpoint blocked (private IP): ${hostname}`);
    }
  }

  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    const ip = hostname.slice(1, -1);
    if (BLOCKED_ENDPOINT_IPS.some((r) => r.test(ip))) {
      throw error(500, `S3 endpoint blocked (private IPv6): ${ip}`);
    }
  }
}

export interface StorageMetadata {
  etag?: string;
  size?: number;
  lastModified?: Date;
}

export interface StorageAdapter {
  upload(data: Buffer | ReadableStream | Readable, relativePath: string): Promise<string>;
  download(relativePath: string): Promise<Buffer>;
  remove(relativePath: string): Promise<void>;
  /**
   * Remove a whole storage folder (original + generated sizes) when the backend
   * supports it. Adapters that cannot remove a prefix may leave this undefined;
   * callers then fall back to per-file removal and report the failure.
   */
  removeDirectory?(relativePath: string): Promise<void>;
  exists(relativePath: string): Promise<boolean>;
  getMetadata(relativePath: string): Promise<StorageMetadata | null>;
  getUrl(relativePath: string, prefix?: string): string;
  /** Optional cleanup when the adapter is being replaced or shut down. */
  dispose?(): void | Promise<void>;
}

export interface CloudStorageConfig {
  accessKeyId?: string;
  bucketName?: string;
  cloudinaryCloudName?: string;
  endpoint?: string;
  mediaFolder: string;
  publicUrl?: string;
  region?: string;
  secretAccessKey?: string;
  storageType: StorageType;
}

export const DEFAULT_HARNESS_MEDIA_FOLDER = "tests/integration/.media";

/**
 * True when `targetDir` points at the developer's live `mediaFolder` or `media`
 * directory (or a subdirectory of either).
 */
export function isLiveMediaFolder(targetDir: string): boolean {
  const cleaned = targetDir.trim().replace(/^\.\//, "");
  if (!cleaned) return true;
  const resolved = path.normalize(path.resolve(process.cwd(), cleaned));
  const liveMediaFolder = path.normalize(path.resolve(process.cwd(), "mediaFolder"));
  const liveMedia = path.normalize(path.resolve(process.cwd(), "media"));
  return (
    resolved === liveMediaFolder ||
    resolved.startsWith(`${liveMediaFolder}${path.sep}`) ||
    resolved === liveMedia ||
    resolved.startsWith(`${liveMedia}${path.sep}`)
  );
}

/**
 * Fail-closed guard for test/benchmark media mutations and wipes.
 */
export function assertHarnessMediaFolderWritable(targetDir: string): void {
  if (!isAutomatedTestHarness()) return;
  if (isLiveMediaFolder(targetDir)) {
    throw new Error(
      `[LiveDataGuard] Automated harness refused to write or wipe live media folder at '${targetDir}'. ` +
        "Use an isolated test media folder (tests/integration/.media or tests/e2e/.media) only.",
    );
  }
}

/**
 * Prefer process.env.MEDIA_FOLDER under any benchmark/test harness so matrix
 * isolation cannot be overridden by a stale DB setting (`mediaFolder`), and
 * never fall back to the developer's live `mediaFolder` when a harness runs
 * without `MEDIA_FOLDER` in its environment.
 */
export function resolveConfiguredMediaFolder(): string {
  const envFolder = process.env.MEDIA_FOLDER?.trim();
  const harness =
    isAutomatedTestHarness() ||
    process.env.BENCHMARK_LOCAL_SANDBOX === "1" ||
    process.env.BENCHMARK_PROFILE === "local" ||
    process.env.BENCHMARK_PROFILE === "ci-fresh" ||
    process.env.BENCHMARK === "true" ||
    process.env.TEST_MODE === "true";
  if (harness) {
    if (envFolder && !isLiveMediaFolder(envFolder)) return envFolder;
    const configured = getPublicSettingSync("MEDIA_FOLDER");
    if (configured && !isLiveMediaFolder(configured)) return configured;
    return DEFAULT_HARNESS_MEDIA_FOLDER;
  }
  return getPublicSettingSync("MEDIA_FOLDER") ?? "mediaFolder";
}

/**
 * Derived storage config cache. `getStorageAdapter()` runs per served file, so
 * re-reading ~10 settings each time is pure overhead. Keyed on the config
 * generation (invalidates on config reload) plus a short TTL so runtime setting
 * changes (`MEDIA_STORAGE_TYPE`, bucket, endpoint) take effect promptly.
 */
let cachedConfig: { stamp: number; at: number; value: CloudStorageConfig } | null = null;
const CONFIG_CACHE_TTL_MS = 2000;

export function getConfig(): CloudStorageConfig {
  const stamp = getConfigStamp();
  const now = Date.now();
  if (cachedConfig && cachedConfig.stamp === stamp && now - cachedConfig.at < CONFIG_CACHE_TTL_MS) {
    return cachedConfig.value;
  }

  const storageType = (getPublicSettingSync("MEDIA_STORAGE_TYPE") || "local") as StorageType;
  const mediaFolder = resolveConfiguredMediaFolder() || "";
  const normalizedFolder = mediaFolder.replace(/^\.\//, "").replace(/^\/+/, "").replace(/\/+$/, "");

  const config: CloudStorageConfig = {
    storageType,
    bucketName: getPublicSettingSync("MEDIA_BUCKET_NAME") as string | undefined,
    mediaFolder: normalizedFolder,
    region: getPublicSettingSync("MEDIA_CLOUD_REGION"),
    endpoint: getPublicSettingSync("MEDIA_CLOUD_ENDPOINT"),
    publicUrl:
      getPublicSettingSync("MEDIA_CLOUD_PUBLIC_URL") || getPublicSettingSync("MEDIASERVER_URL"),
    accessKeyId: getPublicSettingSync("MEDIA_ACCESS_KEY_ID") as string | undefined,
    secretAccessKey: getPublicSettingSync("MEDIA_SECRET_ACCESS_KEY") as string | undefined,
    cloudinaryCloudName: getPublicSettingSync("CLOUDINARY_CLOUD_NAME") as string | undefined,
  };

  cachedConfig = { stamp, at: now, value: config };
  return config;
}

function resolveMediaRoot(): string {
  return resolveConfiguredMediaFolder();
}

/**
 * Verify that `targetPath` resolves via `realpath()` to a location strictly
 * inside `rootDir`. Returns `{ ok: false, missing: true }` on `ENOENT` so
 * callers can handle missing files gracefully while still blocking symlinks
 * that escape the media root.
 */
async function assertRealpathContained(
  rootDir: string,
  targetPath: string,
): Promise<{ ok: true; realTarget: string } | { ok: false; missing: boolean }> {
  let realRoot: string;
  try {
    realRoot = await fs.realpath(rootDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { ok: false, missing: true };
    }
    throw err;
  }

  const realRootPrefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
  try {
    const realTarget = await fs.realpath(targetPath);
    if (realTarget === realRoot || !realTarget.startsWith(realRootPrefix)) {
      return { ok: false, missing: false };
    }
    return { ok: true, realTarget };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { ok: false, missing: true };
    }
    throw err;
  }
}

export function getPath(config: CloudStorageConfig, relativePath: string, prefix?: string): string {
  const clean = relativePath.replace(/^\/+/, "");
  const p = prefix ? `${prefix}/${clean}` : clean;
  return config.mediaFolder ? `${config.mediaFolder}/${p}` : p;
}

/**
 * Local File System Storage Adapter
 */
export class LocalStorageAdapter implements StorageAdapter {
  async upload(data: Buffer | ReadableStream | Readable, relativePath: string): Promise<string> {
    const mediaRoot = resolveMediaRoot();
    const MEDIA_ROOT_FULL = path.resolve(process.cwd(), mediaRoot) + path.sep;
    const fullRelPath = path.resolve(process.cwd(), mediaRoot, relativePath);

    if (!fullRelPath.startsWith(MEDIA_ROOT_FULL)) {
      throw new Error("Invalid path: Potential traversal attack");
    }

    await fs.mkdir(path.dirname(fullRelPath), { recursive: true });

    if (data instanceof Buffer) {
      await fs.writeFile(fullRelPath, data);
    } else {
      const writeStream = createWriteStream(fullRelPath);
      const nodeStream =
        data instanceof ReadableStream
          ? Readable.fromWeb(data as unknown as Parameters<typeof Readable.fromWeb>[0])
          : (data as Readable);

      await new Promise((resolve, reject) => {
        nodeStream.pipe(writeStream);
        writeStream.on("finish", resolve);
        writeStream.on("error", reject);
        nodeStream.on("error", reject);
      });
    }

    return this.getUrl(relativePath);
  }

  async download(relativePath: string): Promise<Buffer> {
    const mediaRoot = resolveMediaRoot();
    const mediaRootResolved = path.resolve(process.cwd(), mediaRoot);
    const MEDIA_ROOT_FULL = mediaRootResolved + path.sep;
    const fullPath = path.resolve(process.cwd(), mediaRoot, relativePath);

    if (!fullPath.startsWith(MEDIA_ROOT_FULL)) {
      throw new Error("Invalid path: Potential traversal attack");
    }

    const check = await assertRealpathContained(mediaRootResolved, fullPath);
    if (!check.ok) {
      if (check.missing) {
        const err = new Error(`ENOENT: no such file or directory, open '${fullPath}'`);
        (err as NodeJS.ErrnoException).code = "ENOENT";
        throw err;
      }
      throw new Error("Invalid path: Symlink escapes media root");
    }

    return await fs.readFile(check.realTarget);
  }

  async remove(relativePath: string): Promise<void> {
    const rel = relativePath.replace(/^\/+/, "");
    const mediaRoot = resolveMediaRoot();
    const mediaRootResolved = path.resolve(process.cwd(), mediaRoot);
    const MEDIA_ROOT_FULL = mediaRootResolved + path.sep;
    const fullPath = path.resolve(process.cwd(), mediaRoot, rel);

    if (!fullPath.startsWith(MEDIA_ROOT_FULL)) {
      logger.error("Attempted path traversal delete blocked", {
        path: relativePath,
        resolved: fullPath,
      });
      return;
    }

    const check = await assertRealpathContained(mediaRootResolved, fullPath);
    if (!check.ok) {
      if (check.missing) return;
      logger.error("Attempted symlink traversal delete blocked", {
        path: relativePath,
        resolved: fullPath,
      });
      throw new Error("Invalid path: Symlink escapes media root");
    }

    await fs.unlink(check.realTarget).catch(() => {
      logger.debug("Best-effort file deletion failed silently");
    });
  }

  /**
   * Remove a media hash folder (`{tenant}/{hash}`) and everything under it.
   * `remove()` is a single-file unlink, so deleting variants through it left the
   * original and every generated size on disk, still served by `/files/**`.
   */
  async removeDirectory(relativePath: string): Promise<void> {
    const rel = relativePath.replace(/^\/+/, "");
    const mediaRoot = resolveMediaRoot();
    const mediaRootResolved = path.resolve(process.cwd(), mediaRoot);
    const MEDIA_ROOT_FULL = mediaRootResolved + path.sep;
    const fullPath = path.resolve(process.cwd(), mediaRoot, rel);

    if (!fullPath.startsWith(MEDIA_ROOT_FULL)) {
      throw new Error(`Refusing to remove a path outside the media root: ${relativePath}`);
    }

    const check = await assertRealpathContained(mediaRootResolved, fullPath);
    if (!check.ok) {
      if (check.missing) return;
      throw new Error(`Refusing to remove a symlink outside the media root: ${relativePath}`);
    }

    await fs.rm(check.realTarget, { force: true, maxRetries: 3, recursive: true });
  }

  async exists(relativePath: string): Promise<boolean> {
    const mediaRoot = resolveMediaRoot();
    const MEDIA_ROOT_FULL = path.resolve(process.cwd(), mediaRoot) + path.sep;
    const fullPath = path.resolve(process.cwd(), mediaRoot, relativePath);

    if (!fullPath.startsWith(MEDIA_ROOT_FULL)) return false;

    try {
      await fs.access(fullPath);
      return true;
    } catch {
      return false;
    }
  }

  async getMetadata(relativePath: string): Promise<StorageMetadata | null> {
    const mediaRoot = resolveMediaRoot();
    const MEDIA_ROOT_FULL = path.resolve(process.cwd(), mediaRoot) + path.sep;
    const fullPath = path.resolve(process.cwd(), mediaRoot, relativePath);

    if (!fullPath.startsWith(MEDIA_ROOT_FULL)) return null;

    try {
      const stats = await fs.stat(fullPath);
      return {
        size: stats.size,
        lastModified: stats.mtime,
      };
    } catch {
      return null;
    }
  }

  getUrl(relativePath: string, prefix?: string): string {
    const base = prefix ? `/files/${prefix}/` : "/files/";
    return (base + relativePath.replace(/^\/+/, "")).replace(/\/+/g, "/");
  }
}

/**
 * S3 / R2 Cloud Storage Adapter
 */
export class S3StorageAdapter implements StorageAdapter {
  private config: CloudStorageConfig;
  private s3Client: S3ClientInstance | null = null;

  constructor(config: CloudStorageConfig) {
    this.config = config;
  }

  dispose(): void {
    if (this.s3Client?.destroy) {
      this.s3Client.destroy();
    }
    this.s3Client = null;
  }

  private async getS3Client() {
    if (this.s3Client) return this.s3Client;

    const [{ S3Client }, { NodeHttpHandler }, { Agent: HTTPS_AGENT }, { Agent: HTTP_AGENT }] =
      await Promise.all([
        loadS3Sdk(),
        loadNodeHttpHandler(),
        import("node:https"),
        import("node:http"),
      ]);

    if (!(this.config.accessKeyId && this.config.secretAccessKey)) {
      throw error(500, "S3/R2 credentials missing");
    }

    validateS3Endpoint(this.config.endpoint);

    this.s3Client = new S3Client({
      region: this.config.region || "auto",
      endpoint: this.config.endpoint,
      credentials: {
        accessKeyId: this.config.accessKeyId,
        secretAccessKey: this.config.secretAccessKey,
      },
      requestHandler: new NodeHttpHandler({
        connectionTimeout: 10_000,
        requestTimeout: 120_000,
        socketAcquisitionWarningTimeout: 15_000,
        httpsAgent: new HTTPS_AGENT({
          keepAlive: true,
          keepAliveMsecs: 30_000,
          timeout: 60_000,
          maxSockets: 50,
          maxFreeSockets: 10,
        }),
        httpAgent: new HTTP_AGENT({
          keepAlive: true,
          keepAliveMsecs: 30_000,
          timeout: 60_000,
          maxSockets: 50,
          maxFreeSockets: 10,
        }),
      }),
    });

    return this.s3Client;
  }

  async upload(data: Buffer | ReadableStream | Readable, relativePath: string): Promise<string> {
    const [client, { PutObjectCommand }, { resolveMimeType }] = await Promise.all([
      this.getS3Client(),
      loadS3Sdk(),
      loadSlimSniffer(),
    ]);
    const mime = resolveMimeType({
      name: relativePath,
      buffer: Buffer.isBuffer(data) ? data : null,
    });
    const fullPath = getPath(this.config, relativePath);

    logger.debug("S3 upload start", { path: fullPath });

    await client.send(
      new PutObjectCommand({
        Bucket: this.config.bucketName,
        Key: fullPath,
        Body: data as unknown as PutObjectBody,
        ContentType: mime,
      }),
    );
    return this.getUrl(relativePath);
  }

  async download(relativePath: string): Promise<Buffer> {
    const [client, { GetObjectCommand }] = await Promise.all([this.getS3Client(), loadS3Sdk()]);
    const fullPath = getPath(this.config, relativePath);

    logger.debug("S3 download start", { path: fullPath });

    try {
      const response = await client.send(
        new GetObjectCommand({ Bucket: this.config.bucketName, Key: fullPath }),
      );

      const stream = response.Body as unknown as AsyncIterable<Uint8Array> | undefined;
      if (!stream) throw error(500, "No body returned from S3/R2");

      const chunks: Buffer[] = [];
      for await (const chunk of stream) {
        chunks.push(Buffer.from(chunk));
      }
      return Buffer.concat(chunks);
    } catch (e) {
      logger.error("S3 download failed", { error: e });
      throw error(500, `Failed to download from S3/R2: ${getErrorMessage(e)}`);
    }
  }

  async remove(relativePath: string): Promise<void> {
    const [client, { DeleteObjectCommand }] = await Promise.all([this.getS3Client(), loadS3Sdk()]);
    const fullPath = getPath(this.config, relativePath);
    try {
      await client.send(new DeleteObjectCommand({ Bucket: this.config.bucketName, Key: fullPath }));
    } catch (e) {
      logger.warn("S3 delete failed", { error: e });
    }
  }

  /** Remove every object under `{prefix}/` (list + batched delete). */
  async removeDirectory(relativePath: string): Promise<void> {
    const [client, { ListObjectsV2Command, DeleteObjectsCommand }] = await Promise.all([
      this.getS3Client(),
      loadS3Sdk(),
    ]);
    const prefix = `${getPath(this.config, relativePath).replace(/\/+$/, "")}/`;
    let continuationToken: string | undefined;
    do {
      const listed = await client.send(
        new ListObjectsV2Command({
          Bucket: this.config.bucketName,
          Prefix: prefix,
          ContinuationToken: continuationToken,
        }),
      );
      const objects = (listed?.Contents ?? [])
        .map((entry: { Key?: string }) => entry.Key)
        .filter((key: string | undefined): key is string => Boolean(key));
      if (objects.length > 0) {
        await client.send(
          new DeleteObjectsCommand({
            Bucket: this.config.bucketName,
            Delete: { Objects: objects.map((Key: string) => ({ Key })), Quiet: true },
          }),
        );
      }
      continuationToken = listed?.IsTruncated ? listed.NextContinuationToken : undefined;
    } while (continuationToken);
  }

  async exists(relativePath: string): Promise<boolean> {
    const [client, { HeadObjectCommand }] = await Promise.all([this.getS3Client(), loadS3Sdk()]);
    const fullPath = getPath(this.config, relativePath);
    try {
      await client.send(new HeadObjectCommand({ Bucket: this.config.bucketName, Key: fullPath }));
      return true;
    } catch {
      return false;
    }
  }

  async getMetadata(relativePath: string): Promise<StorageMetadata | null> {
    const [client, { HeadObjectCommand }] = await Promise.all([this.getS3Client(), loadS3Sdk()]);
    const fullPath = getPath(this.config, relativePath);
    try {
      const res = await client.send(
        new HeadObjectCommand({ Bucket: this.config.bucketName, Key: fullPath }),
      );
      return {
        etag: res.ETag,
        size: res.ContentLength,
        lastModified: res.LastModified,
      };
    } catch {
      return null;
    }
  }

  getUrl(relativePath: string, prefix?: string): string {
    if (!this.config.publicUrl) {
      throw error(500, "Cloud public URL not configured");
    }
    const fullPath = getPath(this.config, relativePath, prefix);
    return `${this.config.publicUrl.replace(/\/+$/, "")}/${fullPath}`;
  }
}

/**
 * Cloudinary Storage Adapter
 */
export class CloudinaryStorageAdapter implements StorageAdapter {
  private config: CloudStorageConfig;
  private cloudinary: CloudinaryClient | null = null;

  constructor(config: CloudStorageConfig) {
    this.config = config;
  }

  /** Build Cloudinary public ID (media folder + path without extension) for lookup operations. */
  #publicId(relativePath: string): string {
    return `${this.config.mediaFolder}/${relativePath.replace(/\.[^.]+$/, "")}`;
  }

  private async getCloudinary() {
    if (this.cloudinary) return this.cloudinary;

    const lib = await import("cloudinary");
    this.cloudinary = lib.v2;

    this.cloudinary.config({
      cloud_name: this.config.cloudinaryCloudName,
      api_key: getPublicSettingSync("CLOUDINARY_API_KEY") as string,
      api_secret: getPublicSettingSync("CLOUDINARY_API_SECRET") as string,
      secure: true,
    });

    return this.cloudinary;
  }

  async upload(data: Buffer | ReadableStream | Readable, relativePath: string): Promise<string> {
    const cld = await this.getCloudinary();

    logger.debug("Cloudinary upload start", { path: relativePath });

    return new Promise((resolve, reject) => {
      const stream = cld.uploader.upload_stream(
        {
          public_id: relativePath.replace(/\.[^.]+$/, ""),
          folder: this.config.mediaFolder,
          resource_type: "auto",
          overwrite: true,
        },
        (err, res) => {
          if (err) return reject(err);
          resolve(res!.secure_url);
        },
      );

      if (data instanceof Buffer) {
        stream.end(data);
      } else if (data instanceof ReadableStream) {
        Readable.fromWeb(data as unknown as Parameters<typeof Readable.fromWeb>[0]).pipe(stream);
      } else {
        // data is narrowed to Readable by the instanceof checks above
        (data as Readable).pipe(stream);
      }
    });
  }

  async download(relativePath: string): Promise<Buffer> {
    try {
      const url = this.getUrl(relativePath);
      if (!url) throw error(500, "Cannot determine URL for Cloudinary download");

      await validateEgressUrl(url);
      const result = await safeFetch(url, {
        timeoutMs: 30_000,
        maxSizeBytes: 100 * 1024 * 1024, // 100MB cap
      });

      if (!result.success || !result.body) {
        throw error(500, `Failed to fetch from Cloudinary: ${result.error || "Unknown error"}`);
      }

      return Buffer.from(result.body);
    } catch (e) {
      logger.error("Cloudinary download failed", { error: e });
      throw error(500, `Failed to download from Cloudinary: ${getErrorMessage(e)}`);
    }
  }

  async remove(relativePath: string): Promise<void> {
    const cld = await this.getCloudinary();
    await cld.uploader.destroy(this.#publicId(relativePath));
  }

  async exists(relativePath: string): Promise<boolean> {
    const cld = await this.getCloudinary();
    try {
      await cld.api.resource(this.#publicId(relativePath));
      return true;
    } catch {
      return false;
    }
  }

  async getMetadata(relativePath: string): Promise<StorageMetadata | null> {
    const cld = await this.getCloudinary();
    try {
      const res = await cld.api.resource(this.#publicId(relativePath));
      return {
        etag: res.etag,
        size: res.bytes,
        lastModified: new Date(res.created_at),
      };
    } catch {
      return null;
    }
  }

  getUrl(relativePath: string, _prefix?: string): string {
    // Cloudinary returns full URL on upload; relative fallback URL uses configured publicUrl
    if (this.config.publicUrl) {
      const fullPath = getPath(this.config, relativePath);
      return `${this.config.publicUrl.replace(/\/+$/, "")}/${fullPath}`;
    }
    return "";
  }
}

// Singletons / Factory
let currentAdapter: StorageAdapter | null = null;
let currentAdapterType: StorageType | null = null;

export function getStorageAdapter(): StorageAdapter {
  const config = getConfig();

  // Return cached singleton if type hasn't changed
  if (currentAdapter && currentAdapterType === config.storageType) {
    return currentAdapter;
  }

  logger.info(`[Storage] Initializing storage adapter: ${config.storageType}`);

  // Dispose previous adapter before switching
  if (currentAdapter?.dispose) {
    void currentAdapter.dispose();
  }

  currentAdapterType = config.storageType;

  if (config.storageType === "s3" || config.storageType === "r2") {
    currentAdapter = new S3StorageAdapter(config);
  } else if (config.storageType === "cloudinary") {
    currentAdapter = new CloudinaryStorageAdapter(config);
  } else {
    currentAdapter = new LocalStorageAdapter();
  }

  return currentAdapter;
}

// ─── Cloud storage facade (re-exported from here) ────────────────────────────

/** @returns true when the active storage backend is not local disk. */
export function isCloud(): boolean {
  const type = getPublicSettingSync("MEDIA_STORAGE_TYPE");
  return type !== "local";
}

/** Resolve a storage path using the active adapter's config. */
export function getCloudPath(relativePath: string, prefix?: string): string {
  return getPath(getConfig(), relativePath, prefix);
}

// ─── URL cache (deterministic path → URL mapping, process-local) ────────────

const URL_CACHE_TTL = 300_000; // 5 minutes
const urlCache = new FastLRU<string, string>({
  max: 10_000,
  ttl: URL_CACHE_TTL,
});

/** Resolve a public URL for a stored file via the active adapter (cached). */
export function getUrl(relativePath: string, prefix?: string): string {
  const key = `${prefix ?? ""}|${relativePath}`;
  const cached = urlCache.get(key);
  if (cached !== undefined) {
    return cached;
  }
  const url = getStorageAdapter().getUrl(relativePath, prefix);
  urlCache.set(key, url);
  return url;
}
