/**
 * @file tests/unit/scripts/bun-version-pins.test.ts
 * @description Pins the CI Bun toolchain to one source: `package.json#packageManager`.
 *
 * Features:
 * - `package.json#packageManager` is the only declared Bun version.
 * - The composite setup action and direct `oven-sh/setup-bun` steps read it.
 * - No workflow hardcodes a numeric `bun-version`.
 * - `bun.lock` uses the lockfile format the declared Bun writes.
 *
 * Why: the audit wave regenerated `bun.lock` with Bun 1.4 (`lockfileVersion: 3`)
 * while CI still installed Bun 1.3.14. The Bootstrap job failed with
 * `Unknown lockfile version` and every matrix job was skipped. A local hook
 * cannot catch this because it runs the developer's own Bun.
 */

import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.cwd();
const WORKFLOW_DIR = join(ROOT, ".github", "workflows");
const SEMVER = /^\d+\.\d+\.\d+$/;
const NUMERIC_BUN_PIN = /bun-version:\s*"?\d/;

function read(relativePath: string): string {
  return readFileSync(join(ROOT, relativePath), "utf8");
}

const packageJson = JSON.parse(read("package.json")) as { packageManager?: string };
const pinnedBun = /^bun@(.+)$/.exec(packageJson.packageManager ?? "")?.[1] ?? "";

/** Bun 1.4 introduced `bun.lock` version 3; 1.3 wrote version 1. */
function expectedLockfileVersion(version: string): number {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  return major > 1 || (major === 1 && minor >= 4) ? 3 : 1;
}

const workflows = readdirSync(WORKFLOW_DIR)
  .filter((file) => file.endsWith(".yml") || file.endsWith(".yaml"))
  .map((file) => ({ file, content: readFileSync(join(WORKFLOW_DIR, file), "utf8") }));

describe("Bun toolchain pins", () => {
  it("declares the Bun version in package.json#packageManager", () => {
    expect(pinnedBun, "package.json#packageManager must be `bun@x.y.z`").toMatch(SEMVER);
  });

  it("makes the setup action read package.json instead of an input", () => {
    const action = read(join(".github", "actions", "setup-sveltycms", "action.yml"));

    expect(action).toContain("bun-version-file: package.json");
    expect(action).not.toContain("inputs.bun-version");
    expect(action).not.toMatch(NUMERIC_BUN_PIN);
  });

  it("never hardcodes a numeric Bun version in a workflow", () => {
    for (const { file, content } of workflows) {
      expect(content, `${file} hardcodes a Bun version`).not.toMatch(NUMERIC_BUN_PIN);
    }
  });

  it("uses package.json as the version file for every direct setup-bun step", () => {
    const direct = workflows.filter(({ content }) => content.includes("oven-sh/setup-bun"));
    expect(direct.length, "expected at least one direct setup-bun step").toBeGreaterThan(0);

    for (const { file, content } of direct) {
      expect(content, `${file} must read package.json for its Bun version`).toContain(
        "bun-version-file: package.json",
      );
    }
  });

  it("keeps bun.lock in the format the declared Bun understands", () => {
    const lockfileVersion = Number(/"lockfileVersion":\s*(\d+)/.exec(read("bun.lock"))?.[1]);
    expect(lockfileVersion).toBe(expectedLockfileVersion(pinnedBun));
  });
});
