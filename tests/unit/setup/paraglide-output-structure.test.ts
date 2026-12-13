/**
 * @file tests/unit/setup/paraglide-output-structure.test.ts
 * @description Dev, prod build and the CLI must emit the same paraglide structure
 * and shard size.
 *
 * The Vite plugin defaults to `virtual-modules` (or `locale-modules` in dev and
 * `message-modules` in production), while the CLI defaults to `message-modules`.
 * Running `bun run paraglide` (or a build) against a live dev server once deleted
 * module files that the dev module graph still imported — `Failed to load url`
 * and a 500 for every admin page (logged 2026-10-25). Parity between the two
 * writers is what prevents that, so both stay pinned to `message-modules`.
 *
 * Granularity is one module per message: shards of 200 messages each carried all
 * eight locales, so importing a single string pulled ~80 KB of translations into
 * every chunk that touched i18n.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();

describe("paraglide output structure", () => {
  it("pins the CLI script to message-modules, one module per message", () => {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts.paraglide).toContain("--output-structure message-modules");
    expect(pkg.scripts.paraglide).toContain("--message-module-size 1");
  });

  it("pins the Vite plugin to the same structure and granularity", () => {
    const vite = readFileSync(join(root, "vite.config.ts"), "utf8");
    const call = /paraglideVitePlugin\(\{[\s\S]*?\}\)/.exec(vite)?.[0] ?? "";
    expect(call, "paraglideVitePlugin call not found").not.toBe("");
    expect(call).toMatch(/outputStructure:\s*["']message-modules["']/);
    expect(call).toMatch(/messageModuleSize:\s*1\b/);
  });
});
