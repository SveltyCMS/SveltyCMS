/**
 * @file tests/unit/test-harness/negative-mock-guard.test.ts
 * @description Spawns an isolated subprocess so REAL_DB markers in the same CLI cannot disable mocks.
 *
 * Features:
 * - Runs the isolated target via `bun test` with `BUN_TEST_MOCKS=true`
 * - Asserts the subprocess exits cleanly AND actually ran the mock-detection test
 *   (so an unexpected skip or silent exit cannot masquerade as a pass)
 */
import { fileURLToPath } from "node:url";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ISOLATED_TARGET = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "negative-mock-guard-isolated.test.ts",
);

describe("Negative mock guard", () => {
  it("assertRealAdapter throws when mockDbAdapter is active", () => {
    // Skip under Vitest (Bun.spawnSync requires Bun runtime)
    if (typeof Bun === "undefined") {
      return;
    }

    const result = Bun.spawnSync({
      cmd: [process.execPath, "test", ISOLATED_TARGET],
      cwd: process.cwd(),
      env: {
        ...process.env,
        BUN_TEST_MOCKS: "true",
      },
      stdout: "pipe",
      stderr: "pipe",
    });

    const stdout = result.stdout.toString();
    const stderr = result.stderr.toString();

    expect(
      result.exitCode,
      `Isolated mock guard subprocess failed.\nstdout: ${stdout}\nstderr: ${stderr}`,
    ).toBe(0);

    // Prove the isolated test actually ran and passed: the reporter must name the
    // mock-detection test and report a passing result. An unexpected skip or a
    // silent zero-test exit must not satisfy this guard.
    const output = `${stdout}\n${stderr}`;
    expect(output, "isolated subprocess must report the mock-detection test name").toContain(
      "rejects mockDbAdapter",
    );
    expect(output, "isolated subprocess must report a passing test").toMatch(/pass/i);
  });
});
