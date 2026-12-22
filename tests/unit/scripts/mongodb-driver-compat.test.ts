/**
 * @file tests/unit/scripts/mongodb-driver-compat.test.ts
 * @description Pins the MongoDB adapter dependency split and the driver v8
 * breaking-change audit so the runtime driver path cannot drift silently.
 *
 * Features:
 * - Top-level optional `mongodb` is v8 while the adapter stays Mongoose-only
 * - Mongoose's nested driver remains the runtime path (spec `~7.9`, installed 7.9.x) until upstream supports v8
 * - No removed driver-8 API (`allowUnknownIndexOptions`, `new_collection`, `SelectServerOptions`)
 * - `scripts/benchmark-matrix/raw-db-ceiling.ts` is the sole direct driver consumer
 * - No legacy database escape hatch exists in adapters or docs
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const SRC_DIR = join(ROOT, "src");
const SCRIPTS_DIR = join(ROOT, "scripts");
const DOCS_DIR = join(ROOT, "docs");
const ADAPTER_DIR = join(SRC_DIR, "databases", "mongodb");

const DIRECT_MONGODB_IMPORT_RE = /(?:from\s+|import\(\s*|require\(\s*)["']mongodb["']/;
const REMOVED_DRIVER_8_API_RE =
  /\b(?:allowUnknownIndexOptions|new_collection|SelectServerOptions)\b/;
const LEGACY_DB_BYPASS_RE = /SVELTY_ALLOW_LEGACY_DB/;
const SKIP_DIRS = new Set(["node_modules", "generated", "paraglide", "dist", "build"]);

interface PackageJson {
  optionalDependencies?: Record<string, string>;
}

interface InstalledPackageJson {
  version?: string;
  dependencies?: Record<string, string>;
}

function readJson<T>(filePath: string): T {
  return JSON.parse(readFileSync(filePath, "utf8")) as T;
}

function collectFiles(dir: string, extensions: readonly string[], out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) collectFiles(join(dir, entry.name), extensions, out);
    } else if (entry.isFile() && extensions.some((ext) => entry.name.endsWith(ext))) {
      out.push(join(dir, entry.name));
    }
  }
  return out;
}

function collectTsFiles(dir: string, out: string[] = []): string[] {
  return collectFiles(dir, [".ts", ".mts"], out);
}

function findOffenders(files: string[], pattern: RegExp): string[] {
  return files
    .filter((file) => pattern.test(readFileSync(file, "utf8")))
    .map((file) => relative(ROOT, file).replaceAll("\\", "/"));
}

const packageJson = readJson<PackageJson>(join(ROOT, "package.json"));
const mongoosePackagePath = join(ROOT, "node_modules", "mongoose", "package.json");
const nestedMongodbPackagePath = join(
  ROOT,
  "node_modules",
  "mongoose",
  "node_modules",
  "mongodb",
  "package.json",
);
const mongodbPackagePath = join(ROOT, "node_modules", "mongodb", "package.json");

describe("MongoDB driver v8 compatibility boundary", () => {
  it("declares top-level mongodb v8 alongside Mongoose v9", () => {
    expect(packageJson.optionalDependencies?.mongodb).toMatch(/^\^8\./);
    expect(packageJson.optionalDependencies?.mongoose).toMatch(/^\^9\./);
  });

  it("keeps Mongoose 9.x on its installed nested mongodb 7.9.x runtime driver until upstream v8 support", () => {
    expect(existsSync(mongoosePackagePath)).toBe(true);
    const mongoosePackage = readJson<InstalledPackageJson>(mongoosePackagePath);
    expect(mongoosePackage.version).toMatch(/^9\./);
    expect(mongoosePackage.dependencies?.mongodb).toBe("~7.9");

    expect(existsSync(nestedMongodbPackagePath)).toBe(true);
    const nestedMongodbPackage = readJson<InstalledPackageJson>(nestedMongodbPackagePath);
    expect(nestedMongodbPackage.version).toMatch(/^7\.9\.\d+$/);

    expect(existsSync(mongodbPackagePath)).toBe(true);
    const mongodbPackage = readJson<InstalledPackageJson>(mongodbPackagePath);
    expect(Number(mongodbPackage.version?.split(".")[0])).toBeGreaterThanOrEqual(8);
  });

  it("keeps src/databases/mongodb Mongoose-only with no direct mongodb imports", () => {
    expect(findOffenders(collectTsFiles(ADAPTER_DIR), DIRECT_MONGODB_IMPORT_RE)).toEqual([]);
  });

  it("uses no API removed by MongoDB driver 8 anywhere in src/ or scripts/", () => {
    const files = [...collectTsFiles(SRC_DIR), ...collectTsFiles(SCRIPTS_DIR)];
    expect(findOffenders(files, REMOVED_DRIVER_8_API_RE)).toEqual([]);
  });

  it("keeps the raw benchmark engine as the only direct mongodb driver consumer", () => {
    const files = [...collectTsFiles(SRC_DIR), ...collectTsFiles(SCRIPTS_DIR)];
    expect(findOffenders(files, DIRECT_MONGODB_IMPORT_RE)).toEqual([
      "scripts/benchmark-matrix/raw-db-ceiling.ts",
    ]);
  });

  it("does not expose a legacy database bypass in adapters or docs", () => {
    const codeFiles = [...collectTsFiles(SRC_DIR), ...collectTsFiles(SCRIPTS_DIR)];
    const docFiles = collectFiles(DOCS_DIR, [".md", ".mdx"]);

    expect(findOffenders(codeFiles, LEGACY_DB_BYPASS_RE)).toEqual([]);
    expect(findOffenders(docFiles, LEGACY_DB_BYPASS_RE)).toEqual([]);
  });
});
