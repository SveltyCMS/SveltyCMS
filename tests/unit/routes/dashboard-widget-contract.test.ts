/**
 * @file tests/unit/routes/dashboard-widget-contract.test.ts
 * @description Generic contract test for every built-in dashboard widget package.
 *
 * Enumerates every package under `src/routes/(app)/dashboard/widgets` so a new
 * without a parseable manifest and an `index.svelte` entry component.
 *
 * Features:
 * - `widget.json` parses and declares id/name/version
 * - Manifest id matches the package folder
 * - `index.svelte` exists in every widget package
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const WIDGETS_ROOT = fileURLToPath(
  new URL("../../../src/routes/(app)/dashboard/widgets", import.meta.url),
);

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readManifest(directory: string): Record<string, unknown> {
  const path = join(WIDGETS_ROOT, directory, "widget.json");
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  const record = asRecord(parsed);
  if (!record) throw new Error(`${path} must contain a JSON object`);
  return record;
}

const widgetDirectories = readdirSync(WIDGETS_ROOT, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();

describe("dashboard widget package contract", () => {
  it("discovers at least one dashboard widget", () => {
    expect(widgetDirectories.length).toBeGreaterThan(0);
  });

  it.each(widgetDirectories)("%s has a valid manifest and entry component", (directory) => {
    const manifest = readManifest(directory);

    expect(manifest.id).toBe(directory);
    expect(typeof manifest.name).toBe("string");
    expect((manifest.name as string).length).toBeGreaterThan(0);
    expect(typeof manifest.version).toBe("string");
    expect(manifest.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(existsSync(join(WIDGETS_ROOT, directory, "index.svelte"))).toBe(true);
  });
});
