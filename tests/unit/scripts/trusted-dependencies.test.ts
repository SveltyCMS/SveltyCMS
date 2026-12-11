/**
 * @file tests/unit/scripts/trusted-dependencies.test.ts
 * @description A clean Bun install must run the native install scripts for
 * argon2 (prebuilt binary/rebuild) and esbuild (platform binary). Bun only runs
 * lifecycle scripts for packages listed in `trustedDependencies`.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const packageJson = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")) as {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  trustedDependencies?: string[];
};

describe("trustedDependencies", () => {
  it("lists the packages whose install scripts a clean install needs", () => {
    expect(packageJson.trustedDependencies).toEqual(expect.arrayContaining(["argon2", "esbuild"]));
  });

  it("only trusts installed packages", () => {
    const installed = new Set([
      ...Object.keys(packageJson.dependencies ?? {}),
      ...Object.keys(packageJson.devDependencies ?? {}),
    ]);
    for (const name of packageJson.trustedDependencies ?? []) {
      expect(installed.has(name), `${name} is not a dependency`).toBe(true);
    }
  });
});
