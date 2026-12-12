/**
 * @file tests/unit/plugins/plugin-contract.ts
 * @description Shared conformance assertions for first-party plugin smoke tests.
 *
 * Reads the package `plugin.json` as data and checks the exported `definePlugin`
 * metadata against it, so a plugin cannot drift from its portable manifest. The
 * route capability walk mirrors the runtime registry contract.
 *
 * Features:
 * - Folder/id and strict SemVer metadata checks
 * - `plugin.json` id/version parity with `metadata`
 * - Mandatory `requiredCapabilities` on every route part
 * - `any`-free: manifest data is narrowed from `unknown`
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";
import type { Plugin } from "@plugins/types";
import { isStrictSemver } from "../../../scripts/marketplace/conformance";

/** Reads `src/plugins/<id>/plugin.json` as an untyped record. */
function readManifest(id: string): Record<string, unknown> {
  const path = join(process.cwd(), "src", "plugins", id, "plugin.json");
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`src/plugins/${id}/plugin.json must contain a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

/**
 * Asserts the plugin package contract:
 * 1. `metadata.id` matches the folder and `metadata.version` is strict SemVer.
 * 2. `plugin.json` declares the same id and version.
 * 3. Every `parts` route declares `requiredCapabilities` (`string[]` or `"public"`).
 */
export function assertPluginContract(plugin: Plugin, expectedId: string): void {
  expect(plugin.metadata.id).toBe(expectedId);
  expect(isStrictSemver(plugin.metadata.version)).toBe(true);

  const manifest = readManifest(expectedId);
  expect(manifest.id).toBe(plugin.metadata.id);
  expect(manifest.version).toBe(plugin.metadata.version);

  for (const part of plugin.parts ?? []) {
    if (part.type !== "route") continue;
    for (const route of part.routes) {
      const capabilities: unknown = route.requiredCapabilities;
      const valid =
        capabilities === "public" ||
        (Array.isArray(capabilities) &&
          capabilities.every((capability) => typeof capability === "string"));
      expect(valid, `route "${route.path}" must declare requiredCapabilities`).toBe(true);
    }
  }
}
