/**
 * @file tests/unit/scripts/marketplace-safety.test.ts
 * @description Unit tests for the marketplace extension safety pre-flight rules.
 *
 * The suites exercise the pure detection functions and the fixture-driven
 * analyzers only; no extension module is imported and no live config, database,
 * or media path is read.
 *
 * Features:
 * - Server-only static import detection (and SSG/type-only exclusions)
 * - `eval`/`new Function`/`process.exit`/`child_process` detection
 * - Dynamic `require(` detection
 * - Disabled-by-default detection
 * - Kebab-case folder naming
 * - Error-vs-warn classification per rule
 * - Widget and dashboard-widget packaging warnings
 */

import { describe, expect, it } from "vitest";
import {
  RULE_SEVERITY,
  analyzeDashboardWidget,
  analyzePlugin,
  analyzeWidget,
  detectDangerousPatterns,
  detectDynamicRequire,
  detectEnabledFlag,
  detectModuleScopeTimers,
  detectServerOnlyImports,
  isKebabCase,
  isServerOnlySpecifier,
} from "../../../scripts/marketplace/safety.ts";

function pluginEntry(body: string): string {
  return [
    "/** @file fixture plugin */",
    'import { definePlugin } from "../define-plugin";',
    "",
    "export const demoPlugin = definePlugin({",
    "  metadata: {",
    '    id: "demo",',
    '    name: "Demo",',
    '    version: "1.0.0",',
    body,
    "  },",
    "});",
    "",
  ].join("\n");
}

describe("server-only import detection", () => {
  it("flags static node: and alias imports", () => {
    const source = [
      'import { readFileSync } from "node:fs";',
      'import path from "node:path";',
      'import { randomUUID } from "node:crypto";',
      'import { spawn } from "node:child_process";',
      'import { db } from "@src/databases/db";',
      'import { settings } from "@src/plugins/settings";',
      'import "./danger.server";',
    ].join("\n");

    const specifiers = detectServerOnlyImports(source).map((finding) => finding.specifier);

    expect(specifiers).toEqual([
      "node:fs",
      "node:path",
      "node:crypto",
      "node:child_process",
      "@src/databases/db",
      "@src/plugins/settings",
      "./danger.server",
    ]);
  });

  it("allows client-safe aliases and bare relative modules", () => {
    const source = [
      'import { createWidget } from "@src/widgets/widget-factory";',
      'import { schema } from "./schema";',
      'import type { Stats } from "node:fs";',
    ].join("\n");

    expect(detectServerOnlyImports(source)).toEqual([]);
  });

  it("ignores SSR-guarded dynamic imports", () => {
    const source = [
      'const server = import.meta.env.SSR ? () => import("./migration-page.server") : undefined;',
      'const lazy = () => import("./search.server");',
    ].join("\n");

    expect(detectServerOnlyImports(source)).toEqual([]);
  });

  it("ignores commented-out imports", () => {
    const source = ['// import { readFileSync } from "node:fs";', "export const x = 1;"].join("\n");

    expect(detectServerOnlyImports(source)).toEqual([]);
  });

  it("resolves specifier shapes", () => {
    expect(isServerOnlySpecifier("node:fs")).toBe(true);
    expect(isServerOnlySpecifier("node:fs/promises")).toBe(true);
    expect(isServerOnlySpecifier("fs")).toBe(true);
    expect(isServerOnlySpecifier("@src/databases/db")).toBe(true);
    expect(isServerOnlySpecifier("@src/plugins/settings/crypto")).toBe(true);
    expect(isServerOnlySpecifier("./x.server")).toBe(true);
    expect(isServerOnlySpecifier("./x.server.ts")).toBe(true);
    expect(isServerOnlySpecifier("@src/widgets/widget-factory")).toBe(false);
    expect(isServerOnlySpecifier("./blueprints")).toBe(false);
  });
});

describe("dangerous pattern detection", () => {
  it("flags eval, new Function, process.exit and child_process", () => {
    const source = [
      "const value = eval('1 + 1');",
      "const fn = new Function('return 1');",
      "process.exit(1);",
      'import { spawn } from "node:child_process";',
    ].join("\n");

    const patterns = detectDangerousPatterns(source).map((finding) => finding.pattern);

    expect(patterns).toContain("eval(");
    expect(patterns).toContain("new Function(");
    expect(patterns).toContain("process.exit(");
    expect(patterns).toContain("child_process");
  });

  it("ignores patterns inside string literals and comments", () => {
    const source = [
      'const message = "eval( and process.exit( are words";',
      "// eval( in a comment",
      "const ok = 1;",
    ].join("\n");

    expect(detectDangerousPatterns(source)).toEqual([]);
  });
});

describe("dynamic require detection", () => {
  it("flags require() in ESM entries", () => {
    const source = 'const fs = require("node:fs");';

    expect(detectDynamicRequire(source)).toEqual([1]);
  });

  it("does not flag createRequire()", () => {
    const source = "const req = createRequire(import.meta.url);";

    expect(detectDynamicRequire(source)).toEqual([]);
  });
});

describe("enabled-by-default detection", () => {
  it("reads metadata.enabled true/false", () => {
    expect(detectEnabledFlag(pluginEntry("    enabled: false,"))).toBe(false);
    expect(detectEnabledFlag(pluginEntry("    enabled: true,"))).toBe(true);
  });

  it("returns null when metadata.enabled is absent", () => {
    expect(detectEnabledFlag(pluginEntry(""))).toBeNull();
  });
});

describe("kebab-case naming", () => {
  it("accepts lowercase kebab-case folders", () => {
    expect(isKebabCase("block-builder")).toBe(true);
    expect(isKebabCase("price")).toBe(true);
    expect(isKebabCase("collection-figure")).toBe(true);
  });

  it("rejects PascalCase, snake_case and leading digits", () => {
    expect(isKebabCase("BlockBuilder")).toBe(false);
    expect(isKebabCase("block_builder")).toBe(false);
    expect(isKebabCase("2fa")).toBe(false);
  });
});

describe("module-scope timer detection", () => {
  it("warns on a raw top-level timer", () => {
    const source = "const timer = setInterval(() => {}, 1000);";

    expect(detectModuleScopeTimers(source)).toEqual([{ call: "setInterval", line: 1 }]);
  });

  it("accepts a timer followed by .unref()", () => {
    const source = "const timer = setTimeout(() => {}, 1000);\ntimer.unref();";

    expect(detectModuleScopeTimers(source)).toEqual([]);
  });

  it("ignores timers inside a function body", () => {
    const source = "function start() {\n  setInterval(() => {}, 1000);\n}";

    expect(detectModuleScopeTimers(source)).toEqual([]);
  });
});

describe("severity classification", () => {
  it("keeps crash/safety classes as errors", () => {
    expect(RULE_SEVERITY["server-only-import"]).toBe("error");
    expect(RULE_SEVERITY["dynamic-require"]).toBe("error");
    expect(RULE_SEVERITY["dangerous-pattern"]).toBe("error");
    expect(RULE_SEVERITY["runtime-probe"]).toBe("error");
  });

  it("treats packaging gaps as warnings", () => {
    expect(RULE_SEVERITY["missing-entry"]).toBe("warn");
    expect(RULE_SEVERITY["missing-manifest"]).toBe("warn");
    expect(RULE_SEVERITY["enabled-by-default"]).toBe("warn");
    expect(RULE_SEVERITY["module-scope-timer"]).toBe("warn");
    expect(RULE_SEVERITY["widget-tests"]).toBe("warn");
  });

  it("produces an error finding for a server-only import", () => {
    const entry = [
      'import { readFileSync } from "node:fs";',
      'import { definePlugin } from "../define-plugin";',
      "export const demoPlugin = definePlugin({",
      "  metadata: { enabled: false },",
      "});",
    ].join("\n");
    const findings = analyzePlugin({
      name: "demo",
      dir: "src/plugins/demo",
      entrySource: entry,
      manifestSource: '{"id":"demo"}',
    });

    const serverFinding = findings.find((finding) => finding.rule === "server-only-import");
    expect(serverFinding?.severity).toBe("error");
  });
});

describe("plugin analyzer", () => {
  const manifest = '{"id":"demo"}';

  it("passes a disabled plugin with a clean entry", () => {
    const findings = analyzePlugin({
      name: "demo",
      dir: "src/plugins/demo",
      entrySource: pluginEntry("    enabled: false,"),
      manifestSource: manifest,
    });

    expect(findings).toEqual([]);
  });

  it("warns when a plugin ships enabled by default", () => {
    const findings = analyzePlugin({
      name: "demo",
      dir: "src/plugins/demo",
      entrySource: pluginEntry("    enabled: true,"),
      manifestSource: manifest,
    });

    expect(findings.map((finding) => finding.rule)).toEqual(["enabled-by-default"]);
    expect(findings[0].severity).toBe("warn");
  });

  it("warns on missing packaging without producing errors", () => {
    const findings = analyzePlugin({
      name: "broken",
      dir: "src/plugins/broken",
      entrySource: null,
      manifestSource: null,
    });

    const rules = findings.map((finding) => finding.rule);
    expect(rules).toContain("missing-entry");
    expect(rules).toContain("missing-manifest");
    expect(findings.every((finding) => finding.severity === "warn")).toBe(true);
  });

  it("warns on invalid plugin.json", () => {
    const findings = analyzePlugin({
      name: "demo",
      dir: "src/plugins/demo",
      entrySource: pluginEntry("    enabled: false,"),
      manifestSource: "{ not json",
    });

    expect(findings.map((finding) => finding.rule)).toContain("manifest-json");
  });
});

describe("widget analyzer", () => {
  const widgetEntry = [
    'import { createWidget } from "@src/widgets/widget-factory";',
    "const DemoWidget = createWidget({",
    '  Name: "Demo",',
    '  version: "1.0.0",',
    "});",
    "export default DemoWidget;",
  ].join("\n");

  it("reports only the missing author when everything else is present", () => {
    const findings = analyzeWidget({
      name: "demo-widget",
      dir: "src/widgets/custom/demo-widget",
      entrySource: widgetEntry,
      hasInput: true,
      hasDisplay: true,
      hasTests: true,
    });

    expect(findings.map((finding) => finding.rule)).toEqual(["widget-author"]);
    expect(findings[0].severity).toBe("warn");
  });

  it("warns on a missing tests/ folder", () => {
    const findings = analyzeWidget({
      name: "block-builder",
      dir: "src/widgets/custom/block-builder",
      entrySource: widgetEntry,
      hasInput: true,
      hasDisplay: true,
      hasTests: false,
    });

    expect(findings.map((finding) => finding.rule)).toContain("widget-tests");
  });

  it("warns on a non-kebab folder and a missing factory", () => {
    const findings = analyzeWidget({
      name: "DemoWidget",
      dir: "src/widgets/custom/DemoWidget",
      entrySource: "export default 1;",
      hasInput: true,
      hasDisplay: true,
      hasTests: true,
    });

    const rules = findings.map((finding) => finding.rule);
    expect(rules).toContain("kebab-case");
    expect(rules).toContain("widget-factory");
    expect(rules).toContain("widget-version");
    expect(rules).toContain("widget-author");
  });
});

describe("dashboard widget analyzer", () => {
  it("warns on missing widget.json and index.svelte", () => {
    const findings = analyzeDashboardWidget({
      name: "demo-widget",
      dir: "src/routes/(app)/dashboard/widgets/demo-widget",
      widgetJsonSource: null,
      hasIndex: false,
    });

    expect(findings.map((finding) => finding.rule)).toEqual([
      "dashboard-widget-manifest",
      "dashboard-widget-entry",
    ]);
  });

  it("warns on invalid widget.json", () => {
    const findings = analyzeDashboardWidget({
      name: "demo-widget",
      dir: "src/routes/(app)/dashboard/widgets/demo-widget",
      widgetJsonSource: "{ nope",
      hasIndex: true,
    });

    expect(findings.map((finding) => finding.rule)).toEqual(["manifest-json"]);
  });
});
