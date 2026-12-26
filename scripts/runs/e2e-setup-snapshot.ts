/**
 * @file scripts/runs/e2e-setup-snapshot.ts
 * @description Pure eligibility, fingerprint and metadata checks for the local E2E
 * post-Phase-1 snapshot cache (`tests/e2e/.auth/.snapshot`).
 *
 * The runner stores the wizard → firstuser → auth-setup result once and reuses it
 * for later runs whose inputs are unchanged. Keeping the decision and fingerprint
 * logic free of filesystem side effects lets the unit suite prove eligibility and
 * invalidation in milliseconds.
 *
 * ### Features:
 * - evaluateSetupSnapshotEligibility() — sharded/explicit-target gating (DEV/CI/FORCE/setup-targets)
 * - computeSetupFingerprint() — SHA-256 content hashes of setup/build inputs + mode flags
 * - checkSetupSnapshot() — schema-version, fingerprint and required-entry validation
 * - serializeSetupSnapshotMeta() / parseSetupSnapshotMeta() — `meta.json` contract
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Bump when the snapshot layout or fingerprint semantics change (legacy meta misses). */
export const E2E_SETUP_SNAPSHOT_SCHEMA_VERSION = 2;

/**
 * Inputs whose content alters the seeded post-Phase-1 state.
 * `build/index.js` is a static adapter-node re-export; `build/server/manifest.js`
 * is the server build manifest that changes with the route/chunk graph.
 */
export const E2E_SETUP_SNAPSHOT_TRACKED_FILES = [
  "build/index.js",
  "build/server/manifest.js",
  "tests/e2e/routes/setup/setup-wizard.spec.ts",
  "tests/e2e/routes/login/signup.spec.ts",
  "tests/e2e/routes/login/login.spec.ts",
  "tests/e2e/auth.setup.ts",
  "tests/e2e/global.setup.ts",
  "tests/e2e/harness-paths.ts",
  "scripts/runs/run-e2e.ts",
  "playwright.config.ts",
] as const;

/** Relative entries a usable snapshot must contain inside the snapshot directory. */
export const E2E_SETUP_SNAPSHOT_REQUIRED_ENTRIES = [
  "private.test.ts",
  "admin.json",
  "test-database",
] as const;

export type SetupSnapshotEnv = Readonly<Record<string, string | undefined>>;

const SETUP_TARGET_MARKERS = [
  "setup-wizard",
  "signup.spec",
  "login.spec",
  "auth.setup",
  "auth-setup",
] as const;
const SETUP_PROJECT_NAMES = new Set(["wizard", "firstuser", "auth-setup"]);

export type SetupSnapshotEligibilityReason =
  | "eligible"
  | "dev-mode"
  | "ci"
  | "force-e2e-setup"
  | "setup-target"
  | "default-flow-includes-setup";

export interface SetupSnapshotEligibilityInput {
  readonly devMode: boolean;
  readonly sharded: boolean;
  readonly extraPwArgs: readonly string[];
  readonly env: SetupSnapshotEnv;
}

export interface SetupSnapshotEligibility {
  readonly eligible: boolean;
  readonly reason: SetupSnapshotEligibilityReason;
}

function collectSelectedProjects(args: readonly string[]): string[] {
  const projects: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--project") {
      const value = args[index + 1];
      if (value && !value.startsWith("-")) {
        projects.push(...value.split(","));
        index++;
      }
      continue;
    }
    if (arg.startsWith("--project=")) {
      const value = arg.slice("--project=".length);
      if (value) projects.push(...value.split(","));
    }
  }
  return projects;
}

function selectsSetupTarget(args: readonly string[]): boolean {
  for (const arg of args) {
    const lower = arg.toLowerCase();
    if (SETUP_TARGET_MARKERS.some((marker) => lower.includes(marker))) return true;
  }
  return collectSelectedProjects(args).some((project) =>
    SETUP_PROJECT_NAMES.has(project.trim().toLowerCase()),
  );
}

/**
 * Decides whether the snapshot may be consulted at all.
 * - Disabled in dev mode, CI, and `FORCE_E2E_SETUP=1`.
 * - Disabled when any target selects a setup/signup/login spec or project.
 * - Sharded runs may have no explicit targets (Phase 2 defaults to `chromium`).
 * - Non-sharded runs need explicit targets: the zero-arg default runs Phase 1 by design.
 */
export function evaluateSetupSnapshotEligibility(
  input: SetupSnapshotEligibilityInput,
): SetupSnapshotEligibility {
  if (input.devMode) return { eligible: false, reason: "dev-mode" };
  if (input.env.CI === "true" || input.env.CI === "1") return { eligible: false, reason: "ci" };
  if (input.env.FORCE_E2E_SETUP === "1") {
    return { eligible: false, reason: "force-e2e-setup" };
  }
  if (selectsSetupTarget(input.extraPwArgs)) return { eligible: false, reason: "setup-target" };
  if (!input.sharded && input.extraPwArgs.length === 0) {
    return { eligible: false, reason: "default-flow-includes-setup" };
  }
  return { eligible: true, reason: "eligible" };
}

export type SetupSnapshotFileContent = string | Readonly<Uint8Array>;

export interface ComputeSetupFingerprintOptions {
  readonly root: string;
  readonly env: SetupSnapshotEnv;
  readonly trackedFiles?: readonly string[];
  readonly readFile?: (relativePath: string) => SetupSnapshotFileContent | null;
}

export interface BuildSetupFingerprintInput {
  readonly fileHashes: Readonly<Record<string, string>>;
  readonly multiTenant: boolean;
  readonly demo: boolean;
}

/** SHA-256 of one tracked file's content (not mtime). */
export function hashSetupSnapshotFile(content: SetupSnapshotFileContent): string {
  return createHash("sha256").update(content).digest("hex");
}

/** Deterministic fingerprint over content hashes, missing markers, schema version and mode flags. */
export function buildSetupFingerprint(input: BuildSetupFingerprintInput): string {
  const hash = createHash("sha256");
  hash.update(`schema:${E2E_SETUP_SNAPSHOT_SCHEMA_VERSION}`);
  const entries = Object.entries(input.fileHashes).sort(([a], [b]) => a.localeCompare(b));
  for (const [relativePath, digest] of entries) {
    hash.update(`\n${relativePath}:${digest}`);
  }
  hash.update(`\nMULTI_TENANT=${input.multiTenant}`);
  hash.update(`\nDEMO=${input.demo}`);
  return `v${E2E_SETUP_SNAPSHOT_SCHEMA_VERSION}:${hash.digest("hex")}`;
}

/**
 * Hashes every tracked input relative to `root`. Missing or unreadable files hash
 * as `missing` so removing a file still invalidates the snapshot.
 */
export function computeSetupFingerprint(options: ComputeSetupFingerprintOptions): string {
  const trackedFiles = options.trackedFiles ?? E2E_SETUP_SNAPSHOT_TRACKED_FILES;
  const fileHashes: Record<string, string> = {};
  for (const relativePath of trackedFiles) {
    let content: SetupSnapshotFileContent | null = null;
    try {
      content = options.readFile
        ? options.readFile(relativePath)
        : readFileSync(join(options.root, relativePath));
    } catch {
      content = null;
    }
    fileHashes[relativePath] = content === null ? "missing" : hashSetupSnapshotFile(content);
  }
  return buildSetupFingerprint({
    fileHashes,
    multiTenant: options.env.MULTI_TENANT === "true",
    demo: options.env.DEMO === "true",
  });
}

export interface SetupSnapshotMeta {
  readonly schemaVersion: number;
  readonly fingerprint: string;
}

export function serializeSetupSnapshotMeta(fingerprint: string): string {
  return `${JSON.stringify(
    { schemaVersion: E2E_SETUP_SNAPSHOT_SCHEMA_VERSION, fingerprint },
    null,
    2,
  )}\n`;
}

export function parseSetupSnapshotMeta(
  metaText: string | null | undefined,
): SetupSnapshotMeta | null {
  if (!metaText) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(metaText);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const schemaVersion = record.schemaVersion;
  const fingerprint = record.fingerprint;
  if (
    typeof schemaVersion !== "number" ||
    !Number.isInteger(schemaVersion) ||
    typeof fingerprint !== "string" ||
    fingerprint.length === 0
  ) {
    return null;
  }
  return { schemaVersion, fingerprint };
}

export type SetupSnapshotCheckReason =
  | "ok"
  | "meta-missing-or-malformed"
  | "schema-version-mismatch"
  | "fingerprint-mismatch"
  | "missing-entries";

export interface CheckSetupSnapshotInput {
  readonly metaText: string | null | undefined;
  readonly fingerprint: string;
  readonly exists: (snapshotRelativePath: string) => boolean;
}

export interface SetupSnapshotCheckResult {
  readonly usable: boolean;
  readonly reason: SetupSnapshotCheckReason;
  readonly missingEntries?: readonly string[];
}

/**
 * Validates a snapshot: meta must parse, carry the current schema version and
 * fingerprint, and every required entry must exist. Anything else is a cache miss.
 */
export function checkSetupSnapshot(input: CheckSetupSnapshotInput): SetupSnapshotCheckResult {
  const meta = parseSetupSnapshotMeta(input.metaText);
  if (!meta) return { usable: false, reason: "meta-missing-or-malformed" };
  if (meta.schemaVersion !== E2E_SETUP_SNAPSHOT_SCHEMA_VERSION) {
    return { usable: false, reason: "schema-version-mismatch" };
  }
  if (meta.fingerprint !== input.fingerprint) {
    return { usable: false, reason: "fingerprint-mismatch" };
  }
  const missingEntries = E2E_SETUP_SNAPSHOT_REQUIRED_ENTRIES.filter(
    (entry) => !input.exists(entry),
  );
  if (missingEntries.length > 0) {
    return { usable: false, reason: "missing-entries", missingEntries };
  }
  return { usable: true, reason: "ok" };
}
