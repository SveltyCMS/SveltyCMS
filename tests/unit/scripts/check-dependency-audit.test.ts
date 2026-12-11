/**
 * @file tests/unit/scripts/check-dependency-audit.test.ts
 * @description Dependency-audit gate (card t_777adabc): parser, baseline
 * classification (new high/critical fail, new moderate/low report) and the
 * `package@version` + fixed-range rendering.
 */

import { describe, expect, it } from "vitest";
import {
  classifyFindings,
  formatFinding,
  normalizeSeverity,
  parseAuditFindings,
  type Baseline,
  type Finding,
} from "../../../scripts/security/check-dependency-audit";

function baseline(findings: Baseline["findings"]): Baseline {
  return { generatedAt: "2026-12-11", note: "test", findings };
}

describe("check-dependency-audit", () => {
  it("normalizes severities", () => {
    expect(normalizeSeverity("CRITICAL")).toBe("critical");
    expect(normalizeSeverity("Medium")).toBe("moderate");
    expect(normalizeSeverity("info")).toBe("low");
    expect(normalizeSeverity(undefined)).toBe("unknown");
  });

  it("parses package-keyed bun audit JSON", () => {
    const findings = parseAuditFindings({
      ws: [
        {
          id: "GHSA-3xgq-45jj-v275",
          severity: "high",
          title: "ReDoS",
          url: "https://github.com/advisories/GHSA-3xgq-45jj-v275",
          vulnerable_versions: "<8.17.1",
          patched_versions: ">=8.17.1",
        },
      ],
      tar: [{ id: "GHSA-8qq5-rm4j-mr97", severity: "moderate", patched_versions: ">=6.2.1" }],
    });
    expect(findings).toHaveLength(2);
    expect(findings[0]).toMatchObject({
      package: "tar",
      advisory: "GHSA-8qq5-rm4j-mr97",
      severity: "moderate",
      fixedRange: ">=6.2.1",
    });
    expect(findings[1].package).toBe("ws");
  });

  it("parses npm-style advisories JSON", () => {
    const findings = parseAuditFindings({
      advisories: {
        1000: {
          module_name: "ws",
          severity: "high",
          url: "https://github.com/advisories/GHSA-3xgq-45jj-v275",
        },
      },
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ package: "ws", advisory: "GHSA-3xgq-45jj-v275" });
  });

  it("fails new high/critical and reports new moderate/low", () => {
    const current: Finding[] = [
      { package: "ws", advisory: "GHSA-new-high", severity: "high" },
      { package: "tar", advisory: "GHSA-new-mod", severity: "moderate" },
      { package: "old", advisory: "GHSA-known", severity: "high" },
    ];
    const result = classifyFindings(
      current,
      baseline([{ package: "old", advisory: "GHSA-known", severity: "high" }]),
    );
    expect(result.fail.map((f) => f.advisory)).toEqual(["GHSA-new-high"]);
    expect(result.report.map((f) => f.advisory)).toEqual(["GHSA-new-mod"]);
    expect(result.resolved).toEqual([]);
  });

  it("fails a baselined advisory that escalated (low → critical)", () => {
    const result = classifyFindings(
      [{ package: "ws", advisory: "GHSA-known", severity: "critical" }],
      baseline([{ package: "ws", advisory: "GHSA-known", severity: "low" }]),
    );
    expect(result.fail.map((f) => f.advisory)).toEqual(["GHSA-known"]);
    expect(result.report).toEqual([]);
  });

  it("treats unknown severity as failing (fail-closed)", () => {
    const result = classifyFindings(
      [{ package: "x", advisory: "GHSA-unknown", severity: "unknown" }],
      null,
    );
    expect(result.fail).toHaveLength(1);
  });

  it("reports baseline entries that disappeared", () => {
    const result = classifyFindings(
      [],
      baseline([{ package: "old", advisory: "GHSA-gone", severity: "low" }]),
    );
    expect(result.resolved).toEqual([{ package: "old", advisory: "GHSA-gone", severity: "low" }]);
  });

  it("renders package@version and the fixed range", () => {
    const line = formatFinding({
      package: "ws",
      version: "8.17.0",
      advisory: "GHSA-3xgq-45jj-v275",
      severity: "high",
      title: "ReDoS",
      vulnerableVersions: "<8.17.1",
      fixedRange: ">=8.17.1",
    });
    expect(line).toContain("ws@8.17.0");
    expect(line).toContain("[high]");
    expect(line).toContain("GHSA-3xgq-45jj-v275");
    expect(line).toContain("fixed: >=8.17.1");
    expect(line).toContain("vulnerable: <8.17.1");
  });
});
