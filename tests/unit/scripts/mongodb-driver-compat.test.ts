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

import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  collectPolicyFiles,
  createPolicyScan,
  POLICY_REPO_ROOT,
  readPolicyRepoJson,
} from "./scripts-policy-test-fixtures";

const ROOT = POLICY_REPO_ROOT;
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

function collectTsFiles(dir: string): string[] {
  return collectPolicyFiles(dir, [".ts", ".mts"], { skipDirs: SKIP_DIRS });
}

const packageJson = readPolicyRepoJson<PackageJson>("package.json");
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

// One walk + read per tree, shared across every rule below.
const adapterScan = createPolicyScan(collectTsFiles(ADAPTER_DIR));
const codeScan = createPolicyScan([...collectTsFiles(SRC_DIR), ...collectTsFiles(SCRIPTS_DIR)]);
const docsScan = createPolicyScan(
  collectPolicyFiles(DOCS_DIR, [".md", ".mdx"], { skipDirs: SKIP_DIRS }),
);

describe("MongoDB driver v8 compatibility boundary", () => {
  it("declares top-level mongodb v8 alongside Mongoose v9", () => {
    expect(packageJson.optionalDependencies?.mongodb).toMatch(/^\^8\./);
    expect(packageJson.optionalDependencies?.mongoose).toMatch(/^\^9\./);
  });

  it("keeps Mongoose 9.x on its installed nested mongodb 7.9.x runtime driver until upstream v8 support", () => {
    expect(existsSync(mongoosePackagePath)).toBe(true);
    const mongoosePackage = readPolicyRepoJson<InstalledPackageJson>(
      "node_modules/mongoose/package.json",
    );
    expect(mongoosePackage.version).toMatch(/^9\./);
    expect(mongoosePackage.dependencies?.mongodb).toBe("~7.9");

    expect(existsSync(nestedMongodbPackagePath)).toBe(true);
    const nestedMongodbPackage = readPolicyRepoJson<InstalledPackageJson>(
      "node_modules/mongoose/node_modules/mongodb/package.json",
    );
    expect(nestedMongodbPackage.version).toMatch(/^7\.9\.\d+$/);

    expect(existsSync(mongodbPackagePath)).toBe(true);
    const mongodbPackage = readPolicyRepoJson<InstalledPackageJson>(
      "node_modules/mongodb/package.json",
    );
    expect(Number(mongodbPackage.version?.split(".")[0])).toBeGreaterThanOrEqual(8);
  });

  it("keeps src/databases/mongodb Mongoose-only with no direct mongodb imports", () => {
    expect(adapterScan.matching(DIRECT_MONGODB_IMPORT_RE)).toEqual([]);
  });

  it("uses no API removed by MongoDB driver 8 anywhere in src/ or scripts/", () => {
    expect(codeScan.matching(REMOVED_DRIVER_8_API_RE)).toEqual([]);
  });

  it("keeps the raw benchmark engine as the only direct mongodb driver consumer", () => {
    expect(codeScan.matching(DIRECT_MONGODB_IMPORT_RE)).toEqual([
      "scripts/benchmark-matrix/raw-db-ceiling.ts",
    ]);
  });

  it("does not expose a legacy database bypass in adapters or docs", () => {
    expect(codeScan.matching(LEGACY_DB_BYPASS_RE)).toEqual([]);
    expect(docsScan.matching(LEGACY_DB_BYPASS_RE)).toEqual([]);
  });
});
