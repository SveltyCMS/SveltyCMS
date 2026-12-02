/**
 * @file scripts/marketplace/certify-extension.ts
 * @description Standalone Marketplace & User-Install Certification CLI for SveltyCMS.
 *
 * Certifies every in-repo extension (plugins, core widgets, custom widgets, dashboard
 * widgets) OR any external/third-party extension directory BEFORE it can be published
 * to `marketplace.sveltycms.com` or installed into a user's CMS.
 *
 * Usage:
 *   bun run scripts/marketplace/certify-extension.ts [--json]
 *   bun run scripts/marketplace/certify-extension.ts --path=<dir> --type=plugin|widget|dashboard [--json] [--require-tests]
 *
 * Features:
 * - Zero-duplication reuse of `auditPlugins()`, `assertExtensionDirectorySafe()`,
 *   `assertDashboardWidgetManifest()`, `scanExtensionFiles()`, and `validateWidgetImport()`
 * - Strict `"marketplace"` zero-tolerance security scanning for all external packages
 *   and all dashboard widgets
 * - Canonical SHA-256 checksum computation over every certified package
 * - Checks manifest, strict SemVer, CMS version range compatibility, docs, and test files
 * - Human-readable summary table or `--json` machine-readable output for CI/marketplace ingestion
 * - Exits `0` only when 100% certified, `1` otherwise
 */

import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { nowISODateString } from "../../src/utils/date";
import {
  getCmsVersion,
  validateWidgetImport,
  type WidgetImportTier,
} from "../../src/widgets/widget-compatibility";
import {
  auditPlugins,
  isStrictSemver,
  isValidCmsVersionRange,
  NON_PLUGIN_DIRECTORIES,
} from "./conformance";
import {
  assertDashboardWidgetManifest,
  assertExtensionDirectorySafe,
  type SecurityScanMode,
} from "../../tests/extensions/extension-testkit";

// ============================================================================
// Types
// ============================================================================

export type ExternalExtensionType = "plugin" | "widget" | "dashboard";
export type CertifiedExtensionCategory =
  | "plugin"
  | "core-widget"
  | "custom-widget"
  | "dashboard-widget";

export interface ExtensionCertificationEntry {
  id: string;
  category: CertifiedExtensionCategory;
  path: string;
  version: string | null;
  cmsRange: string | null;
  sha256: string | null;
  fileCount: number;
  hasOwnTests: boolean;
  testFiles: string[];
  securityMode: SecurityScanMode;
  auditedFindings: string[];
  certified: boolean;
  errors: string[];
  notes: string[];
}

export interface CertificationSummary {
  total: number;
  certified: number;
  failed: number;
  byCategory: Record<
    CertifiedExtensionCategory,
    { total: number; certified: number; failed: number }
  >;
}

export interface CertificationReport {
  ok: boolean;
  mode: "in-repo" | "external";
  generatedAt: string;
  hostCmsVersion: string;
  summary: CertificationSummary;
  entries: ExtensionCertificationEntry[];
}

export interface ExternalCertifyOptions {
  extensionPath: string;
  type: ExternalExtensionType;
  repoRoot?: string;
  cmsVersion?: string;
  requireTests?: boolean;
}

// ============================================================================
// Constants & Helpers
// ============================================================================

const KEBAB_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const RESERVED_SLUGS = new Set(["storage", "wasm", "core", "node_modules"]);

function listSubdirectories(dir: string, exclude: ReadonlySet<string> = new Set()): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !exclude.has(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
}

function findExtensionTestFiles(dirPath: string): string[] {
  const found: string[] = [];
  if (!fs.existsSync(dirPath)) return found;

  const walk = (current: string): void => {
    const entries = fs.readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const full = nodePath.join(current, entry.name);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        walk(full);
      } else if (
        stat.isFile() &&
        (entry.name.endsWith(".test.ts") || entry.name.endsWith(".spec.ts"))
      ) {
        found.push(nodePath.relative(dirPath, full).replaceAll("\\", "/"));
      }
    }
  };

  walk(dirPath);
  return found.sort();
}

function toRepoRelative(repoRoot: string, target: string): string {
  const rel = nodePath.relative(repoRoot, target).replaceAll("\\", "/");
  return rel.startsWith("..") ? target.replaceAll("\\", "/") : rel || ".";
}

function stripCommentsSimple(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/.*$/gm, "$1");
}

function extractWidgetMetadataFromSource(source: string): {
  name: string | null;
  version: string | null;
  sveltycms: string | null;
  hasCreateWidget: boolean;
  hasValidationSchema: boolean;
} {
  const cleaned = stripCommentsSimple(source);
  const createCallIdx = cleaned.search(/\bcreateWidget\b/);
  const searchRegion = createCallIdx >= 0 ? cleaned.slice(createCallIdx) : cleaned;

  const nameMatch = /\bName\s*:\s*["']([^"']+)["']/.exec(searchRegion);
  const versionMatch = /\bversion\s*:\s*["']([^"']+)["']/.exec(searchRegion);
  const cmsMatch = /\b(?:sveltycms|requiresSveltyCMS)\s*:\s*["']([^"']+)["']/.exec(searchRegion);

  return {
    name: nameMatch?.[1] ?? null,
    version: versionMatch?.[1] ?? null,
    sveltycms: cmsMatch?.[1] ?? null,
    hasCreateWidget: /\bcreateWidget\b/.test(cleaned),
    hasValidationSchema: /\bvalidationSchema\b/.test(searchRegion),
  };
}

function checkPluginRoutesStatic(entrySource: string): string[] {
  const errors: string[] = [];
  const cleaned = stripCommentsSimple(entrySource);
  if (!/type\s*:\s*["']route["']/.test(cleaned)) {
    return errors;
  }
  if (!/\brequiredCapabilities\s*:/.test(cleaned)) {
    errors.push("[Security Violation] Plugin declares route parts without requiredCapabilities");
  }
  return errors;
}

function buildSummary(entries: readonly ExtensionCertificationEntry[]): CertificationSummary {
  const byCategory: CertificationSummary["byCategory"] = {
    plugin: { total: 0, certified: 0, failed: 0 },
    "core-widget": { total: 0, certified: 0, failed: 0 },
    "custom-widget": { total: 0, certified: 0, failed: 0 },
    "dashboard-widget": { total: 0, certified: 0, failed: 0 },
  };

  for (const entry of entries) {
    const bucket = byCategory[entry.category];
    bucket.total += 1;
    if (entry.certified) {
      bucket.certified += 1;
    } else {
      bucket.failed += 1;
    }
  }

  const certified = entries.filter((e) => e.certified).length;
  return {
    total: entries.length,
    certified,
    failed: entries.length - certified,
    byCategory,
  };
}

// ============================================================================
// Single-Extension Certifiers
// ============================================================================

async function certifyCollectionWidgetDir(params: {
  widgetDir: string;
  tier: Extract<WidgetImportTier, "core" | "custom" | "marketplace">;
  category: "core-widget" | "custom-widget";
  securityMode: SecurityScanMode;
  repoRoot: string;
  cmsVersion: string;
  requireTests?: boolean;
}): Promise<ExtensionCertificationEntry> {
  const { widgetDir, tier, category, securityMode, repoRoot, cmsVersion, requireTests } = params;
  const slug = nodePath.basename(widgetDir);
  const errors: string[] = [];
  const notes: string[] = [];
  let version: string | null = null;
  let cmsRange: string | null = null;
  let sha256: string | null = null;
  let fileCount = 0;
  let auditedFindings: string[] = [];

  if (!KEBAB_SLUG_RE.test(slug)) {
    errors.push(`Widget directory "${slug}" must be kebab-case`);
  }
  if (RESERVED_SLUGS.has(slug.toLowerCase())) {
    errors.push(`[Security Violation] Widget directory "${slug}" uses reserved name`);
  }

  const indexPath = nodePath.join(widgetDir, "index.ts");
  if (!fs.existsSync(indexPath)) {
    errors.push("Missing required entry file index.ts");
  } else {
    const source = fs.readFileSync(indexPath, "utf8");
    const meta = extractWidgetMetadataFromSource(source);
    version = meta.version;
    cmsRange = meta.sveltycms;

    if (!meta.hasCreateWidget) {
      errors.push("index.ts does not define a widget via createWidget(...)");
    }
    if (version && !isStrictSemver(version)) {
      errors.push(`version "${version}" is not strict SemVer`);
    }
    if (cmsRange && !isValidCmsVersionRange(cmsRange)) {
      errors.push(`sveltycms range "${cmsRange}" is not a valid range`);
    }

    const importCheck = validateWidgetImport(
      {
        Name: meta.name ?? undefined,
        version: meta.version ?? undefined,
        sveltycms: meta.sveltycms ?? undefined,
        validationSchema: meta.hasValidationSchema ? true : undefined,
      },
      { tier, cmsVersion },
    );
    if (!importCheck.ok) {
      errors.push(...importCheck.errors);
    }
  }

  for (const requiredFile of ["input.svelte", "display.svelte"]) {
    const filePath = nodePath.join(widgetDir, requiredFile);
    if (!fs.existsSync(filePath) || fs.readFileSync(filePath, "utf8").trim().length === 0) {
      errors.push(`Missing or empty required component file ${requiredFile}`);
    }
  }

  const slugDoc = nodePath.join(widgetDir, `${slug}.mdx`);
  const readmeDoc = nodePath.join(widgetDir, "readme.mdx");
  const hasDoc =
    (fs.existsSync(slugDoc) && fs.readFileSync(slugDoc, "utf8").trim().length > 0) ||
    (fs.existsSync(readmeDoc) && fs.readFileSync(readmeDoc, "utf8").trim().length > 0);
  if (!hasDoc) {
    errors.push(`Missing required documentation file (${slug}.mdx or readme.mdx)`);
  }

  const testFiles = findExtensionTestFiles(widgetDir);
  const hasOwnTests = testFiles.length > 0;
  if (!hasOwnTests) {
    if (requireTests) {
      errors.push("Extension must ship at least one *.test.ts file (--require-tests)");
    } else if (tier === "marketplace") {
      notes.push(
        "No package-local *.test.ts found; certified via static contract & security checks",
      );
    }
  }

  try {
    const safety = await assertExtensionDirectorySafe(widgetDir, { mode: securityMode });
    sha256 = safety.sha256;
    fileCount = safety.fileCount;
    auditedFindings = safety.auditedFindings;
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  }

  return {
    id: slug,
    category,
    path: toRepoRelative(repoRoot, widgetDir),
    version,
    cmsRange,
    sha256,
    fileCount,
    hasOwnTests,
    testFiles,
    securityMode,
    auditedFindings,
    certified: errors.length === 0,
    errors,
    notes,
  };
}

async function certifyDashboardWidgetDir(params: {
  widgetDir: string;
  repoRoot: string;
  cmsVersion: string;
  requireTests?: boolean;
}): Promise<ExtensionCertificationEntry> {
  const { widgetDir, repoRoot, cmsVersion, requireTests } = params;
  const slug = nodePath.basename(widgetDir);
  const errors: string[] = [];
  const notes: string[] = [];
  let version: string | null = null;
  let cmsRange: string | null = null;
  let sha256: string | null = null;
  let fileCount = 0;

  const testFiles = findExtensionTestFiles(widgetDir);
  const hasOwnTests = testFiles.length > 0;
  if (!hasOwnTests && requireTests) {
    errors.push("Extension must ship at least one *.test.ts file (--require-tests)");
  }

  const manifestPath = nodePath.join(widgetDir, "widget.json");
  if (!fs.existsSync(manifestPath)) {
    errors.push("Missing required manifest file widget.json");
  } else {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      const report = await assertDashboardWidgetManifest(parsed, widgetDir, {
        mode: "marketplace",
        cmsVersion,
      });
      version = report.manifest.version;
      cmsRange = report.manifest.sveltycms;
      sha256 = report.safety.sha256;
      fileCount = report.safety.fileCount;
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  return {
    id: slug,
    category: "dashboard-widget",
    path: toRepoRelative(repoRoot, widgetDir),
    version,
    cmsRange,
    sha256,
    fileCount,
    hasOwnTests,
    testFiles,
    securityMode: "marketplace",
    auditedFindings: [],
    certified: errors.length === 0,
    errors,
    notes,
  };
}

async function certifySingleExternalPluginDir(params: {
  pluginDir: string;
  repoRoot: string;
  cmsVersion: string;
  requireTests?: boolean;
}): Promise<ExtensionCertificationEntry> {
  const { pluginDir, repoRoot, cmsVersion, requireTests } = params;
  const slug = nodePath.basename(pluginDir);
  const errors: string[] = [];
  const notes: string[] = [];
  let version: string | null = null;
  let cmsRange: string | null = null;
  let sha256: string | null = null;
  let fileCount = 0;

  if (!KEBAB_SLUG_RE.test(slug)) {
    errors.push(`Plugin directory "${slug}" must be kebab-case`);
  }
  if (RESERVED_SLUGS.has(slug.toLowerCase())) {
    errors.push(`[Security Violation] Plugin directory "${slug}" uses reserved name`);
  }

  // Stage only manifest + entry files in an isolated temp parent so `auditPlugins()`
  // reuses the exact canonical conformance parser without touching unrelated siblings.
  const tmpParent = fs.mkdtempSync(nodePath.join(os.tmpdir(), "svelty-cert-plugin-"));
  try {
    const stagedDir = nodePath.join(tmpParent, slug);
    fs.mkdirSync(stagedDir, { recursive: true });
    for (const candidateFile of ["index.ts", "plugin.json"]) {
      const srcFile = nodePath.join(pluginDir, candidateFile);
      if (fs.existsSync(srcFile) && fs.lstatSync(srcFile).isFile()) {
        fs.copyFileSync(srcFile, nodePath.join(stagedDir, candidateFile));
      }
    }

    const audit = auditPlugins({
      repoRoot,
      pluginsRoot: tmpParent,
      hostVersion: cmsVersion,
      allowlist: [],
    });

    const pluginAudit = audit.plugins[0];
    if (!pluginAudit) {
      errors.push("Conformance audit did not resolve a plugin package");
    } else {
      version = pluginAudit.manifest.version;
      cmsRange = pluginAudit.manifest.cmsVersionRange;
      if (pluginAudit.manifest.cmsVersionRangeInherited) {
        errors.push(
          "External marketplace plugins must declare an explicit cmsVersionRange in plugin.json or metadata",
        );
      }
      for (const check of pluginAudit.checks) {
        if (check.status === "fail") {
          errors.push(
            `${check.id}: ${check.message}${check.details.length ? ` (${check.details.join("; ")})` : ""}`,
          );
        }
      }
    }
  } finally {
    fs.rmSync(tmpParent, { recursive: true, force: true });
  }

  const indexPath = nodePath.join(pluginDir, "index.ts");
  if (fs.existsSync(indexPath) && fs.lstatSync(indexPath).isFile()) {
    errors.push(...checkPluginRoutesStatic(fs.readFileSync(indexPath, "utf8")));
  }

  const slugDoc = nodePath.join(pluginDir, `${slug}.mdx`);
  const readmeDoc = nodePath.join(pluginDir, "readme.mdx");
  const hasDoc =
    (fs.existsSync(slugDoc) && fs.readFileSync(slugDoc, "utf8").trim().length > 0) ||
    (fs.existsSync(readmeDoc) && fs.readFileSync(readmeDoc, "utf8").trim().length > 0);
  if (!hasDoc) {
    errors.push(`Missing required documentation file (${slug}.mdx or readme.mdx)`);
  }

  const testFiles = findExtensionTestFiles(pluginDir);
  const hasOwnTests = testFiles.length > 0;
  if (!hasOwnTests) {
    if (requireTests) {
      errors.push("Extension must ship at least one *.test.ts file (--require-tests)");
    } else {
      notes.push(
        "No package-local *.test.ts found; certified via static contract & security checks",
      );
    }
  }

  try {
    const safety = await assertExtensionDirectorySafe(pluginDir, { mode: "marketplace" });
    sha256 = safety.sha256;
    fileCount = safety.fileCount;
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  }

  return {
    id: slug,
    category: "plugin",
    path: toRepoRelative(repoRoot, pluginDir),
    version,
    cmsRange,
    sha256,
    fileCount,
    hasOwnTests,
    testFiles,
    securityMode: "marketplace",
    auditedFindings: [],
    certified: errors.length === 0,
    errors,
    notes,
  };
}

// ============================================================================
// Public Certification Entry Points
// ============================================================================

/**
 * Certifies every in-repo plugin, core widget, custom widget, and dashboard widget.
 */
export async function certifyInRepoExtensions(
  repoRoot = process.cwd(),
): Promise<CertificationReport> {
  const resolvedRoot = nodePath.resolve(repoRoot);
  const cmsVersion = getCmsVersion();
  const entries: ExtensionCertificationEntry[] = [];

  // 1. All in-repo plugins
  const pluginsRoot = nodePath.join(resolvedRoot, "src", "plugins");
  const pluginAuditReport = auditPlugins({
    repoRoot: resolvedRoot,
    pluginsRoot,
    hostVersion: cmsVersion,
  });
  const auditByDir = new Map(pluginAuditReport.plugins.map((p) => [p.directory, p]));
  const pluginDirs = listSubdirectories(pluginsRoot, NON_PLUGIN_DIRECTORIES);

  for (const pluginId of pluginDirs) {
    const pluginDir = nodePath.join(pluginsRoot, pluginId);
    const errors: string[] = [];
    const notes: string[] = [];
    const audit = auditByDir.get(pluginId);

    if (!audit) {
      errors.push("Plugin was not included in conformance audit");
    } else if (!audit.ok) {
      for (const check of audit.checks) {
        if (check.status === "fail") {
          errors.push(
            `${check.id}: ${check.message}${check.details.length ? ` (${check.details.join("; ")})` : ""}`,
          );
        }
      }
    }

    const docPath = nodePath.join(pluginDir, `${pluginId}.mdx`);
    if (!fs.existsSync(docPath) || fs.readFileSync(docPath, "utf8").trim().length === 0) {
      errors.push(`Missing or empty documentation file ${pluginId}.mdx`);
    }

    const indexPath = nodePath.join(pluginDir, "index.ts");
    if (fs.existsSync(indexPath)) {
      errors.push(...checkPluginRoutesStatic(fs.readFileSync(indexPath, "utf8")));
    }

    let sha256: string | null = null;
    let fileCount = 0;
    let auditedFindings: string[] = [];
    try {
      const safety = await assertExtensionDirectorySafe(pluginDir, { mode: "first-party" });
      sha256 = safety.sha256;
      fileCount = safety.fileCount;
      auditedFindings = safety.auditedFindings;
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }

    const testFiles = findExtensionTestFiles(pluginDir);
    entries.push({
      id: pluginId,
      category: "plugin",
      path: toRepoRelative(resolvedRoot, pluginDir),
      version: audit?.manifest.version ?? null,
      cmsRange: audit?.manifest.cmsVersionRange ?? null,
      sha256,
      fileCount,
      hasOwnTests: testFiles.length > 0,
      testFiles,
      securityMode: "first-party",
      auditedFindings,
      certified: errors.length === 0,
      errors,
      notes,
    });
  }

  // 2. All core widgets
  const coreRoot = nodePath.join(resolvedRoot, "src", "widgets", "core");
  for (const folder of listSubdirectories(coreRoot)) {
    entries.push(
      await certifyCollectionWidgetDir({
        widgetDir: nodePath.join(coreRoot, folder),
        tier: "core",
        category: "core-widget",
        securityMode: "first-party",
        repoRoot: resolvedRoot,
        cmsVersion,
      }),
    );
  }

  // 3. All custom widgets
  const customRoot = nodePath.join(resolvedRoot, "src", "widgets", "custom");
  for (const folder of listSubdirectories(customRoot)) {
    entries.push(
      await certifyCollectionWidgetDir({
        widgetDir: nodePath.join(customRoot, folder),
        tier: "custom",
        category: "custom-widget",
        securityMode: "first-party",
        repoRoot: resolvedRoot,
        cmsVersion,
      }),
    );
  }

  // 4. All dashboard widgets (strict marketplace scan!)
  const dashboardRoot = nodePath.join(
    resolvedRoot,
    "src",
    "routes",
    "(app)",
    "dashboard",
    "widgets",
  );
  for (const folder of listSubdirectories(dashboardRoot)) {
    entries.push(
      await certifyDashboardWidgetDir({
        widgetDir: nodePath.join(dashboardRoot, folder),
        repoRoot: resolvedRoot,
        cmsVersion,
      }),
    );
  }

  const summary = buildSummary(entries);
  return {
    ok: summary.failed === 0 && summary.total > 0,
    mode: "in-repo",
    generatedAt: nowISODateString(),
    hostCmsVersion: cmsVersion,
    summary,
    entries,
  };
}

/**
 * Certifies a single external / third-party extension directory BEFORE publishing to
 * `marketplace.sveltycms.com` or installing into a CMS instance.
 * Always enforces strict `"marketplace"` security scanning.
 */
export async function certifyExternalExtension(
  options: ExternalCertifyOptions,
): Promise<CertificationReport> {
  const repoRoot = nodePath.resolve(options.repoRoot ?? process.cwd());
  const extensionDir = nodePath.resolve(options.extensionPath);
  const cmsVersion = options.cmsVersion ?? getCmsVersion();

  if (!fs.existsSync(extensionDir)) {
    throw new Error(`Extension directory not found: ${extensionDir}`);
  }

  let entry: ExtensionCertificationEntry;
  switch (options.type) {
    case "plugin":
      entry = await certifySingleExternalPluginDir({
        pluginDir: extensionDir,
        repoRoot,
        cmsVersion,
        requireTests: options.requireTests,
      });
      break;
    case "widget":
      entry = await certifyCollectionWidgetDir({
        widgetDir: extensionDir,
        tier: "marketplace",
        category: "custom-widget",
        securityMode: "marketplace",
        repoRoot,
        cmsVersion,
        requireTests: options.requireTests,
      });
      break;
    case "dashboard":
      entry = await certifyDashboardWidgetDir({
        widgetDir: extensionDir,
        repoRoot,
        cmsVersion,
        requireTests: options.requireTests,
      });
      break;
  }

  const summary = buildSummary([entry]);
  return {
    ok: entry.certified,
    mode: "external",
    generatedAt: nowISODateString(),
    hostCmsVersion: cmsVersion,
    summary,
    entries: [entry],
  };
}

// ============================================================================
// Report Formatting & CLI
// ============================================================================

export function formatCertificationReport(report: CertificationReport): string {
  const lines: string[] = [];
  const header =
    report.mode === "external"
      ? `SveltyCMS Marketplace Extension Certification (external) — CMS ${report.hostCmsVersion}`
      : `SveltyCMS Marketplace Extension Certification (in-repo) — CMS ${report.hostCmsVersion}`;

  lines.push(header);
  lines.push("=".repeat(header.length));
  lines.push("");

  const idWidth = Math.max(9, ...report.entries.map((e) => e.id.length));
  const catWidth = Math.max(8, ...report.entries.map((e) => e.category.length));
  const verWidth = Math.max(7, ...report.entries.map((e) => (e.version ?? "-").length));

  lines.push(
    `${"Extension".padEnd(idWidth)}  ${"Category".padEnd(catWidth)}  ${"Version".padEnd(verWidth)}  Status  SHA-256 (short)  Files`,
  );
  lines.push(
    `${"-".repeat(idWidth)}  ${"-".repeat(catWidth)}  ${"-".repeat(verWidth)}  ------  ---------------  -----`,
  );

  for (const entry of report.entries) {
    const status = entry.certified ? "PASS  " : "FAIL  ";
    const shortHash = entry.sha256 ? entry.sha256.slice(0, 12) : "------------";
    const auditSuffix =
      entry.auditedFindings.length > 0
        ? `  [audited first-party: ${entry.auditedFindings.length}]`
        : "";
    lines.push(
      `${entry.id.padEnd(idWidth)}  ${entry.category.padEnd(catWidth)}  ${(entry.version ?? "-").padEnd(verWidth)}  ${status}  ${shortHash.padEnd(15)}  ${String(entry.fileCount).padStart(5)}${auditSuffix}`,
    );
    for (const note of entry.notes) {
      lines.push(`  NOTE: ${note}`);
    }
    for (const err of entry.errors) {
      lines.push(`  FAIL: ${err}`);
    }
  }

  lines.push("");
  if (report.mode === "in-repo") {
    const { byCategory } = report.summary;
    lines.push(
      `Breakdown: plugins ${byCategory.plugin.certified}/${byCategory.plugin.total}, ` +
        `core widgets ${byCategory["core-widget"].certified}/${byCategory["core-widget"].total}, ` +
        `custom widgets ${byCategory["custom-widget"].certified}/${byCategory["custom-widget"].total}, ` +
        `dashboard widgets ${byCategory["dashboard-widget"].certified}/${byCategory["dashboard-widget"].total}.`,
    );
  }
  lines.push(
    `Result: ${report.summary.certified}/${report.summary.total} certified (${report.summary.failed} failed) — ${report.ok ? "100% CERTIFIED" : "CERTIFICATION FAILED"}.`,
  );

  return lines.join("\n");
}

function usage(): string {
  return [
    "Usage:",
    "  bun run scripts/marketplace/certify-extension.ts [--json]",
    "  bun run scripts/marketplace/certify-extension.ts --path=<dir> --type=plugin|widget|dashboard [--json] [--require-tests]",
    "",
    "Options:",
    "  --path=<dir>       Certify a single external/third-party extension directory",
    "  --type=<kind>      Extension type for --path: plugin | widget | dashboard",
    "  --require-tests    Require the external package to include at least one *.test.ts file",
    "  --json             Emit machine-readable JSON report for CI / marketplace ingestion",
    "  -h, --help         Show this help text",
  ].join("\n");
}

function readArgValue(argv: readonly string[], flag: string): string | null {
  const prefix = `${flag}=`;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith(prefix)) {
      return arg.slice(prefix.length);
    }
    if (arg === flag && i + 1 < argv.length) {
      return argv[i + 1];
    }
  }
  return null;
}

async function runCli(argv: readonly string[]): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(usage());
    return 0;
  }

  const jsonOutput = argv.includes("--json");
  const requireTests = argv.includes("--require-tests");
  const targetPath = readArgValue(argv, "--path");
  const rawType = readArgValue(argv, "--type");

  let report: CertificationReport;
  if (targetPath !== null || rawType !== null) {
    if (!targetPath) {
      throw new Error("--path=<dir> is required when --type is specified");
    }
    if (rawType !== "plugin" && rawType !== "widget" && rawType !== "dashboard") {
      throw new Error(
        `Invalid or missing --type="${rawType ?? ""}" (expected plugin | widget | dashboard)`,
      );
    }
    report = await certifyExternalExtension({
      extensionPath: targetPath,
      type: rawType,
      requireTests,
    });
  } else {
    report = await certifyInRepoExtensions(process.cwd());
  }

  if (jsonOutput) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatCertificationReport(report));
  }

  return report.ok ? 0 : 1;
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  const normalized = entry.replaceAll("\\", "/");
  return (
    normalized === "scripts/marketplace/certify-extension.ts" ||
    normalized.endsWith("/scripts/marketplace/certify-extension.ts")
  );
}

/**
 * The certification import graph pulls in modules that register long-lived
 * handles (cache janitor, logger flush). They keep the event loop alive after
 * the report is printed, so the CLI would never return and every pre-push
 * "Extension certification & sandbox tests" step would hang until the gate is
 * killed. Flush stdout first (a piped write can still be queued), then exit.
 */
function exitWhenFlushed(code: number): void {
  process.stdout.write("", () => {
    process.exit(code);
  });
}

if (isDirectRun()) {
  runCli(process.argv.slice(2))
    .then((code) => {
      exitWhenFlushed(code);
    })
    .catch((err) => {
      console.error(`[certify-extension] ${err instanceof Error ? err.message : String(err)}`);
      exitWhenFlushed(1);
    });
}
