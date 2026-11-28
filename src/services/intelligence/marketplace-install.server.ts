/**
 * @file src/services/intelligence/marketplace-install.server.ts
 * @description Server-only half of the marketplace: download, fail-closed checksum
 * verification, static security scanning, and atomic installation of remote packages.
 *
 * Split from `marketplace-client.ts` on purpose. The catalog client is bundled into
 * the browser (extensions UI); this module needs Node builtins (`node:fs`,
 * `node:path`, `node:crypto`, `node:os`) plus the SSRF guard (`validateEgressUrl` +
 * `safeFetch`) and server-side SVG sanitizer.
 *
 * ### Features:
 * - Trusted download origin enforcement + scoped license headers
 * - Egress-guarded download (validateEgressUrl + safeFetch, size and timeout capped)
 * - Fail-closed SHA-256 checksum over canonical file contents (no self-reported fallback)
 * - Strict kebab-case extension root allowlist, reserved subdir & symlink protection
 * - File extension allowlist, dotfile/prototype-pollution guards, size/count caps, SVG sanitization
 * - Fast single-pass static code-hacking scanner before any disk write
 * - Atomic staging outside `src/` with automatic rollback on failure
 */

import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import nodePath from "node:path";
import { logger } from "@utils/logger";
import { sanitizeSvgMarkup } from "@src/utils/sanitize-html.server";
import { assertPackageCompatibleWithCms } from "@src/widgets/widget-compatibility";
import { marketplace, type MarketplacePlugin } from "./marketplace-client";

/** Cached lazy handle to the egress guard — one module-registry lookup instead of one per call. */
let egressGuardModulePromise: Promise<typeof import("@src/utils/egress-guard")> | undefined;
function loadEgressGuardModule(): Promise<typeof import("@src/utils/egress-guard")> {
  return (egressGuardModulePromise ??= import("@src/utils/egress-guard"));
}

const ALLOWED_INSTALL_ROOTS = [
  "src/plugins/",
  "src/widgets/custom/",
  "src/widgets/marketplace/",
  "src/routes/(app)/dashboard/widgets/",
  "src/themes/",
] as const;

const RESERVED_SUBDIRS = new Set(["storage", "wasm", "core", "node_modules"]);
const KEBAB_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

const ALLOWED_FILE_EXTENSIONS = new Set([
  ".ts",
  ".js",
  ".svelte",
  ".json",
  ".css",
  ".mdx",
  ".md",
  ".svg",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".woff2",
]);

const SCANNABLE_CODE_EXTENSIONS = new Set([".ts", ".js", ".svelte"]);
const FORBIDDEN_PATH_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const MAX_FILE_COUNT = 200;
const MAX_FILE_BYTES = 2 * 1024 * 1024; // 2 MB
const MAX_TOTAL_BYTES = 20 * 1024 * 1024; // 20 MB

/**
 * Single-pass prefilter regex: if a code file does not match this, it is guaranteed
 * clean and skips individual rule matching completely.
 */
const CODE_HACK_PREFILTER_RE =
  /\beval\s*\(|\bnew\s+Function\b|\bnode:vm\b|\bnode:child_process\b|\bchild_process\b|\bnode:worker_threads\b|\bBun\.spawn\b|\bprocess\.exit\b|\bprocess\.kill\b|\bcreateRequire\b|config\/private|settings-crypto|\bprocess\.env\b|@databases\/db|\bwithSystemScope\b|\bmongoose\b|better-sqlite3|drizzle-orm|__proto__|constructor\.prototype|document\.write\s*\(|\{@html\b/;

interface CodeScanRule {
  readonly id: string;
  readonly pattern: RegExp;
}

const CODE_SCAN_RULES: readonly CodeScanRule[] = [
  // Dynamic code execution
  { id: "dynamic-eval", pattern: /\beval\s*\(/ },
  { id: "dynamic-function", pattern: /\bnew\s+Function\b/ },
  { id: "node-vm", pattern: /\bnode:vm\b/ },
  // Process / shell execution
  { id: "node-child-process", pattern: /\bnode:child_process\b/ },
  { id: "child-process", pattern: /\bchild_process\b/ },
  { id: "node-worker-threads", pattern: /\bnode:worker_threads\b/ },
  { id: "bun-spawn", pattern: /\bBun\.spawn\b/ },
  { id: "process-exit", pattern: /\bprocess\.exit\b/ },
  { id: "process-kill", pattern: /\bprocess\.kill\b/ },
  // Dynamic CJS / secret exfiltration
  { id: "create-require", pattern: /\bcreateRequire\b/ },
  { id: "private-config-import", pattern: /config\/private/ },
  { id: "settings-crypto-import", pattern: /settings-crypto/ },
  { id: "direct-process-env", pattern: /\bprocess\.env\b/ },
  // Direct DB / sandbox bypass
  { id: "direct-db-import", pattern: /(?:from\s+|import\s*\(\s*)["']@databases\/db["']/ },
  { id: "system-scope-bypass", pattern: /\bwithSystemScope\b/ },
  { id: "direct-mongoose", pattern: /\bmongoose\b/ },
  { id: "direct-better-sqlite3", pattern: /better-sqlite3/ },
  { id: "direct-drizzle-orm", pattern: /drizzle-orm/ },
  // Prototype pollution / unsafe DOM XSS
  { id: "prototype-proto", pattern: /__proto__/ },
  { id: "prototype-constructor", pattern: /constructor\.prototype/ },
  { id: "document-write", pattern: /document\.write\s*\(/ },
];

const SVELTE_HTML_TAG_RE = /\{@html\b([^}]*)\}/g;
const SAFE_SVELTE_HTML_EXPR_RE = /^\s*(?:sanitizeHtml|DOMPurify\.sanitize)\s*\(/;

/** Node path surface used by the install path guard. */
type PathOps = Pick<typeof import("node:path"), "resolve" | "relative" | "isAbsolute">;

/**
 * Resolve + validate an install directory against the strict kebab-case extension
 * root allowlist, reserved subdirectories, and traversal rules.
 */
export function resolveInstallDir(path: PathOps, installPath: string, cwd: string): string {
  if (!installPath || installPath.includes("\0")) {
    throw new Error("Invalid install path");
  }
  const normalized = installPath.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
  if (!normalized || normalized.includes("..")) {
    throw new Error("Install path must not contain '..'");
  }

  const matchedRoot = ALLOWED_INSTALL_ROOTS.find((prefix) => normalized.startsWith(prefix));
  if (!matchedRoot) {
    throw new Error(`Install path "${normalized}" is outside the allowed marketplace directories`);
  }

  const slug = normalized.slice(matchedRoot.length);
  if (!slug || slug.includes("/")) {
    throw new Error(
      `Install path "${normalized}" must target a single subdirectory under "${matchedRoot}"`,
    );
  }
  if (RESERVED_SUBDIRS.has(slug.toLowerCase())) {
    throw new Error(
      `[Security Violation] Install path "${normalized}" targets reserved core subdirectory "${slug}"`,
    );
  }
  if (!KEBAB_SLUG_RE.test(slug)) {
    throw new Error(
      `Install path "${normalized}" subdirectory "${slug}" must be kebab-case (a-z, 0-9, hyphens)`,
    );
  }

  const resolved = path.resolve(cwd, normalized);
  const relFromCwd = path.relative(cwd, resolved);
  if (relFromCwd.startsWith("..") || path.isAbsolute(relFromCwd)) {
    throw new Error("Install path escapes workspace root");
  }
  return resolved;
}

/**
 * Validate a single relative package filename and resolve it under `targetDir`.
 * Rejects traversal, null bytes, dotfiles/hidden segments, prototype-pollution keys,
 * and disallowed file extensions.
 */
export function assertSafePackageFilename(
  path: PathOps,
  targetDir: string,
  filename: string,
): string {
  if (!filename || filename.includes("\0") || filename.includes("..")) {
    throw new Error(`Invalid filename: "${filename}"`);
  }
  const normalized = filename.replace(/\\/g, "/");
  if (normalized.startsWith("/") || normalized.endsWith("/")) {
    throw new Error(`Invalid filename: "${filename}"`);
  }

  const segments = normalized.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      throw new Error(`Invalid path segment in filename: "${filename}"`);
    }
    if (seg.startsWith(".")) {
      throw new Error(
        `[Security Violation] Dotfiles and hidden segments are forbidden: "${filename}"`,
      );
    }
    if (FORBIDDEN_PATH_KEYS.has(seg)) {
      throw new Error(`[Security Violation] Forbidden prototype key in filename: "${filename}"`);
    }
  }

  const ext = nodePath.extname(segments[segments.length - 1]).toLowerCase();
  if (!ext || !ALLOWED_FILE_EXTENSIONS.has(ext)) {
    throw new Error(
      `[Security Violation] Disallowed file extension "${ext || "<none>"}" in "${filename}"`,
    );
  }

  const filePath = path.resolve(targetDir, normalized);
  const rel = path.relative(targetDir, filePath);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`File path escapes install directory: "${filename}"`);
  }
  return filePath;
}

/**
 * Fast, single-pass static code-hacking scanner for extension source files.
 * Inspects `.ts`, `.js`, and `.svelte` files BEFORE any disk write and throws
 * a `[Security Violation]` error if dangerous patterns are detected.
 */
export function scanExtensionFiles(files: Record<string, string>): void {
  const violations: string[] = [];

  for (const filename of Object.getOwnPropertyNames(files)) {
    if (FORBIDDEN_PATH_KEYS.has(filename)) {
      violations.push(`${filename}: forbidden-prototype-key`);
      continue;
    }

    const ext = nodePath.extname(filename).toLowerCase();
    if (!SCANNABLE_CODE_EXTENSIONS.has(ext)) continue;

    const content = files[filename];
    if (typeof content !== "string" || content.length === 0) continue;

    // Fast path: 1 regex pass per file skips all rule checks for clean code.
    if (!CODE_HACK_PREFILTER_RE.test(content)) continue;

    for (const rule of CODE_SCAN_RULES) {
      if (rule.pattern.test(content)) {
        violations.push(`${filename}: ${rule.id}`);
      }
    }

    if (ext === ".svelte" && content.includes("{@html")) {
      SVELTE_HTML_TAG_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = SVELTE_HTML_TAG_RE.exec(content)) !== null) {
        const expr = match[1] ?? "";
        if (!SAFE_SVELTE_HTML_EXPR_RE.test(expr)) {
          violations.push(`${filename}: unsanitized-svelte-html`);
          break;
        }
      }
    }
  }

  if (violations.length > 0) {
    throw new Error(
      `[Security Violation] Extension package rejected by static security scan: ${violations.join(", ")}`,
    );
  }
}

/** Validate file count, individual/total sizes, filenames, and prepare sanitized entries. */
function validateAndPrepareFiles(
  files: Record<string, string>,
  stagingDir: string,
): Array<{ relativePath: string; stagedPath: string; content: string }> {
  const names = Object.getOwnPropertyNames(files);
  if (names.length === 0) {
    throw new Error("Package did not include installable files");
  }
  if (names.length > MAX_FILE_COUNT) {
    throw new Error(
      `[Security Violation] Package exceeds maximum file count (${names.length} > ${MAX_FILE_COUNT})`,
    );
  }

  let totalBytes = 0;
  const prepared: Array<{ relativePath: string; stagedPath: string; content: string }> = [];

  for (const filename of names) {
    if (FORBIDDEN_PATH_KEYS.has(filename)) {
      throw new Error(
        `[Security Violation] Forbidden prototype key in package files: "${filename}"`,
      );
    }
    const rawContent = files[filename];
    if (typeof rawContent !== "string") {
      throw new Error(`Invalid file content for "${filename}" (expected UTF-8 string)`);
    }

    const byteLen = Buffer.byteLength(rawContent, "utf-8");
    if (byteLen > MAX_FILE_BYTES) {
      throw new Error(
        `[Security Violation] File "${filename}" exceeds maximum size (${byteLen} > ${MAX_FILE_BYTES} bytes)`,
      );
    }
    totalBytes += byteLen;
    if (totalBytes > MAX_TOTAL_BYTES) {
      throw new Error(
        `[Security Violation] Package exceeds maximum total size (${totalBytes} > ${MAX_TOTAL_BYTES} bytes)`,
      );
    }

    const stagedPath = assertSafePackageFilename(nodePath, stagingDir, filename);
    const ext = nodePath.extname(filename).toLowerCase();
    const content = ext === ".svg" ? sanitizeSvgMarkup(rawContent) : rawContent;

    prepared.push({ relativePath: filename, stagedPath, content });
  }

  return prepared;
}

/** Move a directory, falling back to recursive copy+remove across filesystems (EXDEV). */
async function moveDirectory(src: string, dest: string): Promise<void> {
  try {
    await fs.rename(src, dest);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "EXDEV" && code !== "EPERM") {
      throw err;
    }
    await fs.cp(src, dest, { recursive: true });
    await fs.rm(src, { recursive: true, force: true });
  }
}

/** Reject symlinked target paths before swapping staged files into place. */
async function inspectInstallTarget(installDir: string): Promise<boolean> {
  try {
    const stat = await fs.lstat(installDir);
    if (stat.isSymbolicLink()) {
      throw new Error(
        `[Security Violation] Refusing to install into symlinked target directory "${installDir}"`,
      );
    }
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return false;
    throw err;
  }
}

/** Canonical SHA-256 of package files (sorted filenames, utf-8). */
export async function hashPackageFiles(files: Record<string, string>): Promise<string> {
  const hash = createHash("sha256");
  for (const name of Object.keys(files).sort()) {
    hash.update(name);
    hash.update("\0");
    hash.update(files[name] ?? "");
    hash.update("\n");
  }
  return hash.digest("hex");
}

/**
 * Fail-closed SHA-256 checksum verification.
 * Rejects packages with missing, malformed, or mismatched checksums.
 */
export function verifyPackageChecksum(
  plugin: Pick<MarketplacePlugin, "id" | "checksum" | "sha256">,
  actual: string,
): void {
  const expected = (plugin.checksum || plugin.sha256 || "").trim().toLowerCase();
  if (!expected) {
    throw new Error(
      `[Security Violation] Missing required SHA-256 checksum for package ${plugin.id}`,
    );
  }
  if (!SHA256_HEX_RE.test(expected)) {
    throw new Error(
      `[Security Violation] Invalid SHA-256 checksum format for package ${plugin.id}`,
    );
  }
  if (expected !== actual.toLowerCase()) {
    throw new Error(`Checksum mismatch for ${plugin.id}: expected ${expected}, got ${actual}`);
  }
}

/**
 * Download a package by slug, preferring JSON payloads with `files`.
 * The remote URL is verified against trusted marketplace origins and routed
 * through the egress guard; self-reported checksums inside the downloaded
 * payload are never trusted over catalog metadata.
 */
async function downloadPackage(pluginSlug: string): Promise<MarketplacePlugin> {
  const pkg = await marketplace.getPackage(pluginSlug);
  const downloadUrl = marketplace.downloadUrlFor(pkg);

  // Enforce trusted origin BEFORE egress check or sending any headers.
  marketplace.assertTrustedDownloadUrl(downloadUrl);

  const { validateEgressUrl, safeFetch } = await loadEgressGuardModule();
  await validateEgressUrl(downloadUrl, { timeoutMs: 30_000, maxSizeBytes: MAX_TOTAL_BYTES });
  const result = await safeFetch(downloadUrl, {
    headers: marketplace.authHeaders(downloadUrl),
    timeoutMs: 30_000,
    maxSizeBytes: MAX_TOTAL_BYTES,
  });
  if (!result.success || result.status !== 200 || !result.body) {
    if (pkg.files && Object.keys(pkg.files).length > 0) return pkg;
    throw new Error(`Download failed for ${pluginSlug}: ${result.error || result.status}`);
  }
  try {
    const parsed = JSON.parse(result.body) as MarketplacePlugin & {
      files?: Record<string, string>;
    };
    if (parsed.files && typeof parsed.files === "object") {
      // Never trust self-reported checksums from the downloaded archive body.
      return {
        ...parsed,
        ...pkg,
        files: parsed.files,
        checksum: pkg.checksum,
        sha256: pkg.sha256,
        installPath: pkg.installPath || parsed.installPath,
      };
    }
  } catch (err) {
    logger.debug(
      `[Marketplace] Non-JSON download payload for ${pluginSlug}; falling back to catalog metadata`,
      { error: err instanceof Error ? err.message : String(err) },
    );
  }
  return pkg;
}

/**
 * Install a plugin from the marketplace into the local project.
 * Enforces compatibility, fail-closed checksum, license gate, static code scan,
 * strict install path/file allowlist, SVG sanitization, and atomic staging with rollback.
 */
export async function installPlugin(
  pluginId: string,
  options: { licenseKey?: string; expectedChecksum?: string; cwd?: string } = {},
): Promise<MarketplacePlugin> {
  const cwd = options.cwd ?? process.cwd();

  if (options.licenseKey) {
    marketplace.setLicense(options.licenseKey);
  }

  const plugin = await downloadPackage(pluginId);
  assertPackageCompatibleWithCms(plugin);
  if (!plugin.files || Object.getOwnPropertyNames(plugin.files).length === 0) {
    throw new Error(`Package ${pluginId} did not include installable files`);
  }

  // 1. Fail-closed checksum verification (trust only explicit option or catalog metadata)
  const actual = await hashPackageFiles(plugin.files);
  const checksumTarget = {
    id: plugin.id,
    checksum: options.expectedChecksum ?? plugin.checksum,
    sha256: options.expectedChecksum ? undefined : plugin.sha256,
  };
  verifyPackageChecksum(checksumTarget, actual);

  // 2. Fail-closed license verification for paid extensions
  if (plugin.license && plugin.license !== "free") {
    const license = await marketplace.checkLicense(plugin.id);
    if (!license.valid || license.tier === "free") {
      throw new Error(`License required for ${plugin.name} (${plugin.license})`);
    }
  }

  // 3. Validate install directory + static code-hacking scan BEFORE any disk write
  const installDir = resolveInstallDir(nodePath, plugin.installPath, cwd);
  scanExtensionFiles(plugin.files);

  // 4. Atomic staging in os.tmpdir() (outside Vite's globbed src/ tree) + rollback on error
  const stagingDir = await fs.mkdtemp(nodePath.join(os.tmpdir(), "svelty-ext-stage-"));
  let backupDir: string | null = null;
  let swapped = false;

  try {
    const preparedFiles = validateAndPrepareFiles(plugin.files, stagingDir);

    for (const file of preparedFiles) {
      await fs.mkdir(nodePath.dirname(file.stagedPath), { recursive: true });
      await fs.writeFile(file.stagedPath, file.content, "utf-8");
    }

    await fs.mkdir(nodePath.dirname(installDir), { recursive: true });
    const targetExists = await inspectInstallTarget(installDir);

    if (targetExists) {
      backupDir = nodePath.join(os.tmpdir(), `svelty-ext-bak-${randomUUID()}`);
      await moveDirectory(installDir, backupDir);
    }

    await moveDirectory(stagingDir, installDir);
    swapped = true;

    logger.info(
      `[Marketplace] Installed ${plugin.name} v${plugin.version} to ${plugin.installPath}`,
    );
    return plugin;
  } catch (error) {
    // Rollback any partial install and restore previous directory if backed up
    if (backupDir) {
      try {
        await fs.rm(installDir, { recursive: true, force: true });
        await moveDirectory(backupDir, installDir);
        backupDir = null;
      } catch (rollbackErr) {
        logger.error(`[Marketplace] Rollback failed for ${plugin.installPath}`, {
          error: rollbackErr,
        });
      }
    }
    throw error;
  } finally {
    if (!swapped) {
      try {
        await fs.rm(stagingDir, { recursive: true, force: true });
      } catch (cleanupErr) {
        logger.debug(`[Marketplace] Failed to clean staging dir ${stagingDir}`, {
          error: cleanupErr,
        });
      }
    }
    if (backupDir) {
      try {
        await fs.rm(backupDir, { recursive: true, force: true });
      } catch (cleanupErr) {
        logger.debug(`[Marketplace] Failed to clean backup dir ${backupDir}`, {
          error: cleanupErr,
        });
      }
    }
  }
}

/**
 * Install a dashboard widget package from the marketplace into the local project.
 * Dashboard widgets live in self-contained kebab-case folders under
 * `src/routes/(app)/dashboard/widgets/<folder>/` and are discovered at build
 * time via `import.meta.glob` — no manual registration required.
 *
 * The marketplace package must set `installPath` to
 * `src/routes/(app)/dashboard/widgets/<folder>` and include the widget's
 * `.svelte` component, `widget.json` manifest, and optional `.mdx` docs.
 */
export async function installDashboardWidget(widgetId: string): Promise<MarketplacePlugin> {
  const plugin = await installPlugin(widgetId);
  logger.info(
    `[Marketplace] Dashboard widget ${plugin.name} v${plugin.version} installed to ${plugin.installPath} — restart the dev server to pick it up`,
  );
  return plugin;
}
