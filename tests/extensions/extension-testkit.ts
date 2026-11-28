/**
 * @file tests/extensions/extension-testkit.ts
 * @description Portable Extension TestKit (`@sveltycms/extension-testkit` foundation)
 * for certifying SveltyCMS plugins, collection widgets, and dashboard widgets.
 *
 * Designed so both core certification suites and third-party extension authors can
 * import the exact same contract assertions, in-memory SQLite sandbox, and security
 * scanners that gate `marketplace.sveltycms.com` and CMS installs.
 *
 * Features:
 * - `createExtensionTestSandbox()`: real `:memory:` SQLiteAdapter + `createScopedDbAdapter`
 * - `assertPluginContract()`: metadata, strict SemVer, fail-closed sandbox manifest,
 *   mandatory route `requiredCapabilities`, settings schema validation, and full
 *   multi-tenant `PluginRegistry` lifecycle verification
 * - `assertDashboardWidgetManifest()`: full `widget.json` + component + `readme.mdx` +
 *   strict marketplace anti-code-hacking scan
 * - `assertExtensionDirectorySafe()`: extension allowlist, dotfile/symlink/prototype-key
 *   guards, canonical SHA-256 package hashing, and `scanExtensionFiles()` enforcement
 * - `assertCollectionWidgetContract()`: reusable collection widget factory, schema,
 *   Valibot validation, and Three Pillars file verification
 */

import fs from "node:fs";
import nodePath from "node:path";
import type { IDBAdapter } from "@databases/db-interface";
import { SQLiteAdapter } from "@databases/sqlite/sqlite-adapter";
import { PluginRegistry } from "@src/plugins/registry";
import { PluginSettingsService } from "@src/plugins/settings";
import {
  createScopedDbAdapter,
  PROTECTED_COLLECTIONS,
  validatePluginManifest,
  type PluginRuntimeManifest,
} from "@src/plugins/sandbox";
import {
  validatePluginSettings,
  type SettingsFieldType,
  type SettingsPart,
} from "@src/plugins/settings-declaration";
import type { Plugin, PluginCapability, PluginSandboxManifest } from "@src/plugins/types";
import type {
  DashboardWidgetLicense,
  DashboardWidgetManifest,
} from "@src/services/core/dashboard-manifest-registry";
import {
  assertSafePackageFilename,
  hashPackageFiles,
  scanExtensionFiles,
} from "@src/services/intelligence/marketplace-install.server";
import { isWidgetDefinition, isWidgetFactory, type WidgetFactory } from "@src/widgets/types";
import {
  getCmsVersion,
  validatePackageCompatibility,
  validateWidgetImport,
  type WidgetImportTier,
} from "@src/widgets/widget-compatibility";
import { logger } from "@utils/logger";
import { safeParse, type BaseIssue, type BaseSchema } from "valibot";
import { isStrictSemver, isValidCmsVersionRange } from "../../scripts/marketplace/conformance";

// ============================================================================
// Constants
// ============================================================================

const KEBAB_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const FORBIDDEN_SETTING_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const VALID_SETTINGS_TYPES: ReadonlySet<SettingsFieldType> = new Set([
  "string",
  "text",
  "number",
  "boolean",
  "secret",
]);
const VALID_DASHBOARD_LICENSES: ReadonlySet<DashboardWidgetLicense> = new Set([
  "free",
  "freemium",
  "paid",
]);
const BINARY_ASSET_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".woff2"]);
const MAX_EXTENSION_FILES = 200;
const MAX_EXTENSION_FILE_BYTES = 2 * 1024 * 1024;
const MAX_EXTENSION_TOTAL_BYTES = 20 * 1024 * 1024;

/**
 * First-party audited core integration rules permitted ONLY in `"first-party"` mode.
 * High-severity RCE, shell execution, private-config exfiltration, prototype pollution,
 * and direct-DB bypass rules ALWAYS fail closed in every mode.
 */
const FIRST_PARTY_AUDITED_RULES: ReadonlySet<string> = new Set([
  "direct-process-env",
  "system-scope-bypass",
  "direct-mongoose",
  "process-exit",
  "unsanitized-svelte-html",
]);

const SCAN_ERROR_PREFIX = "Extension package rejected by static security scan: ";

// ============================================================================
// Public Types
// ============================================================================

export type SecurityScanMode = "marketplace" | "first-party";

export interface ExtensionSandboxOptions {
  pluginId: string;
  capabilities?: readonly PluginCapability[];
  sandbox?: PluginSandboxManifest;
}

export interface ExtensionTestSandbox {
  readonly pluginId: string;
  readonly manifest: PluginRuntimeManifest;
  readonly rawAdapter: SQLiteAdapter;
  readonly adapter: IDBAdapter;
  readonly stats: { queryCount: number };
  dispose(): Promise<void>;
}

export interface PluginContractOptions {
  /** Optional shared in-memory adapter (when omitted, a fresh `:memory:` SQLite sandbox is booted & disposed). */
  dbAdapter?: IDBAdapter;
  tenantA?: string;
  tenantB?: string;
}

export interface PluginContractReport {
  pluginId: string;
  version: string;
  routeCount: number;
  pageCount: number;
  settingsFieldCount: number;
  lifecycleVerified: boolean;
}

export interface ExtensionDirectorySafetyOptions {
  /** `"marketplace"` is strict zero-tolerance (default); `"first-party"` reports audited core integrations cleanly. */
  mode?: SecurityScanMode;
  /** Exclude `tests/` directories and `*.test.ts` / `*.spec.ts` files (default: `true`). */
  excludeTests?: boolean;
}

export interface ExtensionDirectorySafetyReport {
  dirPath: string;
  mode: SecurityScanMode;
  fileCount: number;
  totalBytes: number;
  sha256: string;
  files: string[];
  auditedFindings: string[];
}

export interface DashboardManifestValidationOptions {
  mode?: SecurityScanMode;
  cmsVersion?: string;
}

export interface DashboardManifestValidationReport {
  manifest: DashboardWidgetManifest;
  safety: ExtensionDirectorySafetyReport;
}

export interface CollectionWidgetContractOptions {
  tier: Extract<WidgetImportTier, "core" | "custom" | "marketplace">;
  folderDir: string;
  folderName: string;
  fieldOverrides?: Record<string, unknown>;
  validValue: unknown;
  invalidValue?: unknown;
  emptyRequiredValue?: unknown;
  /** True when the widget's Valibot schema intentionally accepts any value (e.g. JSON editor). */
  acceptsArbitraryValues?: boolean;
  /** True when the widget's schema does not differentiate required-empty rejection. */
  skipEmptyRequiredCheck?: boolean;
  cmsVersion?: string;
}

export interface CollectionWidgetContractReport {
  name: string;
  version: string;
  tier: string;
  guiFieldCount: number;
  validationMode: "function" | "static";
}

// ============================================================================
// Internal Helpers
// ============================================================================

function assertCondition(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTestArtifactPath(entryName: string, isDir: boolean): boolean {
  if (isDir) {
    return entryName === "tests" || entryName === "__tests__";
  }
  return entryName.endsWith(".test.ts") || entryName.endsWith(".spec.ts");
}

function extractScanViolations(error: unknown): string[] | null {
  const message = error instanceof Error ? error.message : String(error);
  const idx = message.indexOf(SCAN_ERROR_PREFIX);
  if (idx === -1) return null;
  const tail = message.slice(idx + SCAN_ERROR_PREFIX.length).trim();
  if (!tail) return [];
  return tail
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function extractRuleIdFromViolation(violation: string): string {
  const sep = violation.lastIndexOf(":");
  if (sep === -1) return violation.trim();
  return violation.slice(sep + 1).trim();
}

function isPersistedEnabled(state: { enabled?: unknown } | null): boolean {
  return state !== null && (state.enabled === true || state.enabled === 1);
}

function isPersistedDisabled(state: { enabled?: unknown } | null): boolean {
  return state !== null && (state.enabled === false || state.enabled === 0);
}

// ============================================================================
// 1. In-Memory Extension Test Sandbox
// ============================================================================

/**
 * Boots a real `:memory:` `SQLiteAdapter`, provisions system tables, and wraps it
 * with `createScopedDbAdapter()` so plugins execute against genuine SQLite storage
 * and real sandbox enforcement without touching disk or live configuration.
 */
export async function createExtensionTestSandbox(
  options: ExtensionSandboxOptions,
): Promise<ExtensionTestSandbox> {
  assertCondition(
    typeof options.pluginId === "string" && KEBAB_SLUG_RE.test(options.pluginId),
    `Sandbox pluginId "${options.pluginId}" must be non-empty kebab-case`,
  );

  const manifest: PluginRuntimeManifest = {
    ...(options.capabilities ? { capabilities: [...options.capabilities] } : {}),
    ...(options.sandbox ? { sandbox: options.sandbox } : {}),
  };

  const rawAdapter = new SQLiteAdapter();
  const connResult = await rawAdapter.connect(":memory:");
  if (!connResult.success) {
    throw new Error(
      `Failed to connect in-memory SQLite sandbox for "${options.pluginId}": ${connResult.error?.message ?? connResult.message ?? "unknown error"}`,
    );
  }

  await rawAdapter.provision();

  const { adapter, stats } = createScopedDbAdapter(rawAdapter, options.pluginId, manifest);

  return {
    pluginId: options.pluginId,
    manifest,
    rawAdapter,
    adapter,
    stats,
    async dispose(): Promise<void> {
      try {
        await rawAdapter.disconnect();
      } catch (err) {
        logger.debug(`[ExtensionTestKit] Failed to disconnect sandbox for "${options.pluginId}"`, {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    },
  };
}

// ============================================================================
// 2. Plugin Contract Assertion
// ============================================================================

function assertSettingsDeclarationValid(pluginId: string, declaration: SettingsPart): number {
  assertCondition(
    isPlainRecord(declaration) && Array.isArray(declaration.fields),
    `Plugin "${pluginId}" settings declaration must provide a fields array`,
  );

  const seenNames = new Set<string>();
  for (const field of declaration.fields) {
    assertCondition(
      isPlainRecord(field),
      `Plugin "${pluginId}" contains a non-object settings field entry`,
    );
    assertCondition(
      typeof field.name === "string" && field.name.trim().length > 0,
      `Plugin "${pluginId}" has a settings field missing a non-empty name`,
    );
    assertCondition(
      !FORBIDDEN_SETTING_KEYS.has(field.name),
      `[Security Violation] Plugin "${pluginId}" settings field uses forbidden key "${field.name}"`,
    );
    assertCondition(
      !seenNames.has(field.name),
      `Plugin "${pluginId}" declares duplicate settings field "${field.name}"`,
    );
    seenNames.add(field.name);

    assertCondition(
      typeof field.type === "string" && VALID_SETTINGS_TYPES.has(field.type as SettingsFieldType),
      `Plugin "${pluginId}" settings field "${field.name}" has invalid type "${String(field.type)}"`,
    );

    if (field.type === "secret") {
      assertCondition(
        field.default === undefined,
        `[Security Violation] Plugin "${pluginId}" secret field "${field.name}" must never declare a default value`,
      );
    }

    if (field.type === "number") {
      if (field.min !== undefined && field.max !== undefined) {
        assertCondition(
          field.min <= field.max,
          `Plugin "${pluginId}" number field "${field.name}" has min (${field.min}) > max (${field.max})`,
        );
      }
    }
  }

  // Confirm validation engine processes the declaration cleanly without throwing
  const issues = validatePluginSettings({}, declaration);
  assertCondition(
    Array.isArray(issues),
    `Plugin "${pluginId}" settings declaration failed validatePluginSettings()`,
  );

  return declaration.fields.length;
}

/**
 * Verifies a plugin's full runtime contract:
 * - Metadata identity (`id`, `name`, strict SemVer `version`, `description`, `enabled`)
 * - Fail-closed `validatePluginManifest()` check (plugin passes + protected collections rejected)
 * - Explicit `requiredCapabilities` on every declared route and page part
 * - Valid `settings` field names, types, uniqueness, and secret safety
 * - Real `:memory:` SQLite-backed `PluginRegistry` lifecycle:
 *   register -> idempotent enable (tenantA) -> tenant isolation (tenantB) -> disable -> re-enable
 */
export async function assertPluginContract(
  plugin: Plugin,
  options: PluginContractOptions = {},
): Promise<PluginContractReport> {
  assertCondition(isPlainRecord(plugin), "Plugin definition must be a non-null object");
  assertCondition(isPlainRecord(plugin.metadata), "Plugin definition must include metadata");

  const { id, name, version, description, enabled } = plugin.metadata;
  assertCondition(
    typeof id === "string" && KEBAB_SLUG_RE.test(id),
    `Plugin metadata.id "${String(id)}" must be non-empty kebab-case`,
  );
  assertCondition(
    typeof name === "string" && name.trim().length > 0,
    `Plugin "${id}" metadata.name must be a non-empty string`,
  );
  assertCondition(
    typeof version === "string" && isStrictSemver(version),
    `Plugin "${id}" metadata.version "${String(version)}" must be strict SemVer`,
  );
  assertCondition(
    typeof description === "string" && description.trim().length > 0,
    `Plugin "${id}" metadata.description must be a non-empty string`,
  );
  assertCondition(
    typeof enabled === "boolean",
    `Plugin "${id}" metadata.enabled must be a boolean`,
  );

  // 1. Manifest sandbox validation: own manifest passes; protected collections fail closed
  validatePluginManifest(id, plugin.metadata);

  const protectedProbes = ["users", "sessions", "system_api_keys"];
  for (const protectedName of protectedProbes) {
    assertCondition(
      PROTECTED_COLLECTIONS.has(protectedName),
      `Expected "${protectedName}" to remain in PROTECTED_COLLECTIONS`,
    );
    let readBlocked = false;
    try {
      validatePluginManifest(id, {
        ...plugin.metadata,
        sandbox: { collections: { read: [protectedName] } },
      });
    } catch (err) {
      readBlocked =
        err instanceof Error && /Security Violation|protected collection/i.test(err.message);
    }
    assertCondition(
      readBlocked,
      `validatePluginManifest() failed to block protected read collection "${protectedName}" for plugin "${id}"`,
    );

    let writeBlocked = false;
    try {
      validatePluginManifest(id, {
        ...plugin.metadata,
        sandbox: { collections: { write: [protectedName] } },
      });
    } catch (err) {
      writeBlocked =
        err instanceof Error && /Security Violation|protected collection/i.test(err.message);
    }
    assertCondition(
      writeBlocked,
      `validatePluginManifest() failed to block protected write collection "${protectedName}" for plugin "${id}"`,
    );
  }

  // 2. Parts validation: every route and page MUST declare explicit requiredCapabilities
  let routeCount = 0;
  let pageCount = 0;
  let settingsFieldCount = 0;

  if (plugin.settings) {
    settingsFieldCount += assertSettingsDeclarationValid(id, plugin.settings);
  }

  if (Array.isArray(plugin.parts)) {
    for (const part of plugin.parts) {
      if (part.type === "route") {
        for (const route of part.routes) {
          routeCount += 1;
          assertCondition(
            typeof route.path === "string" && route.path.startsWith("/"),
            `Plugin "${id}" route path "${String(route.path)}" must start with "/"`,
          );
          assertCondition(
            typeof route.handler === "function",
            `Plugin "${id}" route "${route.path}" must provide a handler function`,
          );
          const validCaps =
            route.requiredCapabilities === "public" ||
            (Array.isArray(route.requiredCapabilities) &&
              route.requiredCapabilities.every((cap) => typeof cap === "string"));
          assertCondition(
            validCaps,
            `[Security Violation] Plugin "${id}" route "${route.path}" must declare requiredCapabilities ("public" or string[])`,
          );
        }
      } else if (part.type === "page") {
        for (const page of part.pages) {
          pageCount += 1;
          assertCondition(
            typeof page.id === "string" && page.id.trim().length > 0,
            `Plugin "${id}" page must declare a non-empty id`,
          );
          assertCondition(
            typeof page.path === "string" && page.path.trim().length > 0,
            `Plugin "${id}" page "${page.id}" must declare a non-empty path`,
          );
          assertCondition(
            Array.isArray(page.requiredCapabilities) &&
              page.requiredCapabilities.every((cap) => typeof cap === "string"),
            `[Security Violation] Plugin "${id}" page "${page.path}" must declare requiredCapabilities (string[])`,
          );
        }
      } else if (part.type === "settings") {
        settingsFieldCount += assertSettingsDeclarationValid(id, part.declaration);
      }
    }
  }

  // 3. Full lifecycle exercise on a fresh PluginRegistry backed by real `:memory:` SQLite
  let ownedSandbox: ExtensionTestSandbox | null = null;
  let dbAdapter = options.dbAdapter;
  if (!dbAdapter) {
    ownedSandbox = await createExtensionTestSandbox({
      pluginId: id,
      capabilities: plugin.metadata.capabilities,
      sandbox: plugin.metadata.sandbox,
    });
    dbAdapter = ownedSandbox.rawAdapter;
  }

  const tenantA = options.tenantA ?? `tenant-cert-a-${id}`;
  const tenantB = options.tenantB ?? `tenant-cert-b-${id}`;
  const registry = new PluginRegistry();

  // Clone shallowly so part resolution / server merging never mutates shared `availablePlugins`
  const isolatedPlugin: Plugin = {
    ...plugin,
    metadata: { ...plugin.metadata },
    ...(plugin.parts ? { parts: [...plugin.parts] } : {}),
  };

  try {
    registry.setSettingsServiceFactory((adapter) => new PluginSettingsService(adapter));
    await registry.initializeSettings(dbAdapter);

    const regResult = await registry.register(isolatedPlugin);
    const regErr = regResult.success
      ? "unknown error"
      : (regResult.error?.message ?? regResult.message ?? "unknown error");
    assertCondition(regResult.success, `Plugin "${id}" failed to register: ${regErr}`);
    assertCondition(
      registry.get(id) !== undefined,
      `Plugin "${id}" missing from registry after register()`,
    );

    // Enable on tenantA
    const firstEnable = await registry.togglePlugin(id, true, tenantA, "cert-tester", dbAdapter);
    assertCondition(firstEnable, `Plugin "${id}" togglePlugin(true) failed for ${tenantA}`);

    // Idempotent enable on tenantA
    const secondEnable = await registry.togglePlugin(id, true, tenantA, "cert-tester", dbAdapter);
    assertCondition(
      secondEnable,
      `Plugin "${id}" idempotent togglePlugin(true) failed for ${tenantA}`,
    );

    const stateAEnabled = await registry.getPluginState(id, tenantA);
    assertCondition(
      isPersistedEnabled(stateAEnabled),
      `Plugin "${id}" expected persisted enabled=true for ${tenantA} (got ${JSON.stringify(stateAEnabled?.enabled)})`,
    );

    // Tenant isolation: enabling on tenantA must NOT mutate tenantB
    const stateBUntouched = await registry.getPluginState(id, tenantB);
    assertCondition(
      stateBUntouched === null,
      `Plugin "${id}" leaked persisted enablement state from ${tenantA} into ${tenantB}`,
    );

    // Explicitly disable tenantB and verify tenantA remains enabled
    const disableB = await registry.togglePlugin(id, false, tenantB, "cert-tester", dbAdapter);
    assertCondition(disableB, `Plugin "${id}" togglePlugin(false) failed for ${tenantB}`);

    const stateBDisabled = await registry.getPluginState(id, tenantB);
    const stateAStillEnabled = await registry.getPluginState(id, tenantA);
    assertCondition(
      isPersistedDisabled(stateBDisabled) && isPersistedEnabled(stateAStillEnabled),
      `Plugin "${id}" failed bidirectional tenant isolation between ${tenantA} and ${tenantB}`,
    );

    // Disable on tenantA
    const disableA = await registry.togglePlugin(id, false, tenantA, "cert-tester", dbAdapter);
    assertCondition(disableA, `Plugin "${id}" togglePlugin(false) failed for ${tenantA}`);
    const stateADisabled = await registry.getPluginState(id, tenantA);
    assertCondition(
      isPersistedDisabled(stateADisabled),
      `Plugin "${id}" expected persisted enabled=false after disable for ${tenantA} (got ${JSON.stringify(stateADisabled?.enabled)})`,
    );

    // Re-enable on tenantA
    const reEnableA = await registry.togglePlugin(id, true, tenantA, "cert-tester", dbAdapter);
    assertCondition(reEnableA, `Plugin "${id}" re-enable togglePlugin(true) failed for ${tenantA}`);
    const stateAReEnabled = await registry.getPluginState(id, tenantA);
    assertCondition(
      isPersistedEnabled(stateAReEnabled),
      `Plugin "${id}" expected persisted enabled=true after re-enable for ${tenantA} (got ${JSON.stringify(stateAReEnabled?.enabled)})`,
    );
  } finally {
    registry.clear();
    if (ownedSandbox) {
      await ownedSandbox.dispose();
    }
  }

  return {
    pluginId: id,
    version,
    routeCount,
    pageCount,
    settingsFieldCount,
    lifecycleVerified: true,
  };
}

// ============================================================================
// 3. Extension Directory Security & Integrity Scanner
// ============================================================================

/**
 * Inspects every file in an extension directory (excluding `tests/` and `*.test.ts`
 * by default), enforcing:
 * - No symlinks (via `lstatSync`)
 * - No dotfiles / hidden path segments
 * - No prototype-pollution filenames (`__proto__`, `constructor`, `prototype`)
 * - Strict file extension allowlist + file count / byte limits (via `assertSafePackageFilename`)
 * - Canonical SHA-256 package hash (via `hashPackageFiles`)
 * - Static anti-code-hacking scan (via `scanExtensionFiles`):
 *   - `"marketplace"` (default): strict zero-tolerance for external submissions
 *   - `"first-party"`: fails closed on all critical RCE/secret/DB/XSS patterns and
 *     records audited core integration patterns cleanly in `auditedFindings`
 */
export async function assertExtensionDirectorySafe(
  dirPath: string,
  options: ExtensionDirectorySafetyOptions = {},
): Promise<ExtensionDirectorySafetyReport> {
  const mode: SecurityScanMode = options.mode ?? "marketplace";
  const excludeTests = options.excludeTests ?? true;
  const resolvedDir = nodePath.resolve(dirPath);

  assertCondition(fs.existsSync(resolvedDir), `Extension directory does not exist: ${resolvedDir}`);
  const rootStat = fs.lstatSync(resolvedDir);
  assertCondition(
    !rootStat.isSymbolicLink(),
    `[Security Violation] Extension root directory must not be a symlink: ${resolvedDir}`,
  );
  assertCondition(rootStat.isDirectory(), `Extension path is not a directory: ${resolvedDir}`);

  const files: Record<string, string> = Object.create(null) as Record<string, string>;
  let fileCount = 0;
  let totalBytes = 0;

  const walk = (currentDir: string): void => {
    const entries = fs
      .readdirSync(currentDir, { withFileTypes: false })
      .map(String)
      .sort((a, b) => a.localeCompare(b));

    for (const entryName of entries) {
      const fullPath = nodePath.join(currentDir, entryName);
      const relPath = nodePath.relative(resolvedDir, fullPath).replaceAll("\\", "/");
      const stat = fs.lstatSync(fullPath);

      if (stat.isSymbolicLink()) {
        throw new Error(
          `[Security Violation] Symlinks are forbidden in extension packages: "${relPath}"`,
        );
      }

      if (entryName.startsWith(".")) {
        throw new Error(
          `[Security Violation] Dotfiles and hidden segments are forbidden: "${relPath}"`,
        );
      }

      if (excludeTests && isTestArtifactPath(entryName, stat.isDirectory())) {
        continue;
      }

      if (stat.isDirectory()) {
        if (FORBIDDEN_SETTING_KEYS.has(entryName)) {
          throw new Error(
            `[Security Violation] Forbidden prototype key in directory name: "${relPath}"`,
          );
        }
        walk(fullPath);
        continue;
      }

      assertCondition(
        stat.isFile(),
        `[Security Violation] Non-regular file entry forbidden in extension package: "${relPath}"`,
      );

      assertSafePackageFilename(nodePath, resolvedDir, relPath);

      fileCount += 1;
      if (fileCount > MAX_EXTENSION_FILES) {
        throw new Error(
          `[Security Violation] Package exceeds maximum file count (${fileCount} > ${MAX_EXTENSION_FILES})`,
        );
      }

      if (stat.size > MAX_EXTENSION_FILE_BYTES) {
        throw new Error(
          `[Security Violation] File "${relPath}" exceeds maximum size (${stat.size} > ${MAX_EXTENSION_FILE_BYTES} bytes)`,
        );
      }
      totalBytes += stat.size;
      if (totalBytes > MAX_EXTENSION_TOTAL_BYTES) {
        throw new Error(
          `[Security Violation] Package exceeds maximum total size (${totalBytes} > ${MAX_EXTENSION_TOTAL_BYTES} bytes)`,
        );
      }

      const ext = nodePath.extname(entryName).toLowerCase();
      files[relPath] = BINARY_ASSET_EXTENSIONS.has(ext)
        ? fs.readFileSync(fullPath).toString("base64")
        : fs.readFileSync(fullPath, "utf8");
    }
  };

  walk(resolvedDir);

  assertCondition(
    fileCount > 0,
    `Extension directory "${resolvedDir}" contains no installable files`,
  );

  const sha256 = await hashPackageFiles(files);
  const auditedFindings: string[] = [];

  try {
    scanExtensionFiles(files);
  } catch (err) {
    if (mode === "marketplace") {
      throw err;
    }

    const parsedViolations = extractScanViolations(err);
    if (!parsedViolations || parsedViolations.length === 0) {
      throw err;
    }

    const unapproved: string[] = [];
    for (const violation of parsedViolations) {
      const ruleId = extractRuleIdFromViolation(violation);
      if (FIRST_PARTY_AUDITED_RULES.has(ruleId)) {
        auditedFindings.push(violation);
      } else {
        unapproved.push(violation);
      }
    }

    if (unapproved.length > 0) {
      throw new Error(
        `[Security Violation] First-party extension rejected on critical scan rule(s): ${unapproved.join(", ")}`,
      );
    }
  }

  return {
    dirPath: resolvedDir,
    mode,
    fileCount,
    totalBytes,
    sha256,
    files: Object.keys(files).sort(),
    auditedFindings,
  };
}

// ============================================================================
// 4. Dashboard Widget Manifest & Security Assertion
// ============================================================================

/**
 * Validates a dashboard widget package (`widget.json` + `.svelte` component +
 * `readme.mdx` + strict anti-code-hacking scan via `scanExtensionFiles()`).
 */
export async function assertDashboardWidgetManifest(
  manifest: unknown,
  folderDir: string,
  options: DashboardManifestValidationOptions = {},
): Promise<DashboardManifestValidationReport> {
  const resolvedDir = nodePath.resolve(folderDir);
  const folderName = nodePath.basename(resolvedDir);

  assertCondition(
    KEBAB_SLUG_RE.test(folderName),
    `Dashboard widget folder "${folderName}" must be kebab-case`,
  );
  assertCondition(
    isPlainRecord(manifest),
    `Dashboard widget "${folderName}" widget.json must be an object`,
  );

  assertCondition(
    typeof manifest.id === "string" && manifest.id === folderName,
    `Dashboard widget "${folderName}" manifest id "${String(manifest.id)}" must match folder name`,
  );
  assertCondition(
    typeof manifest.name === "string" && manifest.name.trim().length > 0,
    `Dashboard widget "${folderName}" missing non-empty name`,
  );
  assertCondition(
    typeof manifest.icon === "string" && manifest.icon.trim().length > 0,
    `Dashboard widget "${folderName}" missing non-empty icon`,
  );
  assertCondition(
    typeof manifest.version === "string" && isStrictSemver(manifest.version),
    `Dashboard widget "${folderName}" version "${String(manifest.version)}" is not strict SemVer`,
  );
  assertCondition(
    typeof manifest.sveltycms === "string" && isValidCmsVersionRange(manifest.sveltycms),
    `Dashboard widget "${folderName}" sveltycms range "${String(manifest.sveltycms)}" is invalid`,
  );

  const cmsVersion = options.cmsVersion ?? getCmsVersion();
  const compat = validatePackageCompatibility(
    {
      name: manifest.name,
      version: manifest.version,
      sveltycms: manifest.sveltycms,
    },
    cmsVersion,
  );
  assertCondition(
    compat.ok,
    `Dashboard widget "${folderName}" incompatible with CMS ${cmsVersion}: ${compat.errors.join("; ")}`,
  );

  assertCondition(
    manifest.type === "dashboard-widget",
    `Dashboard widget "${folderName}" type must be "dashboard-widget" (got "${String(manifest.type)}")`,
  );
  assertCondition(
    typeof manifest.author === "string" && manifest.author.trim().length > 0,
    `Dashboard widget "${folderName}" missing non-empty author`,
  );
  assertCondition(
    typeof manifest.license === "string" &&
      VALID_DASHBOARD_LICENSES.has(manifest.license as DashboardWidgetLicense),
    `Dashboard widget "${folderName}" license "${String(manifest.license)}" must be free, freemium, or paid`,
  );

  assertCondition(
    isPlainRecord(manifest.defaultSize),
    `Dashboard widget "${folderName}" missing defaultSize object`,
  );
  const { w, h } = manifest.defaultSize;
  assertCondition(
    typeof w === "number" && Number.isInteger(w) && w >= 1,
    `Dashboard widget "${folderName}" defaultSize.w must be an integer >= 1 (got ${String(w)})`,
  );
  assertCondition(
    typeof h === "number" && Number.isInteger(h) && h >= 1,
    `Dashboard widget "${folderName}" defaultSize.h must be an integer >= 1 (got ${String(h)})`,
  );

  assertCondition(
    typeof manifest.component === "string" && manifest.component.trim().length > 0,
    `Dashboard widget "${folderName}" missing non-empty component name`,
  );
  const componentFilename = manifest.component.endsWith(".svelte")
    ? manifest.component
    : `${manifest.component}.svelte`;
  const componentPath = assertSafePackageFilename(nodePath, resolvedDir, componentFilename);
  assertCondition(
    fs.existsSync(componentPath) && fs.statSync(componentPath).isFile(),
    `Dashboard widget "${folderName}" component file missing: ${componentFilename}`,
  );

  const readmePath = nodePath.join(resolvedDir, "readme.mdx");
  assertCondition(
    fs.existsSync(readmePath) && fs.statSync(readmePath).isFile(),
    `Dashboard widget "${folderName}" missing required documentation file readme.mdx`,
  );
  assertCondition(
    fs.readFileSync(readmePath, "utf8").trim().length > 0,
    `Dashboard widget "${folderName}" readme.mdx must not be empty`,
  );

  const safety = await assertExtensionDirectorySafe(resolvedDir, {
    mode: options.mode ?? "marketplace",
  });

  return {
    manifest: manifest as unknown as DashboardWidgetManifest,
    safety,
  };
}

// ============================================================================
// 5. Collection Widget Contract Assertion
// ============================================================================

/**
 * Verifies a collection widget factory (`core`, `custom`, or `marketplace`):
 * - Valid `WidgetFactory` with PascalCase `Name`, strict SemVer `version`, and CMS range
 * - Valid `GuiFields` / `GuiSchema` object
 * - Valid Valibot `validationSchema` that accepts valid payloads and rejects invalid /
 *   empty-required payloads without throwing uncaught exceptions
 * - Required Three Pillars files (`input.svelte`, `display.svelte`, `<folder>.mdx`)
 */
export function assertCollectionWidgetContract(
  factory: unknown,
  options: CollectionWidgetContractOptions,
): CollectionWidgetContractReport {
  const { tier, folderDir, folderName } = options;

  assertCondition(
    isWidgetFactory(factory),
    `Widget "${tier}/${folderName}" default export is not a valid WidgetFactory`,
  );

  const typedFactory: WidgetFactory = factory;
  const requiredField = typedFactory({
    label: `Cert ${folderName}`,
    db_fieldName: `cert_${folderName.replaceAll("-", "_")}`,
    required: true,
    translated: false,
    ...options.fieldOverrides,
  });

  const optionalField = typedFactory({
    label: `Cert Optional ${folderName}`,
    db_fieldName: `cert_opt_${folderName.replaceAll("-", "_")}`,
    required: false,
    translated: false,
    ...options.fieldOverrides,
  });

  assertCondition(
    isWidgetDefinition(requiredField.widget),
    `Widget "${tier}/${folderName}" factory did not attach a valid WidgetDefinition`,
  );

  const importCheck = validateWidgetImport(
    {
      Name: typedFactory.Name,
      version: typedFactory.version ?? requiredField.widget.version,
      sveltycms: typedFactory.sveltycms ?? requiredField.widget.sveltycms,
      validationSchema: requiredField.widget.validationSchema,
    },
    {
      tier,
      cmsVersion: options.cmsVersion ?? getCmsVersion(),
    },
  );
  assertCondition(
    importCheck.ok,
    `Widget "${tier}/${folderName}" failed import contract: ${importCheck.errors.join("; ")}`,
  );

  assertCondition(
    isPlainRecord(requiredField.widget.GuiFields),
    `Widget "${tier}/${folderName}" widget.GuiFields must be a plain object`,
  );
  if (typedFactory.GuiSchema !== undefined) {
    assertCondition(
      isPlainRecord(typedFactory.GuiSchema),
      `Widget "${tier}/${folderName}" factory.GuiSchema must be a plain object when defined`,
    );
  }

  const rawSchema = requiredField.widget.validationSchema;
  const validationMode: "function" | "static" =
    typeof rawSchema === "function" ? "function" : "static";

  const requiredSchema = (
    typeof rawSchema === "function"
      ? (rawSchema as (field: unknown) => unknown)(requiredField)
      : rawSchema
  ) as BaseSchema<unknown, unknown, BaseIssue<unknown>>;

  const optionalSchema = (
    typeof rawSchema === "function"
      ? (rawSchema as (field: unknown) => unknown)(optionalField)
      : rawSchema
  ) as BaseSchema<unknown, unknown, BaseIssue<unknown>>;

  assertCondition(
    isPlainRecord(requiredSchema) && typeof requiredSchema["~run"] === "function",
    `Widget "${tier}/${folderName}" validationSchema did not produce a valid Valibot schema`,
  );
  assertCondition(
    isPlainRecord(optionalSchema) && typeof optionalSchema["~run"] === "function",
    `Widget "${tier}/${folderName}" optional validationSchema did not produce a valid Valibot schema`,
  );

  // Valid value must pass cleanly without throwing
  const validResult = safeParse(requiredSchema, options.validValue);
  assertCondition(
    validResult.success,
    `Widget "${tier}/${folderName}" rejected expected-valid sample: ${JSON.stringify(validResult.issues?.map((i) => i.message))}`,
  );

  // Invalid value must be rejected without throwing (unless widget intentionally accepts any JSON value)
  if (!options.acceptsArbitraryValues && "invalidValue" in options) {
    const invalidResult = safeParse(requiredSchema, options.invalidValue);
    assertCondition(
      !invalidResult.success,
      `Widget "${tier}/${folderName}" unexpectedly accepted invalid sample: ${JSON.stringify(options.invalidValue)}`,
    );
  }

  // Empty/missing value on required field must be rejected without throwing
  if (
    !options.acceptsArbitraryValues &&
    !options.skipEmptyRequiredCheck &&
    "emptyRequiredValue" in options
  ) {
    const emptyResult = safeParse(requiredSchema, options.emptyRequiredValue);
    assertCondition(
      !emptyResult.success,
      `Widget "${tier}/${folderName}" unexpectedly accepted empty required value: ${JSON.stringify(options.emptyRequiredValue)}`,
    );
  }

  // Verify Three Pillars files + co-located documentation
  for (const requiredFile of ["input.svelte", "display.svelte", `${folderName}.mdx`]) {
    const fullFile = nodePath.join(folderDir, requiredFile);
    assertCondition(
      fs.existsSync(fullFile) && fs.statSync(fullFile).isFile(),
      `Widget "${tier}/${folderName}" missing required file "${requiredFile}"`,
    );
    assertCondition(
      fs.readFileSync(fullFile, "utf8").trim().length > 0,
      `Widget "${tier}/${folderName}" required file "${requiredFile}" must not be empty`,
    );
  }

  const guiSource = typedFactory.GuiSchema ?? requiredField.widget.GuiFields ?? {};
  return {
    name: typedFactory.Name,
    version: importCheck.version,
    tier,
    guiFieldCount: Object.keys(guiSource).length,
    validationMode,
  };
}
