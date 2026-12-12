/**
 * @file scripts/marketplace/safety.ts
 * @description Pre-flight safety gate for extensions (plugins, custom widgets,
 * dashboard widgets) that flags a package likely to crash or degrade the CMS
 * before it is enabled.
 *
 * The runtime sandbox (`src/plugins/sandbox.ts`) already owns the error
 * boundary and execution timeouts. This gate is the static pre-flight: it reads
 * source text instead of importing extension code, so runes, Vite-only
 * `import.meta.env`, and lazy `.svelte` imports cannot execute here. An opt-in
 * `--runtime` probe performs one bounded import per plugin in a child process.
 *
 * Severity model — hard errors are only the crash/safety classes:
 * - error: server-only import in a client entry, dynamic `require(`, `eval(`,
 *   `new Function(`, `child_process`, `process.exit(`, a failed runtime probe
 * - warn: packaging gaps (missing files, enabled-by-default, widget metadata,
 *   folder naming, missing `tests/`), module-scope raw timers
 *
 * Usage:
 *   bun run scripts/marketplace/safety.ts [--runtime] [--json] [--help]
 *
 * Features:
 * - Static packaging checks for plugins, custom widgets, dashboard widgets
 * - Server-only import detection (static imports only; SSR-guarded dynamic
 *   imports stay allowed)
 * - Dangerous module-scope pattern detection and raw-timer warnings
 * - Disabled-by-default verification (`metadata.enabled === false`)
 * - Opt-in bounded runtime import probe; Svelte-rune modules are reported as
 *   `skipped (rune module)` because plain Bun cannot execute runes
 * - JSON output; exit code 1 only on error findings
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { spawn } from "node:child_process";
import { NON_PLUGIN_DIRECTORIES } from "./conformance.ts";

// ============================================================================
// Public types
// ============================================================================

export type FindingSeverity = "error" | "warn";

export type SafetyRule =
  | "missing-entry"
  | "missing-manifest"
  | "manifest-json"
  | "enabled-by-default"
  | "server-only-import"
  | "dynamic-require"
  | "dangerous-pattern"
  | "module-scope-timer"
  | "runtime-probe"
  | "kebab-case"
  | "widget-factory"
  | "widget-version"
  | "widget-author"
  | "widget-input"
  | "widget-display"
  | "widget-tests"
  | "dashboard-widget-manifest"
  | "dashboard-widget-entry";

/**
 * Single source of truth for error-vs-warn classification. `makeFinding` reads
 * this map, so a rule can never be introduced with an implicit severity.
 */
export const RULE_SEVERITY: Readonly<Record<SafetyRule, FindingSeverity>> = {
  "missing-entry": "warn",
  "missing-manifest": "warn",
  "manifest-json": "warn",
  "enabled-by-default": "warn",
  "server-only-import": "error",
  "dynamic-require": "error",
  "dangerous-pattern": "error",
  "module-scope-timer": "warn",
  "runtime-probe": "error",
  "kebab-case": "warn",
  "widget-factory": "warn",
  "widget-version": "warn",
  "widget-author": "warn",
  "widget-input": "warn",
  "widget-display": "warn",
  "widget-tests": "warn",
  "dashboard-widget-manifest": "warn",
  "dashboard-widget-entry": "warn",
};

export interface SafetyFinding {
  rule: SafetyRule;
  severity: FindingSeverity;
  /** Directory name of the extension that produced the finding. */
  extension: string;
  /** Repo-relative path of the offending file. */
  file: string;
  message: string;
  /** Optional matched token/line for reviewers. */
  evidence?: string;
}

export interface RuntimeProbeResult {
  extension: string;
  status: "ok" | "failed" | "skipped";
  reason: string;
  durationMs: number;
}

export interface SafetySummary {
  plugins: number;
  widgets: number;
  dashboardWidgets: number;
  errors: number;
  warnings: number;
}

export interface SafetyReport {
  ok: boolean;
  runtimeProbe: boolean;
  summary: SafetySummary;
  findings: SafetyFinding[];
  probe: RuntimeProbeResult[];
}

export interface SafetyOptions {
  /** Repository root (the directory containing `package.json` and `src/`). */
  repoRoot: string;
  /** Plugin root override for fixture-based tests. Defaults to `<repoRoot>/src/plugins`. */
  pluginsRoot?: string;
  /** Widget root override. Defaults to `<repoRoot>/src/widgets/custom`. */
  widgetsRoot?: string;
  /** Dashboard widget root override. Defaults to `<repoRoot>/src/routes/(app)/dashboard/widgets`. */
  dashboardWidgetsRoot?: string;
  /** Run the bounded import probe. Off by default; the fast gate never sets it. */
  runtime?: boolean;
  /** Per-plugin probe timeout. Defaults to 2500 ms. */
  probeTimeoutMs?: number;
}

export interface PluginSources {
  name: string;
  dir: string;
  entrySource: string | null;
  manifestSource: string | null;
}

export interface WidgetSources {
  name: string;
  dir: string;
  entrySource: string | null;
  hasInput: boolean;
  hasDisplay: boolean;
  hasTests: boolean;
}

export interface DashboardWidgetSources {
  name: string;
  dir: string;
  widgetJsonSource: string | null;
  hasIndex: boolean;
}

export interface ServerImportFinding {
  specifier: string;
  line: number;
}

export interface DangerousPatternFinding {
  pattern: string;
  line: number;
}

export interface TimerFinding {
  call: string;
  line: number;
}

// ============================================================================
// Source helpers (comment/string aware, no parser dependency)
// ============================================================================

/** Skip a quoted string or template literal; returns the index after it. */
function skipString(source: string, start: number): number {
  const quote = source[start];
  let index = start + 1;
  while (index < source.length) {
    if (source[index] === "\\") {
      index += 2;
      continue;
    }
    if (source[index] === quote) return index + 1;
    index += 1;
  }
  return source.length;
}

/** Blank comments while preserving string literals and line numbers. */
export function stripComments(source: string): string {
  const out = source.split("");
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    const next = source[index + 1];
    if (char === "/" && next === "/") {
      while (index < source.length && source[index] !== "\n") {
        out[index] = " ";
        index += 1;
      }
      continue;
    }
    if (char === "/" && next === "*") {
      out[index] = " ";
      out[index + 1] = " ";
      index += 2;
      while (index < source.length && !(source[index] === "*" && source[index + 1] === "/")) {
        if (source[index] !== "\n") out[index] = " ";
        index += 1;
      }
      if (index < source.length) {
        out[index] = " ";
        out[index + 1] = " ";
        index += 2;
      }
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      index = skipString(source, index);
      continue;
    }
    index += 1;
  }
  return out.join("");
}

/** Blank comments and string literals, keeping newlines so line numbers hold. */
export function maskCode(source: string): string {
  const stripped = stripComments(source);
  const out = stripped.split("");
  let index = 0;
  while (index < stripped.length) {
    const char = stripped[index];
    if (char === '"' || char === "'" || char === "`") {
      out[index] = " ";
      index += 1;
      while (index < stripped.length) {
        if (stripped[index] === "\\") {
          out[index] = " ";
          out[index + 1] = " ";
          index += 2;
          continue;
        }
        if (stripped[index] === char) {
          out[index] = " ";
          index += 1;
          break;
        }
        if (stripped[index] !== "\n") out[index] = " ";
        index += 1;
      }
      continue;
    }
    index += 1;
  }
  return out.join("");
}

function lineAt(source: string, index: number): number {
  let line = 1;
  for (let cursor = 0; cursor < index && cursor < source.length; cursor += 1) {
    if (source[cursor] === "\n") line += 1;
  }
  return line;
}

function findMatchingBrace(source: string, openIndex: number): number {
  let depth = 0;
  let index = openIndex;
  while (index < source.length) {
    const char = source[index];
    if (char === '"' || char === "'" || char === "`") {
      index = skipString(source, index);
      continue;
    }
    if (char === "{") depth += 1;
    if (char === "}") {
      depth -= 1;
      if (depth === 0) return index;
    }
    index += 1;
  }
  return -1;
}

function braceDepthAt(source: string, target: number): number {
  let depth = 0;
  for (let index = 0; index < target; index += 1) {
    if (source[index] === "{") depth += 1;
    if (source[index] === "}") depth -= 1;
  }
  return depth;
}

function extractMetadataObject(source: string): string | null {
  const clean = stripComments(source);
  const match = /\bmetadata\s*:\s*\{/.exec(clean);
  if (!match) return null;
  const open = clean.indexOf("{", match.index);
  const end = findMatchingBrace(clean, open);
  return end === -1 ? null : clean.slice(open, end + 1);
}

function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonObject(source: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(source);
    return isJsonRecord(value) ? value : null;
  } catch {
    // catch-allow: invalid JSON is reported as a manifest-json finding by the caller.
    return null;
  }
}

// ============================================================================
// Pure rules
// ============================================================================

const SERVER_NODE_MODULES: ReadonlySet<string> = new Set(["fs", "path", "crypto", "child_process"]);

const SERVER_ALIASES: ReadonlySet<string> = new Set(["@src/databases/db", "@src/plugins/settings"]);

/** A client entry may not import these; static imports only. */
export function isServerOnlySpecifier(specifier: string): boolean {
  const bare = specifier.startsWith("node:") ? specifier.slice(5) : specifier;
  if (SERVER_NODE_MODULES.has(bare)) return true;
  if (specifier.startsWith("node:")) {
    const moduleName = specifier.slice(5).split("/")[0];
    if (SERVER_NODE_MODULES.has(moduleName)) return true;
  }
  if (SERVER_ALIASES.has(specifier)) return true;
  for (const alias of SERVER_ALIASES) {
    if (specifier.startsWith(`${alias}/`)) return true;
  }
  if (specifier.includes(".server/")) return true;
  return /(^|\/)\.?[^/]*\.server(?:\.[cm]?[jt]s)?$/.test(specifier);
}

/**
 * Detects static `import`/`export … from` of server-only modules. Dynamic
 * imports are intentionally excluded: `() => import("./x.server")` behind an
 * `import.meta.env.SSR` guard is the supported SSR-only pattern.
 */
export function detectServerOnlyImports(source: string): ServerImportFinding[] {
  const clean = stripComments(source);
  const findings: ServerImportFinding[] = [];
  const seen = new Set<number>();

  const fromRe = /\b(?:import|export)\s+([^;]*?)\bfrom\s*["']([^"']+)["']/g;
  let match: RegExpExecArray | null;
  while ((match = fromRe.exec(clean)) !== null) {
    const clause = match[1].trim();
    if (/^type\b/.test(clause)) continue;
    const specifier = match[2];
    if (!isServerOnlySpecifier(specifier)) continue;
    const index = match.index + match[0].lastIndexOf(specifier);
    if (seen.has(index)) continue;
    seen.add(index);
    findings.push({ specifier, line: lineAt(clean, index) });
  }

  const bareRe = /\bimport\s*["']([^"']+)["']/g;
  while ((match = bareRe.exec(clean)) !== null) {
    const specifier = match[1];
    if (!isServerOnlySpecifier(specifier)) continue;
    const index = match.index + match[0].lastIndexOf(specifier);
    if (seen.has(index)) continue;
    seen.add(index);
    findings.push({ specifier, line: lineAt(clean, index) });
  }

  return findings;
}

/** `require(` is CommonJS and forbidden in static ESM entries. */
export function detectDynamicRequire(source: string): number[] {
  const masked = maskCode(source);
  const lines: number[] = [];
  const re = /\brequire\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(masked)) !== null) {
    lines.push(lineAt(masked, match.index));
  }
  return lines;
}

/** Dangerous module-scope patterns; strings and comments are masked out. */
export function detectDangerousPatterns(source: string): DangerousPatternFinding[] {
  const masked = maskCode(source);
  const commented = stripComments(source);
  const patterns: ReadonlyArray<{ pattern: string; source: string; re: RegExp }> = [
    { pattern: "eval(", source: masked, re: /(^|[^\w.$])eval\s*\(/g },
    { pattern: "new Function(", source: masked, re: /new\s+Function\s*\(/g },
    { pattern: "process.exit(", source: masked, re: /process\.exit\s*\(/g },
    { pattern: "child_process", source: commented, re: /\bchild_process\b/g },
  ];

  const findings: DangerousPatternFinding[] = [];
  for (const entry of patterns) {
    let match: RegExpExecArray | null;
    while ((match = entry.re.exec(entry.source)) !== null) {
      findings.push({ pattern: entry.pattern, line: lineAt(entry.source, match.index) });
    }
  }
  return findings;
}

/** Raw top-level timers are flagged unless the statement chains `.unref()`. */
export function detectModuleScopeTimers(source: string): TimerFinding[] {
  const masked = maskCode(source);
  const findings: TimerFinding[] = [];
  const re = /\b(setInterval|setTimeout)\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(masked)) !== null) {
    if (braceDepthAt(masked, match.index) !== 0) continue;
    const window = masked.slice(match.index, match.index + 400);
    if (/\.unref\s*\(/.test(window)) continue;
    findings.push({ call: match[1], line: lineAt(masked, match.index) });
  }
  return findings;
}

/** Reads `metadata.enabled`; returns `null` when it is not declared. */
export function detectEnabledFlag(source: string): boolean | null {
  const metadata = extractMetadataObject(source);
  const scope = metadata ?? stripComments(source);
  const match = /\benabled\s*:\s*(true|false)\b/.exec(scope);
  if (!match) return null;
  return match[1] === "true";
}

export function isKebabCase(name: string): boolean {
  return /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(name);
}

// ============================================================================
// Extension analyzers
// ============================================================================

function makeFinding(
  rule: SafetyRule,
  extension: string,
  file: string,
  message: string,
  evidence?: string,
): SafetyFinding {
  return {
    rule,
    severity: RULE_SEVERITY[rule],
    extension,
    file,
    message,
    ...(evidence === undefined ? {} : { evidence }),
  };
}

const WIDGET_FACTORY_RE = /createWidget\s*(?:<[^>\n]*>)?\s*\(/;
const WIDGET_VERSION_RE = /\bversion\s*:\s*["'`]/;
const WIDGET_AUTHOR_RE = /\bauthor\s*:\s*["'`]/;

export function analyzePlugin(input: PluginSources): SafetyFinding[] {
  const findings: SafetyFinding[] = [];
  const entryFile = `${input.dir}/index.ts`;
  const manifestFile = `${input.dir}/plugin.json`;

  if (input.entrySource === null) {
    findings.push(
      makeFinding("missing-entry", input.name, entryFile, "missing plugin entry index.ts"),
    );
  }
  if (input.manifestSource === null) {
    findings.push(
      makeFinding("missing-manifest", input.name, manifestFile, "missing plugin.json manifest"),
    );
  }

  let manifestEnabled: boolean | null = null;
  if (input.manifestSource !== null) {
    const manifest = parseJsonObject(input.manifestSource);
    if (manifest === null) {
      findings.push(
        makeFinding("manifest-json", input.name, manifestFile, "plugin.json is not a JSON object"),
      );
    } else if (typeof manifest.enabled === "boolean") {
      manifestEnabled = manifest.enabled;
    }
  }

  const entryEnabled = input.entrySource === null ? null : detectEnabledFlag(input.entrySource);
  const enabled = entryEnabled ?? manifestEnabled;
  if (enabled !== false) {
    findings.push(
      makeFinding(
        "enabled-by-default",
        input.name,
        input.entrySource === null ? manifestFile : entryFile,
        enabled === true
          ? "metadata.enabled is true; an install must ship disabled"
          : "metadata.enabled is not false; an install must ship disabled",
      ),
    );
  }

  if (input.entrySource !== null) {
    for (const finding of detectServerOnlyImports(input.entrySource)) {
      findings.push(
        makeFinding(
          "server-only-import",
          input.name,
          entryFile,
          `client entry imports server-only module "${finding.specifier}"`,
          `line ${finding.line}`,
        ),
      );
    }
    for (const line of detectDynamicRequire(input.entrySource)) {
      findings.push(
        makeFinding(
          "dynamic-require",
          input.name,
          entryFile,
          "client entry calls require(); use static ESM imports",
          `line ${line}`,
        ),
      );
    }
    for (const finding of detectDangerousPatterns(input.entrySource)) {
      findings.push(
        makeFinding(
          "dangerous-pattern",
          input.name,
          entryFile,
          `client entry uses dangerous pattern "${finding.pattern}"`,
          `line ${finding.line}`,
        ),
      );
    }
    for (const finding of detectModuleScopeTimers(input.entrySource)) {
      findings.push(
        makeFinding(
          "module-scope-timer",
          input.name,
          entryFile,
          `module-scope ${finding.call}() is not guarded or .unref()-safe`,
          `line ${finding.line}`,
        ),
      );
    }
  }

  return findings;
}

export function analyzeWidget(input: WidgetSources): SafetyFinding[] {
  const findings: SafetyFinding[] = [];
  const entryFile = `${input.dir}/index.ts`;

  if (!isKebabCase(input.name)) {
    findings.push(
      makeFinding("kebab-case", input.name, input.dir, `folder "${input.name}" is not kebab-case`),
    );
  }

  if (input.entrySource === null) {
    findings.push(makeFinding("missing-entry", input.name, entryFile, "missing widget index.ts"));
  } else {
    if (!WIDGET_FACTORY_RE.test(input.entrySource)) {
      findings.push(
        makeFinding(
          "widget-factory",
          input.name,
          entryFile,
          "index.ts does not call createWidget(...)",
        ),
      );
    }
    if (!WIDGET_VERSION_RE.test(input.entrySource)) {
      findings.push(
        makeFinding("widget-version", input.name, entryFile, "index.ts declares no widget version"),
      );
    }
    if (!WIDGET_AUTHOR_RE.test(input.entrySource)) {
      findings.push(
        makeFinding("widget-author", input.name, entryFile, "index.ts declares no widget author"),
      );
    }
  }

  if (!input.hasInput) {
    findings.push(
      makeFinding("widget-input", input.name, `${input.dir}/input.svelte`, "missing input.svelte"),
    );
  }
  if (!input.hasDisplay) {
    findings.push(
      makeFinding(
        "widget-display",
        input.name,
        `${input.dir}/display.svelte`,
        "missing display.svelte",
      ),
    );
  }
  if (!input.hasTests) {
    findings.push(
      makeFinding("widget-tests", input.name, `${input.dir}/tests`, "missing tests/ folder"),
    );
  }

  return findings;
}

export function analyzeDashboardWidget(input: DashboardWidgetSources): SafetyFinding[] {
  const findings: SafetyFinding[] = [];

  if (!isKebabCase(input.name)) {
    findings.push(
      makeFinding("kebab-case", input.name, input.dir, `folder "${input.name}" is not kebab-case`),
    );
  }
  if (input.widgetJsonSource === null) {
    findings.push(
      makeFinding(
        "dashboard-widget-manifest",
        input.name,
        `${input.dir}/widget.json`,
        "missing widget.json manifest",
      ),
    );
  } else if (parseJsonObject(input.widgetJsonSource) === null) {
    findings.push(
      makeFinding(
        "manifest-json",
        input.name,
        `${input.dir}/widget.json`,
        "widget.json is not a JSON object",
      ),
    );
  }
  if (!input.hasIndex) {
    findings.push(
      makeFinding(
        "dashboard-widget-entry",
        input.name,
        `${input.dir}/index.svelte`,
        "missing index.svelte entry",
      ),
    );
  }

  return findings;
}

// ============================================================================
// Filesystem collection
// ============================================================================

function toRelative(repoRoot: string, target: string): string {
  const value = relative(repoRoot, target).replaceAll("\\", "/");
  return value || ".";
}

function readTextSafe(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    // catch-allow: an unreadable file is reported as a missing-file finding by the caller.
    return null;
  }
}

function listDirectories(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

const RUNE_MARKERS: readonly string[] = ["$state is not defined", "$derived", "$props"];

function probePlugin(
  extension: string,
  entryPath: string,
  timeoutMs: number,
): Promise<RuntimeProbeResult> {
  const code =
    'const { pathToFileURL } = await import("node:url");' +
    'await import(pathToFileURL(process.env.SAFETY_PROBE_ENTRY ?? "").href);';
  const startedAt = Date.now();
  const bunBin = typeof Bun !== "undefined" ? process.execPath : "bun";

  return new Promise((resolveProbe) => {
    let stderr = "";
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const child = spawn(bunBin, ["--eval", code], {
      cwd: process.cwd(),
      env: { ...process.env, SAFETY_PROBE_ENTRY: entryPath },
      stdio: ["ignore", "ignore", "pipe"],
    });

    const finish = (status: RuntimeProbeResult["status"], reason: string): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolveProbe({ extension, status, reason, durationMs: Date.now() - startedAt });
    };

    timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish("failed", `timed out after ${timeoutMs}ms`);
    }, timeoutMs);

    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
      if (stderr.length > 8000) stderr = stderr.slice(-8000);
    });

    child.on("error", (error) => finish("failed", `spawn error: ${error.message}`));
    child.on("close", (exitCode) => {
      if (exitCode === 0) {
        finish("ok", "imported without error");
        return;
      }
      if (RUNE_MARKERS.some((marker) => stderr.includes(marker))) {
        finish("skipped", "rune module");
        return;
      }
      const lastLine =
        stderr.trim().split(/\r?\n/).filter(Boolean).pop() ?? `exit code ${String(exitCode)}`;
      finish("failed", lastLine);
    });
  });
}

export async function auditExtensions(options: SafetyOptions): Promise<SafetyReport> {
  const repoRoot = resolve(options.repoRoot);
  const pluginsRoot = resolve(options.pluginsRoot ?? join(repoRoot, "src", "plugins"));
  const widgetsRoot = resolve(options.widgetsRoot ?? join(repoRoot, "src", "widgets", "custom"));
  const dashboardRoot = resolve(
    options.dashboardWidgetsRoot ??
      join(repoRoot, "src", "routes", "(app)", "dashboard", "widgets"),
  );

  const findings: SafetyFinding[] = [];
  const pluginTargets: Array<{ name: string; entryPath: string }> = [];

  const pluginDirectories = listDirectories(pluginsRoot).filter(
    (name) => !NON_PLUGIN_DIRECTORIES.has(name),
  );
  for (const name of pluginDirectories) {
    const absolute = join(pluginsRoot, name);
    const entryPath = join(absolute, "index.ts");
    const dir = toRelative(repoRoot, absolute);
    findings.push(
      ...analyzePlugin({
        name,
        dir,
        entrySource: readTextSafe(entryPath),
        manifestSource: readTextSafe(join(absolute, "plugin.json")),
      }),
    );
    pluginTargets.push({ name, entryPath });
  }

  const widgetDirectories = listDirectories(widgetsRoot);
  for (const name of widgetDirectories) {
    const absolute = join(widgetsRoot, name);
    findings.push(
      ...analyzeWidget({
        name,
        dir: toRelative(repoRoot, absolute),
        entrySource: readTextSafe(join(absolute, "index.ts")),
        hasInput: existsSync(join(absolute, "input.svelte")),
        hasDisplay: existsSync(join(absolute, "display.svelte")),
        hasTests: existsSync(join(absolute, "tests")),
      }),
    );
  }

  const dashboardDirectories = listDirectories(dashboardRoot);
  for (const name of dashboardDirectories) {
    const absolute = join(dashboardRoot, name);
    findings.push(
      ...analyzeDashboardWidget({
        name,
        dir: toRelative(repoRoot, absolute),
        widgetJsonSource: readTextSafe(join(absolute, "widget.json")),
        hasIndex: existsSync(join(absolute, "index.svelte")),
      }),
    );
  }

  const probe: RuntimeProbeResult[] = [];
  if (options.runtime) {
    const timeoutMs = options.probeTimeoutMs ?? 2500;
    for (const target of pluginTargets) {
      const result = await probePlugin(target.name, target.entryPath, timeoutMs);
      probe.push(result);
      if (result.status === "failed") {
        findings.push(
          makeFinding(
            "runtime-probe",
            target.name,
            `${toRelative(repoRoot, target.entryPath)}`,
            `bounded import failed: ${result.reason}`,
          ),
        );
      }
    }
  }

  const errors = findings.filter((finding) => finding.severity === "error").length;

  return {
    ok: errors === 0,
    runtimeProbe: options.runtime === true,
    summary: {
      plugins: pluginDirectories.length,
      widgets: widgetDirectories.length,
      dashboardWidgets: dashboardDirectories.length,
      errors,
      warnings: findings.length - errors,
    },
    findings,
    probe,
  };
}

// ============================================================================
// Output
// ============================================================================

export function formatHumanReport(report: SafetyReport): string {
  const lines: string[] = [];
  const { summary } = report;
  lines.push(
    `SveltyCMS extension safety — ${summary.plugins} plugin(s), ${summary.widgets} widget(s), ${summary.dashboardWidgets} dashboard widget(s)`,
  );
  lines.push("");

  const errors = report.findings.filter((finding) => finding.severity === "error");
  const warnings = report.findings.filter((finding) => finding.severity === "warn");

  if (errors.length === 0 && warnings.length === 0) {
    lines.push("No findings.");
  }

  for (const finding of errors) {
    lines.push(`ERROR  ${finding.extension}  ${finding.rule}  ${finding.file}`);
    lines.push(`       ${finding.message}${finding.evidence ? ` (${finding.evidence})` : ""}`);
  }

  if (warnings.length > 0) {
    if (errors.length > 0) lines.push("");
    lines.push("Warnings:");
    const grouped = new Map<SafetyRule, string[]>();
    for (const finding of warnings) {
      const bucket = grouped.get(finding.rule) ?? [];
      if (!bucket.includes(finding.extension)) bucket.push(finding.extension);
      grouped.set(finding.rule, bucket);
    }
    for (const [rule, extensions] of grouped) {
      lines.push(`  ${rule} (${extensions.length}): ${extensions.join(", ")}`);
    }
  }

  if (report.runtimeProbe) {
    lines.push("");
    lines.push("Runtime probe:");
    for (const result of report.probe) {
      lines.push(
        `  ${result.status.toUpperCase().padEnd(7)} ${result.extension} — ${result.reason} (${result.durationMs}ms)`,
      );
    }
  }

  lines.push("");
  lines.push(
    `Summary: ${summary.errors} error(s), ${summary.warnings} warning(s). ${report.runtimeProbe ? "Runtime probe enabled." : "Static checks only."}`,
  );
  return lines.join("\n");
}

// ============================================================================
// CLI
// ============================================================================

function usage(): string {
  return [
    "Usage: bun run marketplace:safety [--runtime] [--json]",
    "",
    "  --runtime  bounded import probe per plugin (off by default)",
    "  --json     emit the machine-readable report",
    "  --help     show this message",
    "",
    "Exit code: 1 only when an error finding exists.",
  ].join("\n");
}

async function runCli(argv: readonly string[]): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(usage());
    return 0;
  }

  const report = await auditExtensions({
    repoRoot: process.cwd(),
    runtime: argv.includes("--runtime"),
  });

  if (argv.includes("--json")) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatHumanReport(report));
  }

  return report.ok ? 0 : 1;
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  const normalized = entry.replaceAll("\\", "/");
  return (
    normalized === "scripts/marketplace/safety.ts" ||
    normalized.endsWith("/scripts/marketplace/safety.ts")
  );
}

if (isDirectRun()) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      console.error(`[safety] ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    });
}
