/**
 * @file tests/unit/scripts/generate-extension.test.ts
 * @description Unit tests for the extension scaffolder and extractor: widget,
 * plugin and dashboard scaffolds are generated from the canonical templates and
 * round-trip through `extractExtension`, while invalid names, unknown types and
 * existing directories are rejected.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { extractExtension } from "../../../scripts/extract-extension";
import { extensionSourceDir, generateExtension } from "../../../scripts/generate-extension";
import {
  cleanupPolicyTempWorkspaces,
  createPolicyTempWorkspace,
} from "./scripts-policy-test-fixtures";

function makeRoot(): string {
  return createPolicyTempWorkspace("sveltycms-ext-gen-");
}

afterEach(() => {
  cleanupPolicyTempWorkspaces();
});

describe("extension generate", () => {
  it("scaffolds a widget that extracts without hand edits", () => {
    const root = makeRoot();
    const result = generateExtension("widget", "phone-number", root);

    expect(result.dir).toBe(join(root, "src/widgets/custom/phone-number"));
    for (const file of ["index.ts", "widget.json", "README.md", "tests/phone-number.test.ts"]) {
      expect(existsSync(join(result.dir, file))).toBe(true);
    }
    expect(readFileSync(join(result.dir, "index.ts"), "utf-8")).toContain("createWidget({");

    const out = join(root, "dist");
    const extracted = extractExtension("widget", "phone-number", out, root);
    expect(extracted.generatedManifest).toBe(false);
    expect(extracted.targetDir).toBe(join(out, "widget-phone-number"));
    expect(JSON.parse(readFileSync(extracted.manifestPath, "utf-8")).id).toBe("phone-number");
  });

  it("scaffolds a plugin whose manifest and definition agree", () => {
    const root = makeRoot();
    const result = generateExtension("plugin", "my-plugin", root);
    const manifest = JSON.parse(readFileSync(join(result.dir, "plugin.json"), "utf-8"));
    expect(manifest.type).toBe("plugin");
    expect(manifest.id).toBe("my-plugin");
    expect(readFileSync(join(result.dir, "index.ts"), "utf-8")).toContain("definePlugin({");

    const extracted = extractExtension("plugin", "my-plugin", join(root, "dist"), root);
    expect(existsSync(join(extracted.targetDir, "plugin.json"))).toBe(true);
  });

  it("scaffolds a dashboard widget in the dashboard routes tree", () => {
    const root = makeRoot();
    const result = generateExtension("dashboard", "request-rate", root);
    expect(result.dir).toBe(join(root, "src/routes/(app)/dashboard/widgets/request-rate"));
    for (const file of ["index.svelte", "widget.json", "readme.mdx"]) {
      expect(existsSync(join(result.dir, file))).toBe(true);
    }
    expect(JSON.parse(readFileSync(join(result.dir, "widget.json"), "utf-8")).type).toBe(
      "dashboard-widget",
    );

    const extracted = extractExtension("dashboard", "request-rate", join(root, "dist"), root);
    expect(extracted.targetDir).toBe(join(root, "dist", "dashboard-widget-request-rate"));
  });

  it("rejects invalid names, unknown types and existing directories", () => {
    const root = makeRoot();
    expect(() => generateExtension("widget", "Bad Name", root)).toThrow(/kebab-case/);
    expect(() => generateExtension("module", "ok-name", root)).toThrow(/Unknown extension type/);

    generateExtension("widget", "taken", root);
    expect(() => generateExtension("widget", "taken", root)).toThrow(/already exists/);
    expect(extensionSourceDir("widget", "taken", root)).toBe(
      join(root, "src/widgets/custom/taken"),
    );
  });
});
