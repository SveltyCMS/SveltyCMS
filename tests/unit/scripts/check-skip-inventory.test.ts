/**
 * @file tests/unit/scripts/check-skip-inventory.test.ts
 * @description Unit coverage for the skipped/focused test ledger.
 *
 * Features:
 * - Scanner counts skip declarations and ignores comments
 * - Focused `.only` declarations are detected separately and always fail
 * - Missing baseline fails closed; matching baseline passes; removed skips pass
 * - A new or increased skip count fails with the file-level findings
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  auditTestSkips,
  buildSkipBaseline,
  evaluateSkipAudit,
  parseSkipBaseline,
  scanTestSkips,
  type SkipBaseline,
} from "../../../scripts/check/check-skip-inventory";

const tempDirs: string[] = [];

// Fixture snippets are assembled at runtime so this test file itself never
// contains a literal skip/focused declaration (the ledger scans the whole repo).
const IT_SKIP = ["it", "skip"].join(".");
const DESCRIBE_SKIP = ["describe", "skip"].join(".");
const CTX_SKIP = ["ctx", "skip"].join(".");
const TEST_TODO = ["test", "todo"].join(".");
const IT_ONLY = ["it", "only"].join(".");
const TEST_SKIP = ["test", "skip"].join(".");

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "skip-inventory-"));
  tempDirs.push(root);
  return root;
}

function writeFile(root: string, relativePath: string, content: string): void {
  const absolutePath = join(root, relativePath);
  mkdirSync(dirname(absolutePath), { recursive: true });
  writeFileSync(absolutePath, content, "utf8");
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("scanTestSkips", () => {
  it("counts skip declarations across tests and co-located src tests, ignoring comments", () => {
    const root = makeRoot();
    writeFile(
      root,
      "tests/unit/a.test.ts",
      [
        `// ${IT_SKIP}("commented out") must not count`,
        `/* ${TEST_TODO}("also a comment") */`,
        `${IT_SKIP}("one", () => {});`,
        `${DESCRIBE_SKIP}("two", () => {});`,
        `${CTX_SKIP}("three");`,
      ].join("\n"),
    );
    writeFile(root, "tests/e2e/b.spec.ts", `${TEST_SKIP}(true, "multi-tenant off");\n`);
    writeFile(root, "src/widgets/w.test.ts", `${IT_ONLY}("focused", () => {});\n`);
    writeFile(root, "src/widgets/plain.ts", `${IT_SKIP}("not a test file", () => {});\n`);

    const scan = scanTestSkips(root);
    expect(scan.files).toEqual({
      "tests/e2e/b.spec.ts": 1,
      "tests/unit/a.test.ts": 3,
    });
    expect(scan.focused).toEqual([{ file: "src/widgets/w.test.ts", count: 1 }]);
  });
});

describe("evaluateSkipAudit", () => {
  const scan = {
    files: { "tests/a.test.ts": 2, "tests/b.test.ts": 1 },
    focused: [] as Array<{ file: string; count: number }>,
  };
  const baseline: SkipBaseline = {
    generatedAt: "2026-12-24",
    note: "test",
    files: { "tests/a.test.ts": 2, "tests/b.test.ts": 1 },
  };

  it("fails closed when the baseline is missing", () => {
    const audit = evaluateSkipAudit(null, scan);
    expect(audit.ok).toBe(false);
    expect(audit.baselineFound).toBe(false);
    expect(audit.increased).toHaveLength(2);
  });

  it("passes when every file matches the baseline", () => {
    const audit = evaluateSkipAudit(baseline, scan);
    expect(audit.ok).toBe(true);
    expect(audit.total).toBe(3);
    expect(audit.increased).toEqual([]);
  });

  it("fails when a file adds a new skip or grows past its baseline", () => {
    const grown = evaluateSkipAudit(baseline, {
      files: { "tests/a.test.ts": 3, "tests/new.test.ts": 1 },
      focused: [],
    });
    expect(grown.ok).toBe(false);
    expect(grown.increased).toEqual([
      { file: "tests/a.test.ts", baseline: 2, current: 3 },
      { file: "tests/new.test.ts", baseline: 0, current: 1 },
    ]);
  });

  it("passes when skips are removed and counts them as ratchet-down", () => {
    const reduced = evaluateSkipAudit(baseline, {
      files: { "tests/a.test.ts": 1 },
      focused: [],
    });
    expect(reduced.ok).toBe(true);
    expect(reduced.decreased).toEqual([
      { file: "tests/a.test.ts", baseline: 2, current: 1 },
      { file: "tests/b.test.ts", baseline: 1, current: 0 },
    ]);
  });

  it("fails on focused .only declarations even when the baseline matches", () => {
    const focused = evaluateSkipAudit(baseline, {
      files: { "tests/a.test.ts": 2, "tests/b.test.ts": 1 },
      focused: [{ file: "tests/c.test.ts", count: 1 }],
    });
    expect(focused.ok).toBe(false);
    expect(focused.focused).toEqual([{ file: "tests/c.test.ts", count: 1 }]);
  });
});

describe("auditTestSkips", () => {
  it("reads a committed baseline from the repo-relative default path", () => {
    const root = makeRoot();
    writeFile(root, "tests/unit/a.test.ts", `${IT_SKIP}("one", () => {});\n`);
    // No baseline yet -> fail closed.
    expect(auditTestSkips(root).ok).toBe(false);

    const baselinePath = join(root, "scripts/check/baselines/test-skip-baseline.json");
    mkdirSync(dirname(baselinePath), { recursive: true });
    writeFileSync(
      baselinePath,
      `${JSON.stringify(buildSkipBaseline(scanTestSkips(root)), null, 2)}\n`,
      "utf8",
    );
    expect(auditTestSkips(root).ok).toBe(true);

    // Adding a skip after the baseline was recorded fails.
    writeFile(root, "tests/unit/a.test.ts", `${IT_SKIP}("one", () => {});\n${TEST_TODO}("two");\n`);
    const audit = auditTestSkips(root);
    expect(audit.ok).toBe(false);
    expect(audit.increased).toEqual([{ file: "tests/unit/a.test.ts", baseline: 1, current: 2 }]);
  });

  it("reports a malformed baseline as a failing audit instead of throwing", () => {
    const root = makeRoot();
    writeFile(root, "tests/unit/a.test.ts", `${IT_SKIP}("one", () => {});\n`);
    const baselinePath = join(root, "scripts/check/baselines/test-skip-baseline.json");
    mkdirSync(dirname(baselinePath), { recursive: true });
    writeFileSync(baselinePath, "{ not json", "utf8");
    const audit = auditTestSkips(root);
    expect(audit.ok).toBe(false);
    expect(audit.error).toBeTruthy();
  });
});

describe("parseSkipBaseline", () => {
  it("rejects a baseline without a files map or with invalid counts", () => {
    expect(() => parseSkipBaseline("{}")).toThrow(/missing files map/);
    expect(() => parseSkipBaseline(JSON.stringify({ files: { "a.test.ts": -1 } }))).toThrow(
      /non-negative integer/,
    );
    const parsed = parseSkipBaseline(JSON.stringify({ files: { "a.test.ts": 2, "b.test.ts": 0 } }));
    expect(parsed.files).toEqual({ "a.test.ts": 2 });
  });
});
