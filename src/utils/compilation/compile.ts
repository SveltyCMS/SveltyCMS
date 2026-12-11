/**
 * @file src/utils/compilation/compile.ts
 * @description Compiles TypeScript collection files into optimized JavaScript.
 *
 * ### Bug fixes (audit 2026-07):
 * - 1a: `targetFile` builds no longer wipe other compiled collections
 * - 1b: Failed compiles preserve last-good output (re-added to processed set)
 * - 1c: `tenantId: null` skips are now correctly detected (?? null normalization)
 *
 * ### Smart upgrades:
 * - 2a: Compiler fingerprint — manifest invalidates when transformer/TS version changes
 * - 2b: Dependency-aware invalidation — recompiles when imported helpers change
 * - 2c: Deterministic widget UUIDs (in transformers.ts)
 * - 2d: Manifest hygiene — relative keys, atomic writes, version field
 * - 2e: Discovery hardening — excludes .d.ts, detects output collisions
 *
 * ### Performance design:
 * - Single-pass composite transformer (5 AST traversals → 1)
 * - O(1) queue via index cursor, not O(n) shift()
 * - Adaptive concurrency: 75% of cores, min 4
 * - Orphan file + empty directory cleanup on full builds only
 * - Builder category directories from `structureNodes` are created and kept
 * - 3a: Atomic `.js` writes (crash-safe)
 * - 3b: `changedJsPaths` / `noOp` for surgical HMR + model provisioning
 */

import { fastHash } from "../native-utils.ts";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import type { CompilerOptions } from "typescript";
// RELATIVE import (not `@utils/...`): vite.config.ts dynamically imports this
// module, and Vite's config loader (esbuild) cannot resolve path aliases — a
// bare `@utils/hardware-profile` here breaks `svelte-kit sync` for the project.
import { getHardwareProfile } from "../hardware-profile.ts";
import {
  getCollectionsPath,
  getCompiledCollectionsPath,
  isValidTenantId,
} from "../tenant.server.ts";
import { isBenchmarkArtifact, isBenchmarkRuntime } from "../benchmark-runtime.ts";
import { isBenchmarkRelativePath } from "../benchmark-paths.ts";
import { assertLiveDataWriteAllowed } from "../benchmark-sandbox.ts";
import { atomicWriteFile, atomicWriteJson } from "../atomic-write.ts";
import {
  categoryKeepDirs,
  categoryNodesFromUnknown,
  categoryPathsEqual,
  ensureCategoryDirectories,
  listCategoryRelativeDirs,
  mergeDiscoveredCategories,
} from "./category-directories.ts";
// Relative on purpose: the compilation pipeline runs outside Vite (esbuild/bun),
// where the `@root` alias is not configured.
import { pathAliases } from "../../../path-aliases.ts";
import type { CompilationResult, CompileOptions, Logger, ManifestEntry } from "./types.ts";

// Lazy TypeScript toolchain handles — when every collection matches the
// compiled manifest cache, zero-compilation boot avoids parsing ~10 MB of TS compiler JS.
type TypeScriptModule = typeof import("typescript");
type TransformersModule = typeof import("./transformers.ts");

let tsModulePromise: Promise<TypeScriptModule> | null = null;
let transformersModulePromise: Promise<TransformersModule> | null = null;
let cachedTsVersion: string | null = null;

function loadTypeScriptModule(): Promise<TypeScriptModule> {
  return (tsModulePromise ??= import("typescript"));
}

function loadTransformersModule(): Promise<TransformersModule> {
  return (transformersModulePromise ??= import("./transformers.ts"));
}

async function getTypeScriptVersionFast(): Promise<string> {
  if (cachedTsVersion) return cachedTsVersion;
  if (tsModulePromise) {
    const tsMod = await tsModulePromise;
    cachedTsVersion = tsMod.version;
    return cachedTsVersion;
  }
  try {
    const req = createRequire(import.meta.url);
    const pkg = req("typescript/package.json") as { version?: unknown };
    if (typeof pkg?.version === "string" && pkg.version.length > 0) {
      cachedTsVersion = pkg.version;
      return cachedTsVersion;
    }
  } catch {
    // catch-allow: fallback to importing typescript if package.json lookup fails
  }
  const tsMod = await loadTypeScriptModule();
  cachedTsVersion = tsMod.version;
  return cachedTsVersion;
}

// ─── Compile-time aliases (matching transformers.ts) ───────────────────
const compileAliases: Record<string, string> = Object.fromEntries(
  Object.entries(pathAliases).map(([k, v]) => [k, v.replace(/^\.\//, "")]),
);

// ─── Transformer version — bump on ANY transformer logic change ────────
// 7: dropped the regex "minifier" (see the emit site) in favour of the
//    compiler's own removeComments, which is string- and template-aware.
//    Bumping forces already-compiled collections to be rewritten.
const TRANSFORMER_VERSION = 7;

// ─── Manifest metadata keys ─────────────────────────────────────────────
const MANIFEST_ORDER_KEY = "collectionOrder";
const MANIFEST_STRUCTURE_KEY = "structureNodes";
const MANIFEST_FINGERPRINT_KEY = "__fingerprint";
const MANIFEST_VERSION_KEY = "__version";

// ─── Compiler options used for fingerprinting ─────────────────────────
// Numeric enum values mirror ScriptTarget.ESNext (99), ModuleKind.ESNext (99),
// and ModuleResolutionKind.NodeJs (2) so the fingerprint stays identical without
// eagerly importing the TypeScript compiler on warm cache hits.
const COMPILER_OPTIONS: CompilerOptions = {
  target: 99 as CompilerOptions["target"],
  module: 99 as CompilerOptions["module"],
  moduleResolution: 2 as CompilerOptions["moduleResolution"],
  allowJs: true,
  checkJs: false,
  skipLibCheck: true,
  esModuleInterop: true,
  // Comments are stripped by the compiler, never by a text pass: it is the only
  // component here that knows what a string is.
  removeComments: true,
};

// ─── Compiler fingerprint — invalidates manifest when toolchain changes ─
async function computeFingerprint(): Promise<string> {
  const version = await getTypeScriptVersionFast();
  const input = JSON.stringify({
    ts: version,
    compilerOptions: COMPILER_OPTIONS,
    aliases: compileAliases,
    transformerVersion: TRANSFORMER_VERSION,
  });
  return createHash("sha256").update(input).digest("hex").slice(0, 16);
}

interface LoadedManifest {
  collectionOrder?: Record<string, number>;
  structureNodes?: unknown[];
  entries: Map<string, ManifestEntry>;
  fingerprint?: string;
  version?: number;
}

// ─── Logger ──────────────────────────────────────────────────────────────
// Quiet progress logs in automated test runners (vitest / bun test / CI unit).
function isCompileQuiet(): boolean {
  if ((globalThis as { __SVELTY_QUIET__?: unknown }).__SVELTY_QUIET__ === true) return true;
  const env = typeof process !== "undefined" ? process.env : undefined;
  if (!env) return false;
  // Vitest sets VITEST="true"; also honor mode flags and argv fallbacks.
  if (env.VITEST != null && env.VITEST !== "" && env.VITEST !== "false" && env.VITEST !== "0") {
    return true;
  }
  if (env.TEST_MODE === "true" || env.BUN_TEST === "true" || env.NODE_ENV === "test") {
    return true;
  }
  if (env.CI === "true" && env.COMPILE_VERBOSE !== "true") {
    // CI unit jobs: quiet unless explicitly verbose
    if (env.VITEST != null || env.npm_lifecycle_event?.includes("test")) return true;
  }
  try {
    const argv = process.argv.join(" ");
    if (/\bvitest\b/.test(argv) || /\.test\.[tj]sx?\b/.test(argv)) return true;
  } catch {
    /* ignore */
  }
  return false;
}

const silentLogger: Logger = {
  info: () => {},
  success: () => {},
  warn: () => {},
  error: (msg, err) => console.error(`\x1b[34m[Compile]\x1b[0m \x1b[31m${msg}\x1b[0m`, err),
};

const verboseLogger: Logger = {
  info: (msg) => console.log(`\x1b[34m[Compile]\x1b[0m ${msg}`),
  success: (msg) => console.log(`\x1b[34m[Compile]\x1b[0m \x1b[32m${msg}\x1b[0m`),
  warn: (msg) => console.warn(`\x1b[34m[Compile]\x1b[0m \x1b[33m${msg}\x1b[0m`),
  error: (msg, err) => console.error(`\x1b[34m[Compile]\x1b[0m \x1b[31m${msg}\x1b[0m`, err),
};

function resolveLogger(override?: Logger): Logger {
  if (override) return override;
  return isCompileQuiet() ? silentLogger : verboseLogger;
}

// ─── Normalize manifest paths (Windows-safe, relative keys) ─────────────
function normalizeCompiledJsPath(compiledDir: string, jsPath: string): string {
  const resolvedDir = path.resolve(compiledDir);
  if (path.isAbsolute(jsPath)) return path.normalize(jsPath);

  const normalized = jsPath.replace(/\\/g, "/");
  const compiledDirName = path.basename(resolvedDir);
  // Escape — the build dir name is filesystem-derived and could contain regex metacharacters
  const escapedDirName = compiledDirName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const prefixPattern = new RegExp(`^\\.?/?${escapedDirName}/`);
  const relativeInsideCompiled = normalized.replace(prefixPattern, "");

  if (relativeInsideCompiled !== normalized) {
    return path.resolve(resolvedDir, relativeInsideCompiled.replace(/\//g, path.sep));
  }

  return path.resolve(resolvedDir, jsPath);
}

// ─── Manifest entry type guard ──────────────────────────────────────────
function isManifestEntry(value: unknown): value is ManifestEntry {
  return (
    typeof value === "object" &&
    value !== null &&
    "sourcePath" in value &&
    "sourceHash" in value &&
    typeof (value as ManifestEntry).sourcePath === "string" &&
    typeof (value as ManifestEntry).sourceHash === "string"
  );
}

/**
 * Core compilation function.
 */
export async function compile(options: CompileOptions = {}): Promise<CompilationResult> {
  const startTime = Date.now();
  const logger = resolveLogger(options.logger);

  if (options.tenantId !== undefined && !isValidTenantId(options.tenantId)) {
    throw new Error(`Invalid tenant ID: ${options.tenantId}`);
  }

  // Resolve paths — with tenant-aware fallback
  let resolvedFrom: CompilationResult["resolvedFrom"] = "tenant";
  let userCollections = path.resolve(
    options.userCollections || getCollectionsPath(options.tenantId),
  );
  let compiledCollections = path.resolve(
    options.compiledCollections || getCompiledCollectionsPath(options.tenantId),
  );

  // Smart fallback: bi-directional
  if (options.tenantId !== undefined && !options.userCollections) {
    try {
      const entries = await fs.readdir(userCollections, { withFileTypes: true });
      const hasTsFiles = entries.some((e) => e.isFile() && e.name.endsWith(".ts"));
      if (!hasTsFiles) {
        const flatCollections = path.resolve(getCollectionsPath(undefined));
        const flatEntries = await fs
          .readdir(flatCollections, { withFileTypes: true })
          .catch(() => []);
        if (flatEntries.some((e) => e.isFile() && e.name.endsWith(".ts"))) {
          logger.warn(
            `[Compile] ⚠️  Multi-tenant mode: tenant path empty, falling back to flat ${flatCollections}`,
          );
          logger.warn(
            `[Compile] ⚠️  Run migration to move collections to config/${options.tenantId}/collections/`,
          );
          userCollections = flatCollections;
          compiledCollections = path.resolve(
            options.compiledCollections || getCompiledCollectionsPath(options.tenantId),
          );
          resolvedFrom = "tenant-fallback";
        }
      }
    } catch {
      resolvedFrom = "tenant-fallback";
    }
  }

  if ((options.tenantId === undefined || options.tenantId === null) && !options.userCollections) {
    try {
      const flatEntries = await fs
        .readdir(userCollections, { withFileTypes: true })
        .catch(() => []);
      const hasFlatTsFiles = flatEntries.some((e) => e.isFile() && e.name.endsWith(".ts"));
      if (!hasFlatTsFiles) {
        const configDir = path.resolve(process.cwd(), "config");
        const configEntries = await fs.readdir(configDir, { withFileTypes: true }).catch(() => []);
        for (const entry of configEntries) {
          if (!entry.isDirectory() || entry.name === "collections") continue;
          const tenantColDir = path.join(configDir, entry.name, "collections");
          try {
            const tenantEntries = await fs.readdir(tenantColDir, { withFileTypes: true });
            if (tenantEntries.some((e) => e.isFile() && e.name.endsWith(".ts"))) {
              logger.warn(
                `[Compile] ⚠️  Single-tenant mode: collections found in config/${entry.name}/collections/`,
              );
              userCollections = path.resolve(tenantColDir);
              compiledCollections = path.resolve(
                options.compiledCollections || getCompiledCollectionsPath(entry.name),
              );
              resolvedFrom = "flat-fallback";
              break;
            }
          } catch {
            /* skip */
          }
        }
      } else {
        resolvedFrom = "flat";
      }
    } catch {
      /* skip */
    }
  }

  if (options.tenantId === undefined && resolvedFrom !== "flat-fallback") {
    resolvedFrom = "flat";
  }

  // Adaptive concurrency: from the shared hardware profile (75% of cores, floor 4)
  const concurrencyLimit = options.concurrency || getHardwareProfile().compileConcurrency;

  const result: CompilationResult = {
    processed: 0,
    skipped: 0,
    errors: [],
    duration: 0,
    orphanedFiles: [],
    schemaWarnings: [],
    resolvedFrom,
    changedJsPaths: [],
    changedSourceFiles: [],
    noOp: true,
  };

  // Compute fingerprint for cache invalidation
  const fingerprint = await computeFingerprint();

  try {
    // 1. Ensure directories exist
    await fs.mkdir(userCollections, { recursive: true });
    await fs.mkdir(compiledCollections, { recursive: true });

    // 2. Load manifest for change detection
    const {
      entries: manifest,
      collectionOrder,
      structureNodes,
      fingerprint: existingFingerprint,
    } = await loadManifest(compiledCollections);

    // 2a. Fingerprint check — invalidate entire manifest if toolchain changed
    if (existingFingerprint && existingFingerprint !== fingerprint) {
      logger.warn(
        `[Compile] Compiler fingerprint changed (was ${existingFingerprint.slice(0, 8)}… → ${fingerprint.slice(0, 8)}…). Full rebuild.`,
      );
      manifest.clear();
    }

    // A folder created under config/collections becomes a category even when
    // it has no .ts file yet. The Vite watcher calls this compile on addDir.
    const discoveredDirs = (await listCategoryRelativeDirs(userCollections)).filter(
      (relative) => isBenchmarkRuntime() || !isBenchmarkRelativePath(relative),
    );
    let manifestStructure = mergeDiscoveredCategories(structureNodes, discoveredDirs);
    const structureChanged = !categoryPathsEqual(structureNodes, manifestStructure);
    const categoryNodes = categoryNodesFromUnknown(manifestStructure);
    const categoryKeep = categoryKeepDirs(categoryNodes);
    await ensureCategoryDirectories(categoryNodes, [userCollections, compiledCollections]);

    // 3. Discover source files (recursive walk)
    let sourceFiles = await getTypescriptAndJavascriptFiles(userCollections);

    // 2e. Exclude .d.ts files, filter benchmark fixtures
    sourceFiles = sourceFiles.filter(
      (rp) => !rp.endsWith(".d.ts") && !rp.endsWith(".d.mts") && !rp.endsWith(".d.cts"),
    );

    if (!isBenchmarkRuntime()) {
      // Only compile test-collections if explicitly requested via options.userCollections
      const isExplicitTestTarget = options.userCollections
        ? options.userCollections.includes("test-collections")
        : false;
      sourceFiles = sourceFiles.filter(
        (rp) =>
          (isExplicitTestTarget || !isBenchmarkRelativePath(rp)) &&
          !isBenchmarkArtifact(path.basename(rp)),
      );
    }

    // 2e. Detect output-path collisions (foo.ts + foo/index.ts both → foo.js)
    detectOutputCollisions(sourceFiles, userCollections, logger);

    if (sourceFiles.length === 0) {
      // 1a: Only clean orphaned on full builds (no targetFile)
      if (!options.targetFile) {
        await removeOrphanedFiles(manifest, new Set(), result);
        await removeEmptyDirs(compiledCollections, categoryKeep);
      }
      await saveManifest(
        compiledCollections,
        manifest,
        collectionOrder,
        manifestStructure,
        fingerprint,
      );
      result.duration = Date.now() - startTime;
      result.noOp = !structureChanged;
      result.structureChanged = structureChanged;
      logger.info("Compilation completed: 0 files found");
      return result;
    }

    // Create output directory structure mirroring source
    await createOutputDirectories(sourceFiles, compiledCollections);

    // Pre-compute a source-path lookup map for O(1) targetFile matching
    const sourceFileMap = new Map<string, string>();
    for (const rp of sourceFiles) {
      sourceFileMap.set(path.normalize(path.join(userCollections, rp)), rp);
    }

    const processedJsPaths = new Set<string>();

    // 2d: Build hash → manifest entry map with tenant-qualified keys
    const tenantQualifier = options.tenantId ?? "global";
    const hashToManifestEntry = new Map<string, { targetPath: string; entry: ManifestEntry }>();
    for (const [jsPath, entry] of manifest) {
      const key = `${tenantQualifier}:${entry.sourceHash}`;
      if (!hashToManifestEntry.has(key)) {
        hashToManifestEntry.set(key, { targetPath: jsPath, entry });
      }
    }

    // ─── Worker pool: index-based cursor (O(1) dequeue) ──────────────────
    let cursor = 0;
    // 🚀 Performance: Cache shared dependency reads/hashes across worker tasks
    const depHashCache = new Map<string, string>();

    const worker = async () => {
      while (cursor < sourceFiles.length) {
        const idx = cursor++;
        const relativePath = sourceFiles[idx];
        if (!relativePath) break;

        // Optional per-file filter
        if (options.targetFile) {
          const normTarget = path.normalize(options.targetFile);
          const normFile = path.normalize(path.join(userCollections, relativePath));
          if (!normFile.endsWith(normTarget) && !normTarget.endsWith(relativePath)) continue;
        }

        const sourcePath = path.join(userCollections, relativePath);
        const relativeDir = path.dirname(relativePath);
        const fileNameWithoutExt = path.basename(relativePath, path.extname(relativePath));
        const targetPath = path.resolve(
          compiledCollections,
          relativeDir,
          `${fileNameWithoutExt}.js`,
        );

        try {
          const content = await fs.readFile(sourcePath, "utf8");
          const sourceHash = fastHash(content);

          // Quick skip: hash + tenant match + output exists + deps unchanged
          const existing = manifest.get(targetPath);

          // 1c: Normalize both sides with ?? null
          const sameTenant = (existing?.tenantId ?? null) === (options.tenantId ?? null);

          let outputExists = false;
          // Only stat if hash matches — saves syscalls on the common recompile path
          if (existing?.sourceHash === sourceHash && sameTenant) {
            try {
              await fs.access(targetPath);
              outputExists = true;
            } catch {
              /* file not found */
            }
          }

          // 2b: Dependency check — recompile if any imported helper changed
          let depsChanged = false;
          if (outputExists && existing?.deps?.length) {
            for (const depRel of existing.deps) {
              const depPath = path.join(userCollections, depRel);
              try {
                let depHash = depHashCache.get(depPath);
                if (!depHash) {
                  const depContent = await fs.readFile(depPath, "utf8");
                  depHash = fastHash(depContent);
                  depHashCache.set(depPath, depHash);
                }
                const depExisting = manifest.get(
                  path.resolve(compiledCollections, path.dirname(relativePath), depRel),
                );
                // If the dep has a different hash than what we recorded (or no entry),
                // it was recompiled in a previous run → this file needs recompile too
                if (!depExisting || depExisting.sourceHash !== depHash) {
                  depsChanged = true;
                  break;
                }
              } catch {
                /* dep may not exist yet — recompile to be safe */
              }
            }
          }

          if (outputExists && existing?.sourceHash === sourceHash && sameTenant && !depsChanged) {
            result.skipped++;
            processedJsPaths.add(targetPath);
            continue;
          }

          // 4. Resolve stable ID from hash to handle renames gracefully
          let stableId: string | undefined;
          const hashKey = `${tenantQualifier}:${sourceHash}`;
          const hashMatch = hashToManifestEntry.get(hashKey);
          if (hashMatch && hashMatch.targetPath !== targetPath) {
            const oldBaseName = path.basename(hashMatch.targetPath, ".js");
            stableId = oldBaseName.toLowerCase().replace(/[^a-z0-9]/g, "");
            logger.info(
              `[Compile] Detected rename: ${path.basename(relativePath)} (was ${oldBaseName}) — preserving _id`,
            );
          }

          // 2b: Load TypeScript compiler + AST transformers ONLY on cache misses
          const [tsMod, transformersMod] = await Promise.all([
            loadTypeScriptModule(),
            loadTransformersModule(),
          ]);

          // 2b: Extract dependencies from source
          const deps = extractDependencies(
            tsMod.preProcessFile,
            content,
            relativePath,
            userCollections,
          );

          // 5. Transform & compile with single-pass composite transformer
          const compositeTransformer = transformersMod.createCompositeTransformer(
            options.tenantId,
            stableId,
          );
          const compilation = tsMod.transpileModule(content, {
            compilerOptions: COMPILER_OPTIONS,
            transformers: { before: [compositeTransformer] },
            fileName: sourcePath,
          });

          // Emit as compiled. Comments are already gone (COMPILER_OPTIONS
          // .removeComments); the regex "minifier" that used to squash this text
          // did not know what a string was and silently rewrote data —
          // `"src/**/*.ts"` became `"src*.ts"`, `"a/*b*/c"` became `"ac"`, and
          // any `//` inside a string (a URL default) truncated the rest of its
          // line into a syntax error. The compaction it bought is not worth
          // re-earning with a real minifier: these files emit at ~300 bytes.
          assertLiveDataWriteAllowed(targetPath);
          // Crash-safe: temp + rename (same helper as manifest)
          await atomicWriteFile(targetPath, compilation.outputText);

          manifest.set(targetPath, {
            sourcePath: relativePath,
            sourceHash,
            compiledAt: Date.now(),
            tenantId: options.tenantId ?? undefined,
            deps,
          });

          result.processed++;
          result.changedJsPaths.push(targetPath);
          result.changedSourceFiles.push(relativePath);
          processedJsPaths.add(targetPath);
          logger.info(`Compiled ${relativePath}`);
        } catch (err) {
          result.errors.push({ file: relativePath, error: err as Error });
          logger.error(`Failed to compile ${relativePath}`, err);

          // 1b: Preserve last-good output — re-add to processed set so
          // orphan cleanup doesn't delete the previously-valid compiled file
          if (manifest.has(targetPath)) {
            processedJsPaths.add(targetPath);
          }
        }
      }
    };

    const poolSize = Math.min(concurrencyLimit, sourceFiles.length);
    const workers = Array.from({ length: poolSize }, () => worker());
    await Promise.all(workers);

    // 5. Orphaned file cleanup — FULL BUILDS ONLY (1a)
    if (!options.targetFile) {
      await removeOrphanedFiles(manifest, processedJsPaths, result);
    }

    // 6. Empty directory cleanup (builder category directories stay)
    await removeEmptyDirs(compiledCollections, categoryKeep);

    // 7. Persist manifest (with fingerprint)
    await saveManifest(
      compiledCollections,
      manifest,
      collectionOrder,
      manifestStructure,
      fingerprint,
    );

    result.duration = Date.now() - startTime;
    result.structureChanged = structureChanged;
    result.noOp =
      result.processed === 0 &&
      result.errors.length === 0 &&
      result.orphanedFiles.length === 0 &&
      !structureChanged;
    logger.success?.(
      `Compilation completed: ${result.processed} processed, ${result.skipped} skipped, ${result.orphanedFiles.length} orphaned (${result.duration}ms)`,
    );

    return result;
  } catch (error) {
    logger.error("Compilation failed", error);
    throw error;
  }
}

// ─── Dependency extraction ──────────────────────────────────────────────
function extractDependencies(
  preProcessFile: TypeScriptModule["preProcessFile"],
  content: string,
  _relativePath: string,
  userCollections: string,
): string[] {
  try {
    const info = preProcessFile(content, true, true);
    const deps: string[] = [];
    const seen = new Set<string>();
    for (const ref of info.importedFiles) {
      const depRel = path.relative(userCollections, ref.fileName).replace(/\\/g, "/");
      if (depRel && !depRel.startsWith("..") && !seen.has(depRel)) {
        seen.add(depRel);
        deps.push(depRel);
      }
    }
    return deps;
  } catch {
    return [];
  }
}

// ─── Output collision detection ─────────────────────────────────────────
function detectOutputCollisions(
  sourceFiles: string[],
  _userCollections: string,
  logger: Logger,
): void {
  const targetMap = new Map<string, string[]>();
  for (const rp of sourceFiles) {
    const ext = path.extname(rp);
    const target = rp.slice(0, rp.length - ext.length) + ".js";
    const existing = targetMap.get(target);
    if (existing) {
      logger.warn(
        `[Compile] ⚠️  Output collision: ${existing.join(", ")} both target ${target} — last write wins`,
      );
      existing.push(rp);
    } else {
      targetMap.set(target, [rp]);
    }
  }
}

// ─── Manifest load ──────────────────────────────────────────────────────
async function loadManifest(dir: string): Promise<LoadedManifest> {
  const manifestPath = path.join(dir, ".compilation-manifest.json");
  const resolvedDir = path.resolve(dir);
  try {
    const raw = JSON.parse(await fs.readFile(manifestPath, "utf8")) as Record<string, unknown>;
    const collectionOrder =
      raw[MANIFEST_ORDER_KEY] &&
      typeof raw[MANIFEST_ORDER_KEY] === "object" &&
      !Array.isArray(raw[MANIFEST_ORDER_KEY])
        ? (raw[MANIFEST_ORDER_KEY] as Record<string, number>)
        : undefined;
    const structureNodes = Array.isArray(raw[MANIFEST_STRUCTURE_KEY])
      ? raw[MANIFEST_STRUCTURE_KEY]
      : undefined;
    const fingerprint =
      typeof raw[MANIFEST_FINGERPRINT_KEY] === "string"
        ? (raw[MANIFEST_FINGERPRINT_KEY] as string)
        : undefined;
    const version =
      typeof raw[MANIFEST_VERSION_KEY] === "number"
        ? (raw[MANIFEST_VERSION_KEY] as number)
        : undefined;

    const entries = new Map<string, ManifestEntry>();
    for (const [key, value] of Object.entries(raw)) {
      if (
        key === MANIFEST_ORDER_KEY ||
        key === MANIFEST_STRUCTURE_KEY ||
        key === MANIFEST_FINGERPRINT_KEY ||
        key === MANIFEST_VERSION_KEY
      )
        continue;
      if (!isManifestEntry(value)) continue;
      entries.set(normalizeCompiledJsPath(resolvedDir, key), value);
    }
    return { entries, collectionOrder, structureNodes, fingerprint, version };
  } catch {
    return { entries: new Map() };
  }
}

// ─── Manifest save (atomic write) ───────────────────────────────────────
// OWNERSHIP CONTRACT (single writer per section):
//   - compiler owns: per-file entries + `__fingerprint` + `__version`
//   - reconciler owns: `collectionOrder` + `structureNodes` (collection-order.server.ts)
// Both writers persist atomically via `atomicWriteJson`. This function writes
// only the compiler-owned section plus the already-loaded order/structure —
// it never re-reads the file here, so a reconciler write between `loadManifest`
// and this save cannot be silently merged or clobbered.
async function saveManifest(
  dir: string,
  manifest: Map<string, ManifestEntry>,
  collectionOrder?: Record<string, number>,
  structureNodes?: unknown[],
  fingerprint?: string,
) {
  const manifestPath = path.join(dir, ".compilation-manifest.json");
  const payload: Record<string, unknown> = Object.fromEntries(manifest);

  if (fingerprint) payload[MANIFEST_FINGERPRINT_KEY] = fingerprint;
  payload[MANIFEST_VERSION_KEY] = TRANSFORMER_VERSION;

  if (collectionOrder && Object.keys(collectionOrder).length > 0) {
    payload[MANIFEST_ORDER_KEY] = collectionOrder;
  }
  if (structureNodes?.length) {
    payload[MANIFEST_STRUCTURE_KEY] = structureNodes;
  }

  assertLiveDataWriteAllowed(manifestPath);

  // Windows-safe atomic write (EPERM on rename under parallel Playwright workers)
  await atomicWriteJson(manifestPath, payload);
}

// ─── File discovery (recursive, excludes .d.ts) ─────────────────────────
async function getTypescriptAndJavascriptFiles(dir: string): Promise<string[]> {
  const files: string[] = [];

  async function walk(currentDir: string) {
    const entries = await fs.readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        const name = entry.name;
        // 2e: Exclude .d.ts files and only include .ts/.js
        if (
          (name.endsWith(".ts") || name.endsWith(".js")) &&
          !name.endsWith(".d.ts") &&
          !name.endsWith(".d.mts") &&
          !name.endsWith(".d.cts")
        ) {
          files.push(path.relative(dir, fullPath));
        }
      }
    }
  }

  await walk(dir);
  return files;
}

// ─── Output directory creation (mirrors source tree) ────────────────────
async function createOutputDirectories(files: string[], baseDir: string) {
  const dirs = new Set(files.map((f) => path.dirname(path.join(baseDir, f))));
  await Promise.all(Array.from(dirs, (d) => fs.mkdir(d, { recursive: true })));
}

// ─── Orphaned file cleanup ──────────────────────────────────────────────
async function removeOrphanedFiles(
  manifest: Map<string, ManifestEntry>,
  processed: Set<string>,
  result: CompilationResult,
) {
  for (const [jsPath] of manifest) {
    if (!processed.has(jsPath)) {
      try {
        await fs.unlink(jsPath);
      } catch {
        /* race condition or already deleted */
      }
      result.orphanedFiles.push(jsPath);
      manifest.delete(jsPath);
    }
  }
}

// ─── Empty directory cleanup (post-orphan sweep) ────────────────────────
async function removeEmptyDirs(
  baseDir: string,
  keep: Set<string> = new Set(),
  root = baseDir,
): Promise<void> {
  try {
    const entries = await fs.readdir(baseDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const fullPath = path.join(baseDir, entry.name);
      await removeEmptyDirs(fullPath, keep, root);
      const relative = path.relative(root, fullPath).replace(/\\/g, "/");
      if (keep.has(relative)) continue;
      try {
        if ((await fs.readdir(fullPath)).length === 0) {
          await fs.rmdir(fullPath);
        }
      } catch {
        /* skip unreadable */
      }
    }
  } catch {
    /* skip unreadable */
  }
}
