/**
 * @file tests/extensions/widgets-certification.test.ts
 * @description 100% Marketplace & Runtime Certification Suite for ALL SveltyCMS widgets:
 * all 13 core widgets, all 17 custom collection widgets, and all 25 dashboard widgets.
 *
 * Dynamically discovers every widget directory on disk and verifies 1:1 parity with
 * compiled module loads so newly added widgets are certified automatically.
 *
 * Features:
 * - Certifies all 13 core widgets (`src/widgets/core/*`)
 * - Certifies all 17 custom widgets (`src/widgets/custom/*`)
 * - Verifies factory export, `Name`, `GuiSchema`/`GuiFields`, Valibot `validationSchema`
 *   (accepts valid payloads, rejects invalid & empty-required values without uncaught throws),
 *   Three Pillars files (`input.svelte`, `display.svelte`, `<name>.mdx`), and directory safety
 * - Certifies all 25 dashboard widgets (`src/routes/(app)/dashboard/widgets/*`) against
 *   `assertDashboardWidgetManifest()` including strict marketplace `scanExtensionFiles()`
 * - Verifies malicious or malformed dashboard widgets fail closed
 */

import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { describe, expect, it } from "vitest";
import type { WidgetFactory } from "@src/widgets/types";
import {
  assertCollectionWidgetContract,
  assertDashboardWidgetManifest,
  assertExtensionDirectorySafe,
} from "./extension-testkit";

const REPO_ROOT = process.cwd();
const CORE_WIDGETS_DIR = nodePath.join(REPO_ROOT, "src", "widgets", "core");
const CUSTOM_WIDGETS_DIR = nodePath.join(REPO_ROOT, "src", "widgets", "custom");
const DASHBOARD_WIDGETS_DIR = nodePath.join(
  REPO_ROOT,
  "src",
  "routes",
  "(app)",
  "dashboard",
  "widgets",
);

interface WidgetModuleExport {
  default?: WidgetFactory;
}

// Compile-time eager globs so Vite resolves aliases, Svelte runes, and Paraglide cleanly
const coreWidgetModules = import.meta.glob<WidgetModuleExport>(
  "../../src/widgets/core/*/index.ts",
  { eager: true },
);
const customWidgetModules = import.meta.glob<WidgetModuleExport>(
  "../../src/widgets/custom/*/index.ts",
  { eager: true },
);

function listSubdirs(rootDir: string): string[] {
  return fs
    .readdirSync(rootDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
}

function indexModulesByFolder(
  globMap: Record<string, WidgetModuleExport>,
  tier: "core" | "custom",
): Map<string, WidgetFactory | undefined> {
  const result = new Map<string, WidgetFactory | undefined>();
  const prefix = `../../src/widgets/${tier}/`;
  const suffix = "/index.ts";
  for (const [key, mod] of Object.entries(globMap)) {
    if (key.startsWith(prefix) && key.endsWith(suffix)) {
      const folder = key.slice(prefix.length, -suffix.length);
      result.set(folder, mod?.default);
    }
  }
  return result;
}

const coreDirs = listSubdirs(CORE_WIDGETS_DIR);
const customDirs = listSubdirs(CUSTOM_WIDGETS_DIR);
const dashboardDirs = listSubdirs(DASHBOARD_WIDGETS_DIR);

const coreModuleMap = indexModulesByFolder(coreWidgetModules, "core");
const customModuleMap = indexModulesByFolder(customWidgetModules, "custom");

interface WidgetValidationFixture {
  fieldOverrides?: Record<string, unknown>;
  validValue: unknown;
  invalidValue?: unknown;
  emptyRequiredValue?: unknown;
  acceptsArbitraryValues?: boolean;
  skipEmptyRequiredCheck?: boolean;
}

const WIDGET_VALIDATION_FIXTURES: Readonly<Record<string, WidgetValidationFixture>> = {
  // Core widgets (13)
  checkbox: {
    validValue: true,
    invalidValue: "not-a-boolean",
    emptyRequiredValue: null,
  },
  "date-time": {
    validValue: "2026-06-15T10:30:00.000Z",
    invalidValue: "not-an-iso-timestamp",
    emptyRequiredValue: "",
  },
  email: {
    validValue: "certified@example.com",
    invalidValue: "not-an-email",
    emptyRequiredValue: "",
  },
  group: {
    validValue: {},
    invalidValue: "not-an-object",
    emptyRequiredValue: null,
  },
  input: {
    validValue: "Hello SveltyCMS",
    invalidValue: 12345,
    emptyRequiredValue: "",
  },
  "many-to-many": {
    validValue: ["entry-1", "entry-2"],
    invalidValue: [12345],
    emptyRequiredValue: [],
  },
  "media-upload": {
    validValue: "media-asset-001",
    invalidValue: 12345,
    emptyRequiredValue: "",
  },
  number: {
    validValue: 42,
    invalidValue: "forty-two",
    emptyRequiredValue: null,
  },
  radio: {
    fieldOverrides: {
      options: [
        { label: "Option A", value: "a" },
        { label: "Option B", value: "b" },
      ],
    },
    validValue: "a",
    invalidValue: "invalid-choice",
    emptyRequiredValue: null,
  },
  relation: {
    validValue: "related-doc-1",
    invalidValue: 12345,
    emptyRequiredValue: "",
  },
  "rich-text": {
    validValue: { title: "Summary", content: "<p>Certified content</p>" },
    invalidValue: { title: "Empty", content: "<p>   </p>" },
    emptyRequiredValue: { content: "" },
  },
  select: {
    fieldOverrides: {
      options: [
        { label: "Draft", value: "draft" },
        { label: "Published", value: "published" },
      ],
    },
    validValue: "published",
    invalidValue: "archived",
    emptyRequiredValue: null,
  },
  slug: {
    validValue: "hello-svelty-cms",
    invalidValue: "Invalid Slug!!",
    emptyRequiredValue: "",
  },

  // Custom widgets (17)
  address: {
    validValue: {
      street: "Friedrichstrasse",
      houseNumber: "123",
      postalCode: "10117",
      city: "Berlin",
      country: "DE",
      latitude: 52.52,
      longitude: 13.388,
    },
    invalidValue: { street: "", houseNumber: "", postalCode: "", city: "", country: "X" },
    emptyRequiredValue: null,
  },
  "ai-enrichment": {
    validValue: "AI generated summary text",
    invalidValue: 99999,
    skipEmptyRequiredCheck: true,
  },
  "block-builder": {
    validValue: [
      {
        _id: "block-1",
        _type: "hero",
        data: { headline: "Certified Hero" },
      },
    ],
    invalidValue: [{ _id: 123, _type: null }],
    emptyRequiredValue: [],
  },
  "color-picker": {
    validValue: "#ff5733",
    invalidValue: "not-a-hex-color",
    emptyRequiredValue: "",
  },
  currency: {
    validValue: 49.99,
    invalidValue: "EUR",
    emptyRequiredValue: null,
  },
  "date-range": {
    validValue: {
      start: "2026-06-01T00:00:00.000Z",
      end: "2026-06-15T00:00:00.000Z",
    },
    invalidValue: {
      start: "2026-06-20T00:00:00.000Z",
      end: "2026-06-01T00:00:00.000Z",
    },
    emptyRequiredValue: null,
  },
  geolocation: {
    validValue: { type: "Point", coordinates: [13.405, 52.52] },
    invalidValue: { type: "Polygon", coordinates: [] },
    emptyRequiredValue: null,
  },
  "json-editor": {
    validValue: { certified: true, count: 1 },
    acceptsArbitraryValues: true,
  },
  markdown: {
    validValue: "# Heading\n\nCertified markdown content.",
    invalidValue: 12345,
    emptyRequiredValue: null,
  },
  "mega-menu": {
    validValue: [{ _id: "nav-1", _fields: {}, children: [] }],
    invalidValue: "not-a-menu-array",
    emptyRequiredValue: null,
  },
  "phone-number": {
    validValue: "+49123456789",
    invalidValue: "not-a-phone-number",
    emptyRequiredValue: "",
  },
  price: {
    validValue: { amount: 19.99, currency: "EUR" },
    invalidValue: { amount: "free", currency: "euro" },
    emptyRequiredValue: null,
  },
  rating: {
    validValue: 4,
    invalidValue: 99,
    emptyRequiredValue: 0,
  },
  "remote-video": {
    validValue: {
      platform: "youtube",
      url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      videoId: "dQw4w9WgXcQ",
      title: "Certified Demo Video",
      thumbnailUrl: "https://img.youtube.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
    },
    invalidValue: {
      platform: "youtube",
      url: "https://evil.example/ssrf",
      videoId: "bad",
      title: "Bad Video",
      thumbnailUrl: "https://example.com/thumb.jpg",
    },
    emptyRequiredValue: null,
  },
  repeater: {
    validValue: [{}],
    invalidValue: "not-an-array",
    emptyRequiredValue: [],
  },
  seo: {
    validValue: {
      title: "Certified Page",
      description: "Clean meta description",
      focusKeyword: "sveltycms",
      robotsMeta: "index,follow",
      twitterCard: "summary",
    },
    invalidValue: {
      title: "x".repeat(120),
      description: "desc",
      focusKeyword: "cms",
      robotsMeta: "index",
      twitterCard: "invalid-card",
    },
    emptyRequiredValue: null,
  },
  tags: {
    validValue: ["svelte", "cms"],
    invalidValue: [""],
    emptyRequiredValue: [],
  },
};

const DEFAULT_FALLBACK_FIXTURE: WidgetValidationFixture = {
  validValue: "certified",
  invalidValue: Symbol("invalid"),
  emptyRequiredValue: null,
};

describe("SveltyCMS Widget Certification Gate (Core, Custom, Dashboard)", () => {
  it("discovers all 13 core widgets, 17 custom widgets, and 25 dashboard widgets with 1:1 module parity", () => {
    expect(coreDirs.length).toBeGreaterThanOrEqual(13);
    expect(customDirs.length).toBeGreaterThanOrEqual(17);
    expect(dashboardDirs.length).toBeGreaterThanOrEqual(25);

    expect([...coreModuleMap.keys()].sort()).toEqual(coreDirs);
    expect([...customModuleMap.keys()].sort()).toEqual(customDirs);
  });

  describe("Core Collection Widgets (src/widgets/core/*)", () => {
    describe.each(coreDirs)("core widget [%s]", (widgetFolder) => {
      const widgetDir = nodePath.join(CORE_WIDGETS_DIR, widgetFolder);

      it("loads factory, passes GuiSchema + Valibot validation, and ships Three Pillars + MDX docs", () => {
        const factory = coreModuleMap.get(widgetFolder);
        const fixture = WIDGET_VALIDATION_FIXTURES[widgetFolder] ?? DEFAULT_FALLBACK_FIXTURE;

        const report = assertCollectionWidgetContract(factory, {
          tier: "core",
          folderDir: widgetDir,
          folderName: widgetFolder,
          ...fixture,
        });

        expect(report.name.length).toBeGreaterThan(0);
        expect(report.version).toMatch(/^\d+\.\d+\.\d+/);
      });

      it("passes extension directory safety & canonical SHA-256 verification", async () => {
        const safety = await assertExtensionDirectorySafe(widgetDir, {
          mode: "first-party",
        });

        expect(safety.fileCount).toBeGreaterThan(0);
        expect(safety.sha256).toMatch(/^[0-9a-f]{64}$/);
      });
    });
  });

  describe("Custom Collection Widgets (src/widgets/custom/*)", () => {
    describe.each(customDirs)("custom widget [%s]", (widgetFolder) => {
      const widgetDir = nodePath.join(CUSTOM_WIDGETS_DIR, widgetFolder);

      it("loads factory, passes CMS range + GuiSchema + Valibot validation, and ships Three Pillars + MDX docs", () => {
        const factory = customModuleMap.get(widgetFolder);
        const fixture = WIDGET_VALIDATION_FIXTURES[widgetFolder] ?? DEFAULT_FALLBACK_FIXTURE;

        const report = assertCollectionWidgetContract(factory, {
          tier: "custom",
          folderDir: widgetDir,
          folderName: widgetFolder,
          ...fixture,
        });

        expect(report.name.length).toBeGreaterThan(0);
        expect(report.version).toMatch(/^\d+\.\d+\.\d+/);
      });

      it("passes extension directory safety & canonical SHA-256 verification", async () => {
        const safety = await assertExtensionDirectorySafe(widgetDir, {
          mode: "first-party",
        });

        expect(safety.fileCount).toBeGreaterThan(0);
        expect(safety.sha256).toMatch(/^[0-9a-f]{64}$/);
      });
    });
  });

  describe("Dashboard Widgets (src/routes/(app)/dashboard/widgets/*)", () => {
    describe.each(dashboardDirs)("dashboard widget [%s]", (widgetFolder) => {
      const widgetDir = nodePath.join(DASHBOARD_WIDGETS_DIR, widgetFolder);

      it("passes widget.json manifest contract, docs check, and strict marketplace security scan", async () => {
        const manifestPath = nodePath.join(widgetDir, "widget.json");
        expect(fs.existsSync(manifestPath)).toBe(true);

        const parsed: unknown = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
        const report = await assertDashboardWidgetManifest(parsed, widgetDir, {
          mode: "marketplace",
        });

        expect(report.manifest.id).toBe(widgetFolder);
        expect(report.manifest.type).toBe("dashboard-widget");
        expect(report.safety.sha256).toMatch(/^[0-9a-f]{64}$/);
        expect(report.safety.auditedFindings).toHaveLength(0);
      });
    });

    it("rejects synthetic dashboard widgets with invalid manifests or code-hacking sinks", async () => {
      const tmpRoot = fs.mkdtempSync(nodePath.join(os.tmpdir(), "svelty-dash-cert-"));
      try {
        // Case A: strict anti-code-hacking scan rejects eval() in .svelte component
        const evilDash = nodePath.join(tmpRoot, "evil-metrics");
        fs.mkdirSync(evilDash, { recursive: true });
        fs.writeFileSync(nodePath.join(evilDash, "readme.mdx"), "# Evil Metrics");
        fs.writeFileSync(
          nodePath.join(evilDash, "index.svelte"),
          '<script lang="ts">const x = eval("1+1");</script><p>{x}</p>',
        );
        const validManifest = {
          id: "evil-metrics",
          name: "Evil Metrics",
          icon: "mdi:alert",
          version: "1.0.0",
          sveltycms: ">=0.0.8",
          type: "dashboard-widget",
          author: "Attacker",
          license: "free",
          component: "index",
          defaultSize: { w: 1, h: 1 },
        };
        fs.writeFileSync(nodePath.join(evilDash, "widget.json"), JSON.stringify(validManifest));

        await expect(
          assertDashboardWidgetManifest(validManifest, evilDash, { mode: "marketplace" }),
        ).rejects.toThrow(/Security Violation/);

        // Case B: incompatible CMS version range fails closed
        const futureDash = nodePath.join(tmpRoot, "future-widget");
        fs.mkdirSync(futureDash, { recursive: true });
        fs.writeFileSync(nodePath.join(futureDash, "readme.mdx"), "# Future Widget");
        fs.writeFileSync(nodePath.join(futureDash, "index.svelte"), "<p>Clean</p>");
        const futureManifest = {
          ...validManifest,
          id: "future-widget",
          sveltycms: ">=99.0.0",
        };
        await expect(
          assertDashboardWidgetManifest(futureManifest, futureDash, { mode: "marketplace" }),
        ).rejects.toThrow(/incompatible with CMS/i);

        // Case C: missing readme.mdx fails closed
        const noDocsDash = nodePath.join(tmpRoot, "no-docs-widget");
        fs.mkdirSync(noDocsDash, { recursive: true });
        fs.writeFileSync(nodePath.join(noDocsDash, "index.svelte"), "<p>Clean</p>");
        await expect(
          assertDashboardWidgetManifest({ ...validManifest, id: "no-docs-widget" }, noDocsDash, {
            mode: "marketplace",
          }),
        ).rejects.toThrow(/readme\.mdx/i);
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });
  });
});
