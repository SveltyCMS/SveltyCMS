/**
 * @file tests/unit/scripts/check-integration-status-strictness.test.ts
 * @description Unit tests for the integration-status strictness ratchet:
 * AST detection of loose `.toContain(*.status)` assertions, sorted baseline
 * snapshots, per-file increase/new-file failures, allowed decreases, and the
 * `--update` snapshot path (temp repo fixtures, no live config touched).
 *
 * Features:
 * - Exact `.toBe` checks pass; array-literal, message-arg, multi-line, optional
 *   chain and array-variable forms are detected
 * - Non-status `toContain`, comments and string fixtures are ignored
 * - Baseline comparison fails on increases/new files even when totals drop
 * - `--update` writes a sorted baseline with metadata total
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildIntegrationStatusStrictnessBaseline,
  compareIntegrationStatusStrictness,
  findLooseStatusAssertions,
  parseIntegrationStatusStrictnessBaseline,
  runIntegrationStatusStrictness,
  type IntegrationStatusStrictnessBaseline,
} from "../../../scripts/check/check-integration-status-strictness";

const tempRoots: string[] = [];

function makeTempRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "status-strictness-"));
  tempRoots.push(root);
  return root;
}

function writeApiTest(root: string, name: string, content: string): void {
  const dir = join(root, "tests", "integration", "api");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), content, "utf8");
}

function baselineFor(findings: ReturnType<typeof findLooseStatusAssertions>) {
  return buildIntegrationStatusStrictnessBaseline(findings);
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("findLooseStatusAssertions", () => {
  it("passes exact status assertions", () => {
    const content = [
      "expect(response.status).toBe(403);",
      "expect(res.status).not.toBe(200);",
      "expect(response.status).toEqual(201);",
    ].join("\n");

    expect(findLooseStatusAssertions(content, "x.test.ts")).toEqual([]);
  });

  it("detects an array literal accepted-status toContain assertion with its line", () => {
    const findings = findLooseStatusAssertions(
      'const res = await fetch("/api/users");\nexpect([401, 403]).toContain(res.status);',
      "x.test.ts",
    );

    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ file: "x.test.ts", line: 2 });
    expect(findings[0].assertion).toContain("expect([401, 403]).toContain(res.status)");
  });

  it("detects multi-line message-argument, optional-chain and array-variable forms", () => {
    const content = [
      "expect(",
      "  [200, 201],",
      "  `entry create failed: ${created.status}`,",
      ").toContain(created.status);",
      "expect([200, 404]).toContain(body.error?.status);",
      "const validStatuses = [200, 400, 404, 422] as const;",
      "expect(validStatuses).toContain(response.status);",
    ].join("\n");

    const findings = findLooseStatusAssertions(content, "x.test.ts");

    expect(findings).toHaveLength(3);
    expect(findings.map((finding) => finding.line)).toEqual([1, 5, 7]);
  });

  it("ignores non-status values, comments and string fixtures", () => {
    const content = [
      "// expect([401, 403]).toContain(res.status);",
      'const quoted = "expect([401, 403]).toContain(res.status)";',
      "expect([200, 201]).toContain(count);",
      'expect(["ok", "created"]).toContain(res.statusText);',
      "expect([401, 403]).not.toContain(res.status);",
      "expect(res.status).toBeIn([401, 403]);",
    ].join("\n");

    expect(findLooseStatusAssertions(content, "x.test.ts")).toEqual([]);
  });
});

describe("baseline snapshot and comparison", () => {
  it("builds sorted per-file counts with a metadata total", () => {
    const findings = [
      { file: "tests/integration/api/z.test.ts", line: 1, assertion: "a" },
      { file: "tests/integration/api/a.test.ts", line: 1, assertion: "b" },
      { file: "tests/integration/api/a.test.ts", line: 2, assertion: "c" },
    ];

    const baseline = buildIntegrationStatusStrictnessBaseline(findings);

    expect(baseline).toMatchObject({ version: 1, total: 3 });
    expect(Object.keys(baseline.files)).toEqual([
      "tests/integration/api/a.test.ts",
      "tests/integration/api/z.test.ts",
    ]);
    expect(baseline.files["tests/integration/api/a.test.ts"]).toBe(2);
    expect(parseIntegrationStatusStrictnessBaseline(JSON.stringify(baseline))).toEqual(baseline);
  });

  it("fails when a file count increases and lists the file:line assertion", () => {
    const initial = findLooseStatusAssertions(
      "expect([401, 403]).toContain(res.status);",
      "tests/integration/api/a.test.ts",
    );
    const increased = findLooseStatusAssertions(
      "expect([401, 403]).toContain(res.status);\nexpect([401, 403]).toContain(res2.status);",
      "tests/integration/api/a.test.ts",
    );

    const result = compareIntegrationStatusStrictness(baselineFor(initial), increased);

    expect(result.ok).toBe(false);
    expect(result.offenses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          file: "tests/integration/api/a.test.ts",
          line: 2,
          message: expect.stringContaining("toContain(res2.status)"),
        }),
        expect.objectContaining({
          file: "tests/integration/api/a.test.ts",
          message: "loose status assertions increased from 1 to 2",
        }),
      ]),
    );
  });

  it("allows a decrease and reports the improvement", () => {
    const baseline = baselineFor([
      { file: "tests/integration/api/a.test.ts", line: 1, assertion: "a" },
      { file: "tests/integration/api/a.test.ts", line: 2, assertion: "b" },
    ]);
    const current = [{ file: "tests/integration/api/a.test.ts", line: 1, assertion: "a" }];

    const result = compareIntegrationStatusStrictness(baseline, current);

    expect(result.ok).toBe(true);
    expect(result.offenses).toEqual([]);
    expect(result.improved).toEqual([
      { file: "tests/integration/api/a.test.ts", baseline: 2, current: 1 },
    ]);
  });

  it("fails when a new file introduces loose assertions even if another file improved", () => {
    const baseline = baselineFor([
      { file: "tests/integration/api/a.test.ts", line: 1, assertion: "a" },
      { file: "tests/integration/api/a.test.ts", line: 2, assertion: "b" },
    ]);
    const current = [
      { file: "tests/integration/api/new.test.ts", line: 3, assertion: "expect([401, 403])..." },
    ];

    const result = compareIntegrationStatusStrictness(baseline, current);

    expect(result.ok).toBe(false);
    expect(result.offenses[0]).toMatchObject({
      file: "tests/integration/api/new.test.ts",
      message: expect.stringContaining("new file introduces 1 loose status assertion"),
    });
  });
});

describe("runIntegrationStatusStrictness", () => {
  it("--update writes the sorted baseline and the following check passes", () => {
    const root = makeTempRepo();
    writeApiTest(root, "b.test.ts", "expect([401, 403]).toContain(res.status);\n");
    writeApiTest(root, "a.test.ts", "expect(res.status).toBe(403);\n");

    const updated = runIntegrationStatusStrictness({ rootDir: root, update: true });

    expect(updated.exitCode).toBe(0);
    expect(updated.updated).toBe(true);
    const baselinePath = join(
      root,
      "scripts",
      "check",
      "baselines",
      "integration-status-strictness.json",
    );
    expect(existsSync(baselinePath)).toBe(true);
    const written = JSON.parse(
      readFileSync(baselinePath, "utf8"),
    ) as IntegrationStatusStrictnessBaseline;
    expect(written.total).toBe(1);
    expect(written.files).toEqual({ "tests/integration/api/b.test.ts": 1 });

    const checked = runIntegrationStatusStrictness({ rootDir: root });
    expect(checked.exitCode).toBe(0);
    expect(checked.baseline.total).toBe(1);
  });

  it("fails when a temp repo increases above its baseline and leaves the baseline intact", () => {
    const root = makeTempRepo();
    writeApiTest(root, "a.test.ts", "expect([401, 403]).toContain(res.status);\n");
    runIntegrationStatusStrictness({ rootDir: root, update: true });
    const baselinePath = join(
      root,
      "scripts",
      "check",
      "baselines",
      "integration-status-strictness.json",
    );
    const baselineBefore = readFileSync(baselinePath, "utf8");

    writeApiTest(
      root,
      "a.test.ts",
      "expect([401, 403]).toContain(res.status);\nexpect([200, 404]).toContain(res2.status);\n",
    );
    const checked = runIntegrationStatusStrictness({ rootDir: root });

    expect(checked.exitCode).toBe(1);
    expect(checked.offenses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ file: "tests/integration/api/a.test.ts", line: 2 }),
      ]),
    );
    expect(readFileSync(baselinePath, "utf8")).toBe(baselineBefore);
  });

  it("passes a decrease without rewriting the baseline", () => {
    const root = makeTempRepo();
    writeApiTest(
      root,
      "a.test.ts",
      "expect([401, 403]).toContain(res.status);\nexpect([200, 404]).toContain(res2.status);\n",
    );
    runIntegrationStatusStrictness({ rootDir: root, update: true });
    const baselinePath = join(
      root,
      "scripts",
      "check",
      "baselines",
      "integration-status-strictness.json",
    );
    const baselineBefore = readFileSync(baselinePath, "utf8");

    writeApiTest(root, "a.test.ts", "expect([401, 403]).toContain(res.status);\n");
    const checked = runIntegrationStatusStrictness({ rootDir: root });

    expect(checked.exitCode).toBe(0);
    expect(checked.improved).toEqual([
      { file: "tests/integration/api/a.test.ts", baseline: 2, current: 1 },
    ]);
    expect(readFileSync(baselinePath, "utf8")).toBe(baselineBefore);
  });

  it("fails closed when the baseline file is missing", () => {
    const root = makeTempRepo();
    writeApiTest(root, "a.test.ts", "expect(res.status).toBe(403);\n");

    const result = runIntegrationStatusStrictness({ rootDir: root });

    expect(result.exitCode).toBe(1);
    expect(result.missingBaseline).toBe(true);
  });

  it("fails closed when the baseline file is malformed", () => {
    const root = makeTempRepo();
    writeApiTest(root, "a.test.ts", "expect(res.status).toBe(403);\n");
    const baselinePath = join(root, "baseline.json");
    writeFileSync(baselinePath, JSON.stringify({ version: 1, files: { a: "many" } }), "utf8");

    const result = runIntegrationStatusStrictness({ rootDir: root, baselinePath: "baseline.json" });

    expect(result.exitCode).toBe(1);
    expect(result.offenses[0]).toMatchObject({ message: "baseline file is malformed" });
  });

  it("ignores files outside tests/integration/api", () => {
    const root = makeTempRepo();
    writeApiTest(root, "a.test.ts", "expect(res.status).toBe(403);\n");
    const otherDir = join(root, "tests", "unit", "api");
    mkdirSync(otherDir, { recursive: true });
    writeFileSync(join(otherDir, "loose.test.ts"), "expect([401, 403]).toContain(res.status);\n");

    const updated = runIntegrationStatusStrictness({ rootDir: root, update: true });

    expect(updated.findings).toEqual([]);
    expect(updated.current.total).toBe(0);
  });
});
