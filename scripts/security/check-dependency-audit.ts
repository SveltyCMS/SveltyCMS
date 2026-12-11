#!/usr/bin/env bun
/**
 * @file scripts/security/check-dependency-audit.ts
 * @description
 * Severity-aware dependency-audit gate (the fix for the competitor's CVE class).
 *
 * Runs `bun audit --json`, compares the findings against a committed baseline,
 * and:
 *   - FAILS on NEW high/critical advisories (and on an unidentifiable audit
 *     failure — a format change must never silently pass),
 *   - REPORTS new moderate/low advisories without failing,
 *   - NAMES `package@version` and the fixed range for every finding,
 *   - reports baseline entries that are no longer detected.
 *
 * The previous CI step (`bun audit --severity=high … || true`) could never fail
 * a build and hid the moderate class; `risk-audit.ts` gated locally but CI did
 * not run it. This gate is the CI-grade equivalent, with an explicit baseline.
 *
 * ### Usage
 *   bun run scripts/security/check-dependency-audit.ts            # gate
 *   bun run scripts/security/check-dependency-audit.ts --update   # rewrite baseline after review
 *   bun run scripts/security/check-dependency-audit.ts --json     # machine report
 *
 * Exit codes: 0 ok, 1 new high/critical or unidentifiable failure.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { nowISODateString } from "@utils/date";

export type Severity = "critical" | "high" | "moderate" | "low" | "unknown";

export interface Finding {
  package: string;
  version?: string;
  advisory: string;
  severity: Severity;
  title?: string;
  url?: string;
  vulnerableVersions?: string;
  fixedRange?: string;
}

export interface BaselineEntry {
  package: string;
  advisory: string;
  severity: Severity;
}

export interface Baseline {
  generatedAt: string;
  note: string;
  findings: BaselineEntry[];
}

const BASELINE_PATH = join("scripts", "security", "dependency-audit-baseline.json");
const FAIL_RANK = 3;
const RANK: Record<Severity, number> = {
  low: 1,
  moderate: 2,
  high: 3,
  critical: 4,
  unknown: FAIL_RANK,
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normalizeSeverity(value: unknown): Severity {
  const severity = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (severity === "critical") return "critical";
  if (severity === "high") return "high";
  if (severity === "moderate" || severity === "medium") return "moderate";
  if (severity === "low" || severity === "info") return "low";
  return "unknown";
}

function stringField(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

function advisoryId(record: Record<string, unknown>): string | null {
  for (const key of ["id", "github_advisory_id", "ghsa_id", "advisory"]) {
    const value = record[key];
    if (typeof value !== "string") continue;
    const match = value.match(/GHSA-[a-z0-9-]+/i);
    if (match) return match[0];
  }
  if (typeof record.url === "string") {
    const match = record.url.match(/GHSA-[a-z0-9-]+/i);
    if (match) return match[0];
  }
  return null;
}

function toFinding(pkg: string, record: Record<string, unknown>): Finding {
  const title = stringField(record, ["title"]);
  return {
    package: pkg,
    version: stringField(record, ["version", "installed_version"]),
    advisory: advisoryId(record) ?? `UNIDENTIFIED:${title ?? pkg}`,
    severity: normalizeSeverity(record.severity),
    title,
    url: stringField(record, ["url"]),
    vulnerableVersions: stringField(record, ["vulnerable_versions", "vulnerableVersions", "range"]),
    fixedRange: stringField(record, [
      "patched_versions",
      "patchedVersions",
      "fix_available",
      "fixed",
    ]),
  };
}

function keyOf(entry: { package: string; advisory: string }): string {
  return `${entry.package}::${entry.advisory}`;
}

/**
 * Parse `bun audit --json`. Supports both shapes seen in the wild:
 * npm-style `{ advisories: { <id>: { module_name, severity, … } } }` and the
 * package-keyed `{ <pkg>: [ { id, url, title, severity, … } ] }`.
 */
export function parseAuditFindings(raw: unknown): Finding[] {
  if (!isObject(raw)) return [];
  const collected: Finding[] = [];

  if (isObject(raw.advisories)) {
    for (const [id, value] of Object.entries(raw.advisories)) {
      if (!isObject(value)) continue;
      const pkg = stringField(value, ["module_name", "packageName", "package", "name"]) ?? id;
      collected.push(toFinding(pkg, { ...value, id: value.id ?? id }));
    }
  }

  for (const [pkg, value] of Object.entries(raw)) {
    if (pkg === "advisories" || pkg === "metadata" || pkg === "lockfileVersion") continue;
    if (!Array.isArray(value)) continue;
    for (const entry of value) if (isObject(entry)) collected.push(toFinding(pkg, entry));
  }

  const byKey = new Map<string, Finding>();
  for (const finding of collected) byKey.set(keyOf(finding), finding);
  return [...byKey.values()].sort((a, b) =>
    keyOf(a) < keyOf(b) ? -1 : keyOf(a) > keyOf(b) ? 1 : 0,
  );
}

export interface Classification {
  /** New high/critical (or unknown severity) findings — fail the build. */
  fail: Finding[];
  /** New moderate/low findings — reported, not failing. */
  report: Finding[];
  /** Baseline entries no longer detected. */
  resolved: BaselineEntry[];
}

export function classifyFindings(
  findings: readonly Finding[],
  baseline: Baseline | null,
): Classification {
  const knownRank = new Map<string, number>();
  for (const entry of baseline?.findings ?? []) {
    knownRank.set(keyOf(entry), RANK[entry.severity]);
  }
  const current = new Set(findings.map((finding) => keyOf(finding)));
  const fail: Finding[] = [];
  const report: Finding[] = [];
  for (const finding of findings) {
    const rank = RANK[finding.severity];
    const baselined = knownRank.get(keyOf(finding));
    if (baselined === undefined) {
      if (rank >= FAIL_RANK) fail.push(finding);
      else report.push(finding);
      continue;
    }
    // A baselined advisory that ESCALATED (e.g. low → critical by a new version)
    // must fail — that is exactly the class this gate exists to catch.
    if (rank > baselined) fail.push(finding);
  }
  const resolved = (baseline?.findings ?? []).filter((entry) => !current.has(keyOf(entry)));
  return { fail, report, resolved };
}

export function formatFinding(finding: Finding): string {
  const pkg = finding.version ? `${finding.package}@${finding.version}` : finding.package;
  const fixed = finding.fixedRange ? `fixed: ${finding.fixedRange}` : "no fix published";
  const vulnerable = finding.vulnerableVersions
    ? ` (vulnerable: ${finding.vulnerableVersions})`
    : "";
  return `${pkg} [${finding.severity}] ${finding.advisory}${vulnerable} — ${
    finding.title ?? "advisory"
  } — ${fixed}`;
}

export function loadBaseline(root = process.cwd()): Baseline | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(root, BASELINE_PATH), "utf8"));
    if (!isObject(parsed)) return null;
    const rawEntries: unknown = parsed.findings;
    if (!Array.isArray(rawEntries)) return null;
    const entries = rawEntries as unknown[];
    return {
      generatedAt: typeof parsed.generatedAt === "string" ? parsed.generatedAt : "unknown",
      note: typeof parsed.note === "string" ? parsed.note : "",
      findings: entries
        .filter(
          (entry): entry is BaselineEntry =>
            isObject(entry) &&
            typeof entry.package === "string" &&
            typeof entry.advisory === "string",
        )
        .map((entry) => ({
          package: entry.package,
          advisory: entry.advisory,
          severity: normalizeSeverity(entry.severity),
        })),
    };
  } catch {
    // catch-allow: a missing baseline is reported by the caller (all findings become "new")
    return null;
  }
}

function writeBaseline(findings: readonly Finding[]): void {
  const entries = findings
    .map((finding) => ({
      package: finding.package,
      advisory: finding.advisory,
      severity: finding.severity,
    }))
    .sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : keyOf(a) > keyOf(b) ? 1 : 0));
  const baseline: Baseline = {
    generatedAt: nowISODateString().slice(0, 10),
    note: "Reviewed dependency advisories. New high/critical findings fail CI; new moderate/low are reported. Regenerate with --update after review.",
    findings: entries,
  };
  writeFileSync(join(process.cwd(), BASELINE_PATH), `${JSON.stringify(baseline, null, 2)}\n`);
}

async function runBunAudit(): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["bun", "audit", "--json"], {
    cwd: process.cwd(),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

async function main(): Promise<number> {
  const update = process.argv.includes("--update");
  const json = process.argv.includes("--json");

  const { exitCode, stdout, stderr } = await runBunAudit();

  let raw: unknown = null;
  const trimmed = stdout.trim();
  if (trimmed.length === 0) raw = {};
  else {
    try {
      raw = JSON.parse(trimmed);
    } catch {
      raw = null;
    }
  }

  if (raw === null) {
    console.error(
      "❌ Dependency audit produced unparsable output — failing closed (a format change must not pass).",
    );
    if (stderr.trim()) console.error(stderr.trim());
    return 1;
  }

  const findings = parseAuditFindings(raw);

  if (exitCode !== 0 && findings.length === 0) {
    console.error(
      "❌ bun audit failed with no identifiable advisory — failing closed (a format change must not pass).",
    );
    if (stderr.trim()) console.error(stderr.trim());
    return 1;
  }

  if (update) {
    writeBaseline(findings);
    console.log(`✅ dependency-audit baseline updated (${findings.length} finding(s)).`);
    return 0;
  }

  const baseline = loadBaseline();
  const { fail, report, resolved } = classifyFindings(findings, baseline);

  if (json) {
    console.log(JSON.stringify({ exitCode, findings, fail, report, resolved }, null, 2));
  } else {
    if (baseline) {
      console.log(
        `Dependency audit: ${findings.length} finding(s), baseline ${baseline.findings.length} (${baseline.generatedAt}).`,
      );
    } else {
      console.log("Dependency audit: no baseline file — every finding is treated as new.");
    }
    if (report.length > 0) {
      console.log(`\n⚠️  New moderate/low advisories (reported, not failing):`);
      for (const finding of report) console.log(`  ${formatFinding(finding)}`);
    }
    if (resolved.length > 0) {
      console.log(`\nℹ️  Baseline advisories no longer reported:`);
      for (const entry of resolved) console.log(`  ${entry.package} ${entry.advisory}`);
    }
    if (fail.length > 0) {
      console.error(`\n❌ New high/critical advisories — failing:`);
      for (const finding of fail) console.error(`  ${formatFinding(finding)}`);
      return 1;
    }
    console.log("\n✅ No new high/critical dependency advisories.");
  }

  return fail.length > 0 ? 1 : 0;
}

if (import.meta.main) {
  process.exit(await main());
}
