/**
 * @file scripts/release/generate-trust-manifest.ts
 * @description Generates a machine-verifiable release trust telemetry manifest with canonical SHA-256 integrity.
 *
 * Features:
 * - Captures release version, git commit SHA, and CycloneDX SBOM SHA-256 digest
 * - Summarizes P0 coverage budget, security mutation floors, API contract baseline, and 4-DB parity matrix
 * - Computes canonical sorted-key JSON SHA-256 digest for tamper-evident verification
 * - Exports pure helpers (`buildTrustManifest`, `verifyTrustManifestIntegrity`) for deterministic testing
 */

import { execFileSync } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const DATABASE_PARITY_MATRIX = ["sqlite", "postgresql", "mariadb", "mongodb"] as const;

export type SupportedDatabaseEngine = (typeof DATABASE_PARITY_MATRIX)[number];

export interface TrustManifestSbom {
  path: string;
  present: boolean;
  sha256: string | null;
  bomFormat: string | null;
  specVersion: string | null;
  componentCount: number | null;
}

export interface TrustManifestCoverageSummary {
  generatedAt: string;
  tolerance: number;
  totalStatements: number;
  coveredStatements: number;
  statementPercent: number;
  linePercent: number;
  areaCount: number;
}

export interface TrustManifestMutationSummary {
  version: number;
  updatedAt: string;
  defaultFloor: number;
  floorCount: number;
  minFloor: number;
  maxFloor: number;
}

export interface TrustManifestApiContractSummary {
  version: number;
  generatedAt: string;
  restRouteCount: number;
  endpointPermissionCount: number;
  graphqlTypeCount: number;
  sha256: string;
}

export interface TrustManifestVerification {
  coverageBudget: TrustManifestCoverageSummary | null;
  securityMutationFloors: TrustManifestMutationSummary | null;
  apiContractBaseline: TrustManifestApiContractSummary | null;
  databaseParityMatrix: readonly SupportedDatabaseEngine[];
}

export interface TrustManifestPayload {
  schemaVersion: "1.0.0";
  version: string;
  generatedAt: string;
  gitCommit: string;
  sbom: TrustManifestSbom;
  verification: TrustManifestVerification;
}

export interface TrustManifestIntegrity {
  algorithm: "sha256";
  canonicalization: "sorted-keys-json";
  digest: string;
}

export interface ReleaseTrustManifest extends TrustManifestPayload {
  integrity: TrustManifestIntegrity;
}

export interface TrustManifestVerificationResult {
  valid: boolean;
  expectedDigest: string;
  actualDigest: string;
}

export interface BuildTrustManifestOptions {
  rootDir?: string;
  generatedAt?: string;
  gitCommit?: string;
  sbomPath?: string;
  coverageBudgetPath?: string;
  mutationFloorsPath?: string;
  apiContractBaselinePath?: string;
}

interface PackageJsonShape {
  version?: unknown;
}

interface SbomJsonShape {
  bomFormat?: unknown;
  specVersion?: unknown;
  components?: unknown;
}

interface CoverageBudgetShape {
  generatedAt?: unknown;
  tolerance?: unknown;
  areas?: Record<string, unknown>;
  total?: {
    statements?: unknown;
    coveredStatements?: unknown;
    percent?: unknown;
    linePercent?: unknown;
  };
}

interface MutationFloorsShape {
  version?: unknown;
  updated_at?: unknown;
  default?: unknown;
  floors?: Record<string, unknown>;
}

interface ApiContractBaselineShape {
  version?: unknown;
  generatedAt?: unknown;
  restRoutes?: Record<string, unknown>;
  endpointPermissions?: unknown;
  graphql?: {
    types?: unknown;
  };
}

function sha256Hex(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

export function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const sortedKeys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  const entries = sortedKeys.map(
    (key) => `${JSON.stringify(key)}:${canonicalizeJson(record[key])}`,
  );
  return `{${entries.join(",")}}`;
}

function computePayloadDigest(payload: TrustManifestPayload): string {
  return sha256Hex(canonicalizeJson(payload));
}

function resolveGitCommit(rootDir: string, override?: string): string {
  if (override && override.trim().length > 0) {
    return override.trim();
  }
  const envSha = process.env.GITHUB_SHA?.trim();
  if (envSha) {
    return envSha;
  }
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: rootDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    // catch-allow: git binary or .git metadata may be absent in release tarballs
    return "unknown";
  }
}

function readJsonFile<T>(filePath: string): { raw: Buffer; parsed: T } | null {
  if (!existsSync(filePath)) {
    return null;
  }
  const raw = readFileSync(filePath);
  const parsed = JSON.parse(raw.toString("utf8")) as T;
  return { raw, parsed };
}

function readSbomSummary(rootDir: string, relPath: string): TrustManifestSbom {
  const fullPath = resolve(rootDir, relPath);
  const file = readJsonFile<SbomJsonShape>(fullPath);
  if (!file) {
    return {
      path: relPath,
      present: false,
      sha256: null,
      bomFormat: null,
      specVersion: null,
      componentCount: null,
    };
  }
  return {
    path: relPath,
    present: true,
    sha256: sha256Hex(file.raw),
    bomFormat: typeof file.parsed.bomFormat === "string" ? file.parsed.bomFormat : null,
    specVersion: typeof file.parsed.specVersion === "string" ? file.parsed.specVersion : null,
    componentCount: Array.isArray(file.parsed.components) ? file.parsed.components.length : null,
  };
}

function readCoverageSummary(
  rootDir: string,
  relPath: string,
): TrustManifestCoverageSummary | null {
  const file = readJsonFile<CoverageBudgetShape>(resolve(rootDir, relPath));
  if (!file) {
    return null;
  }
  const { parsed } = file;
  return {
    generatedAt: typeof parsed.generatedAt === "string" ? parsed.generatedAt : "unknown",
    tolerance: typeof parsed.tolerance === "number" ? parsed.tolerance : 0,
    totalStatements: typeof parsed.total?.statements === "number" ? parsed.total.statements : 0,
    coveredStatements:
      typeof parsed.total?.coveredStatements === "number" ? parsed.total.coveredStatements : 0,
    statementPercent: typeof parsed.total?.percent === "number" ? parsed.total.percent : 0,
    linePercent: typeof parsed.total?.linePercent === "number" ? parsed.total.linePercent : 0,
    areaCount:
      parsed.areas && typeof parsed.areas === "object" ? Object.keys(parsed.areas).length : 0,
  };
}

function readMutationSummary(
  rootDir: string,
  relPath: string,
): TrustManifestMutationSummary | null {
  const file = readJsonFile<MutationFloorsShape>(resolve(rootDir, relPath));
  if (!file) {
    return null;
  }
  const { parsed } = file;
  const floorValues =
    parsed.floors && typeof parsed.floors === "object"
      ? Object.values(parsed.floors).filter((v): v is number => typeof v === "number")
      : [];
  const defaultFloor = typeof parsed.default === "number" ? parsed.default : 0;
  return {
    version: typeof parsed.version === "number" ? parsed.version : 1,
    updatedAt: typeof parsed.updated_at === "string" ? parsed.updated_at : "unknown",
    defaultFloor,
    floorCount: floorValues.length,
    minFloor: floorValues.length > 0 ? Math.min(...floorValues) : defaultFloor,
    maxFloor: floorValues.length > 0 ? Math.max(...floorValues) : defaultFloor,
  };
}

function readApiContractSummary(
  rootDir: string,
  relPath: string,
): TrustManifestApiContractSummary | null {
  const file = readJsonFile<ApiContractBaselineShape>(resolve(rootDir, relPath));
  if (!file) {
    return null;
  }
  const { parsed, raw } = file;
  const restRouteCount =
    parsed.restRoutes && typeof parsed.restRoutes === "object"
      ? Object.keys(parsed.restRoutes).length
      : 0;
  const endpointPermissionCount = Array.isArray(parsed.endpointPermissions)
    ? parsed.endpointPermissions.length
    : 0;
  const graphqlTypeCount = Array.isArray(parsed.graphql?.types) ? parsed.graphql.types.length : 0;
  return {
    version: typeof parsed.version === "number" ? parsed.version : 1,
    generatedAt: typeof parsed.generatedAt === "string" ? parsed.generatedAt : "unknown",
    restRouteCount,
    endpointPermissionCount,
    graphqlTypeCount,
    sha256: sha256Hex(raw),
  };
}

export function buildTrustManifest(options: BuildTrustManifestOptions = {}): ReleaseTrustManifest {
  const rootDir = resolve(options.rootDir ?? process.cwd());
  const pkgFile = readJsonFile<PackageJsonShape>(resolve(rootDir, "package.json"));
  const version = typeof pkgFile?.parsed.version === "string" ? pkgFile.parsed.version : "0.0.0";

  const payload: TrustManifestPayload = {
    schemaVersion: "1.0.0",
    version,
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    gitCommit: resolveGitCommit(rootDir, options.gitCommit),
    sbom: readSbomSummary(rootDir, options.sbomPath ?? "sbom.json"),
    verification: {
      coverageBudget: readCoverageSummary(
        rootDir,
        options.coverageBudgetPath ?? "scripts/test/coverage-budget.json",
      ),
      securityMutationFloors: readMutationSummary(
        rootDir,
        options.mutationFloorsPath ?? "scripts/security/security-mutation-floors.json",
      ),
      apiContractBaseline: readApiContractSummary(
        rootDir,
        options.apiContractBaselinePath ?? "scripts/check/baselines/api-contract-baseline.json",
      ),
      databaseParityMatrix: [...DATABASE_PARITY_MATRIX],
    },
  };

  return {
    ...payload,
    integrity: {
      algorithm: "sha256",
      canonicalization: "sorted-keys-json",
      digest: computePayloadDigest(payload),
    },
  };
}

export function verifyTrustManifestIntegrity(
  manifest: ReleaseTrustManifest,
): TrustManifestVerificationResult {
  const { integrity, ...payload } = manifest;
  const expectedDigest = computePayloadDigest(payload);
  const actualDigest = typeof integrity?.digest === "string" ? integrity.digest : "";

  if (integrity?.algorithm !== "sha256" || integrity?.canonicalization !== "sorted-keys-json") {
    return { valid: false, expectedDigest, actualDigest };
  }

  const expectedBuf = Buffer.from(expectedDigest, "utf8");
  const actualBuf = Buffer.from(actualDigest, "utf8");
  const valid = expectedBuf.length === actualBuf.length && timingSafeEqual(expectedBuf, actualBuf);

  return { valid, expectedDigest, actualDigest };
}

function parseOutArg(argv: readonly string[]): string {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--out" && i + 1 < argv.length) {
      return argv[i + 1];
    }
    if (arg.startsWith("--out=")) {
      return arg.slice("--out=".length);
    }
  }
  return "artifacts/release-trust-manifest.json";
}

function isDirectExecution(): boolean {
  if (!process.argv[1]) {
    return false;
  }
  return resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);
}

if (isDirectExecution()) {
  const outArg = parseOutArg(process.argv.slice(2));
  const outPath = resolve(process.cwd(), outArg);
  const manifest = buildTrustManifest({ rootDir: process.cwd() });

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

  const check = verifyTrustManifestIntegrity(manifest);
  if (!check.valid) {
    console.error("[trust-manifest] Self-verification failed!");
    process.exit(1);
  }

  console.log(
    `[trust-manifest] Wrote ${outPath} (version=${manifest.version}, commit=${manifest.gitCommit.slice(0, 12)}, digest=${manifest.integrity.digest.slice(0, 16)}...)`,
  );
}
