/**
 * @file tests/unit/setup/paraglide-output-structure.test.ts
 * @description Dev, prod build and the CLI must emit the same paraglide structure
 * and shard size.
 *
 * The Vite plugin defaults to `virtual-modules` (or `locale-modules` in dev and
 * `message-modules` in production), while the CLI defaults to `message-modules`
 * with `messageModuleSize: 1` (7,600+ files). Running `bun run paraglide` (or a
 * build) against a live dev server then deleted module files that the dev module
 * graph still imported — `Failed to load url` and a 500 for every admin page
 * (logged 2026-10-25). Both writers are pinned to sharded `message-modules`
 * (`messageModuleSize: 200`, ~56 files) for fast first-install + full per-message
 * tree-shaking.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();

describe("paraglide output structure", () => {
  it("pins the CLI script to sharded message-modules (size 200)", () => {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts.paraglide).toContain("--output-structure message-modules");
    expect(pkg.scripts.paraglide).toContain("--message-module-size 200");
  });

  it("pins the Vite plugin to the same structure and shard size", () => {
    const vite = readFileSync(join(root, "vite.config.ts"), "utf8");
    const call = /paraglideVitePlugin\(\{[\s\S]*?\}\)/.exec(vite)?.[0] ?? "";
    expect(call, "paraglideVitePlugin call not found").not.toBe("");
    expect(call).toMatch(/outputStructure:\s*["']message-modules["']/);
    expect(call).toMatch(/messageModuleSize:\s*200\b/);
  });
});
