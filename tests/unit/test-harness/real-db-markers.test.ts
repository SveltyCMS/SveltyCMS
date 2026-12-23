/**
 * @file tests/unit/test-harness/real-db-markers.test.ts
 * @description Prevents drift between real-DB integration tests and setup.ts mock bypass.
 *
 * Features:
 * - Asserts every required real-DB integration file exists on disk
 * - Detects stale REAL_DB_TEST_MARKERS entries that no longer match any file
 * - Keeps the argv-based mock-bypass detection contract tests
 */

import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { REAL_DB_TEST_MARKERS, argvIncludesRealDbTest } from "@tests/helpers/real-db-test-markers";

/** Integration files that must never run against mockDbAdapter. */
const REQUIRED_REAL_DB_FILES = [
  "tests/integration/databases/structure-persistence-db.test.ts",
  "tests/integration/collectionbuilder/structure-persistence.test.ts",
  "tests/integration/collectionbuilder/structure-persistence-matrix.test.ts",
  "tests/integration/databases/content-nodes-contract.test.ts",
];

/** Recursively collects `.test.ts` file paths (forward-slash normalized) under `dir`. */
function collectTestFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      out.push(...collectTestFiles(full));
    } else if (entry.endsWith(".test.ts")) {
      out.push(full.replace(/\\/g, "/"));
    }
  }
  return out;
}

describe("real DB test harness markers", () => {
  it("lists every DB roundtrip test file in REAL_DB_TEST_MARKERS", () => {
    for (const file of REQUIRED_REAL_DB_FILES) {
      const stem = file.split("/").pop()!.replace(".test.ts", "");
      const covered = REAL_DB_TEST_MARKERS.some(
        (marker) => file.includes(marker) || stem.includes(marker),
      );
      expect(covered, `${file} must match a REAL_DB_TEST_MARKERS entry`).toBe(true);
    }
  });

  it("every required real-DB file exists on disk", () => {
    for (const file of REQUIRED_REAL_DB_FILES) {
      const absolute = path.resolve(process.cwd(), file);
      expect(existsSync(absolute), `${file} must exist on disk`).toBe(true);
    }
  });

  it("every REAL_DB_TEST_MARKERS entry matches at least one existing file", () => {
    const integrationDir = path.resolve(process.cwd(), "tests/integration");
    const testFiles = collectTestFiles(integrationDir);

    for (const marker of REAL_DB_TEST_MARKERS) {
      const markerPath = path.resolve(process.cwd(), marker);
      if (existsSync(markerPath) && statSync(markerPath).isDirectory()) {
        // Directory marker (e.g. "tests/integration"): must still cover test files.
        const matches = collectTestFiles(markerPath);
        expect(
          matches.length,
          `directory marker "${marker}" must match at least one test file`,
        ).toBeGreaterThan(0);
      } else {
        const matches = testFiles.filter((file) => file.includes(marker));
        expect(
          matches.length,
          `stale REAL_DB_TEST_MARKERS entry "${marker}" matches no file under tests/integration`,
        ).toBeGreaterThan(0);
      }
    }
  });

  it("argvIncludesRealDbTest detects contract test paths", () => {
    const prev = process.env.BUN_TEST_MOCKS;
    delete process.env.BUN_TEST_MOCKS;
    try {
      expect(
        argvIncludesRealDbTest([
          "bun",
          "test",
          "tests/integration/databases/content-nodes-contract.test.ts",
        ]),
      ).toBe(true);
      expect(argvIncludesRealDbTest(["bun", "test", "tests/integration/"])).toBe(true);
      expect(
        argvIncludesRealDbTest(["bun", "test", "tests/unit/content/sync-content-state.test.ts"]),
      ).toBe(false);
    } finally {
      if (prev !== undefined) process.env.BUN_TEST_MOCKS = prev;
    }
  });
});
