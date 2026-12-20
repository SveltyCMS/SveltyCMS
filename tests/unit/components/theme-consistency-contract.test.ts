/**
 * @file tests/unit/components/theme-consistency-contract.test.ts
 * @description Hardened contract guard locking in the 2027 streamlined admin theme invariants.
 *
 * Features:
 * - Zero `rounded-xl/2xl/3xl/lg/md` and zero arbitrary pixel radii (`rounded-[\d+px]`) in `src/`
 * - Every referenced `--admin-*` CSS variable is defined in `src/utilities.css` or `(app)/+layout.svelte`
 * - Zero unconditional `bg-primary-500` + `text-white` pairs across single-line AND multi-line class attributes
 * - Every built-in `src/themes/*.json` preset validates `density`, `variant`, `layoutState`, `features`,
 *   unique `name` + `presetSource`, and matches `BUILTIN_THEME_PRESETS`
 * - Setup wizard uses zero raw Tailwind hex color classes (`bg-[#...]`, `text-[#...]`, `border-[#...]`)
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parseThemeFileContent } from "@src/services/core/theme-file-sync";
import { BUILTIN_THEME_PRESETS } from "@src/themes/preset-catalog";

const ROOT = process.cwd();
const SRC_DIR = resolve(ROOT, "src");
const THEMES_DIR = resolve(SRC_DIR, "themes");
const SETUP_DIR = resolve(SRC_DIR, "routes/setup");

function walkSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === "paraglide" || entry === "messages" || entry === "node_modules") continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) walkSourceFiles(full, out);
    else if (/\.(svelte|ts|css)$/.test(entry)) out.push(full);
  }
  return out;
}

const SOURCE_FILES = walkSourceFiles(SRC_DIR);

const ROUNDED_FORBIDDEN_RE =
  /\brounded(-(?:t|b|l|r|s|e|tl|tr|bl|br|ss|se|es|ee))?-(?:xl|2xl|3xl|lg|md)(!?)(?=$|[\s"'`};,):\]])|\brounded(?:-(?:t|b|l|r|s|e|tl|tr|bl|br|ss|se|es|ee))?-\[(?:\d+(?:\.\d+)?(?:px|rem|em)|--[^\]]+)\]/;

const VALID_DENSITIES = new Set(["compact", "cozy", "spacious"]);
const VALID_VARIANTS = new Set(["flat", "bordered", "elevated"]);
const VALID_LAYOUT_KEYS = new Set([
  "leftSidebar",
  "rightSidebar",
  "pageheader",
  "pagefooter",
  "header",
  "footer",
]);
const VALID_FEATURE_KEYS = new Set([
  "stickyActionBar",
  "collapsibleSidebar",
  "brandedLogin",
  "highContrastMode",
  "reducedMotion",
  "layoutRegions",
]);

function collectDefinedAdminVars(): Set<string> {
  const defined = new Set<string>();
  const defFiles = [
    resolve(SRC_DIR, "utilities.css"),
    resolve(SRC_DIR, "routes/(app)/+layout.svelte"),
  ];
  for (const file of defFiles) {
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(/(--admin-[a-z0-9-]+)\s*:/g)) {
      defined.add(m[1]);
    }
  }
  return defined;
}

describe("Theme consistency contract", () => {
  it("contains zero legacy rounded-xl/2xl/3xl/lg/md or pixel-radius utilities in src/", () => {
    const violations: string[] = [];
    for (const file of SOURCE_FILES) {
      const lines = readFileSync(file, "utf8").split("\n");
      lines.forEach((line, idx) => {
        if (ROUNDED_FORBIDDEN_RE.test(line)) {
          violations.push(`${file.slice(ROOT.length + 1)}:${idx + 1}`);
        }
      });
    }
    expect(violations).toEqual([]);
  });

  it("references only defined --admin-* CSS variables parsed from utilities.css and layout", () => {
    const defined = collectDefinedAdminVars();
    expect(defined.size).toBeGreaterThan(20);

    const violations: string[] = [];
    for (const file of SOURCE_FILES) {
      const lines = readFileSync(file, "utf8").split("\n");
      lines.forEach((line, idx) => {
        for (const m of line.matchAll(/(--admin-[a-z0-9-]+)(?![a-z0-9-])/g)) {
          const token = m[1];
          // Skip doc/prefix fragments ending in "-" (e.g. `--admin-bg-${...}`)
          if (token.endsWith("-")) continue;
          // Skip prose mentioning "--admin-*" or code-comment examples inside comments
          if (
            line.includes(`${token}*`) ||
            line.trimStart().startsWith("*") ||
            line.trimStart().startsWith("//")
          ) {
            continue;
          }
          if (!defined.has(token)) {
            violations.push(`${file.slice(ROOT.length + 1)}:${idx + 1} (${token})`);
          }
        }
      });
    }
    expect(violations).toEqual([]);
  });

  it("keeps dark ink on solid primary/warning/success fills and preset-filled definitions", () => {
    const violations: string[] = [];
    const classBlockRe = /class\s*=\s*(?:"([^"]*)"|'([^']*)'|\{([\s\S]*?)\})/g;
    // Check individual quoted string literals inside class={...} so a ternary branch
    // using bg-tertiary-500 cannot mask a sibling branch pairing bg-primary-500 + text-white.
    const stringLitRe = /'([^']*)'|"([^"]*)"|`([^`]*)`/g;
    const isBrightFillWhiteInk = (seg: string): boolean => {
      const hasPrimary = /(?:^|\s)bg-primary-500(?:\/\d+)?(?=[\s!]|$)/.test(seg);
      const hasWarnOrSuccess = /(?:^|\s)bg-(?:warning|success)-500(?:\/\d+)?(?=[\s!]|$)/.test(seg);
      const hasWhite = /(?<![\w:-])text-white\b/.test(seg);
      const hasDarkPrimaryWhite =
        /\bdark:bg-primary-500\b/.test(seg) && /\bdark:text-white\b/.test(seg);
      return ((hasPrimary || hasWarnOrSuccess) && hasWhite) || hasDarkPrimaryWhite;
    };

    for (const file of SOURCE_FILES) {
      if (!file.endsWith(".svelte")) continue;
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(classBlockRe)) {
        const line = text.slice(0, m.index ?? 0).split("\n").length;
        if (m[1] !== undefined || m[2] !== undefined) {
          const seg = (m[1] ?? m[2] ?? "").replace(/\s+/g, " ");
          if (isBrightFillWhiteInk(seg)) {
            violations.push(`${file.slice(ROOT.length + 1)}:${line}`);
          }
        } else {
          const expr = m[3] ?? "";
          for (const sm of expr.matchAll(stringLitRe)) {
            const seg = (sm[1] ?? sm[2] ?? sm[3] ?? "").replace(/\s+/g, " ");
            if (isBrightFillWhiteInk(seg)) {
              violations.push(`${file.slice(ROOT.length + 1)}:${line}`);
            }
          }
        }
      }
    }

    const appCss = readFileSync(resolve(SRC_DIR, "app.css"), "utf8");
    for (const presetMatch of appCss.matchAll(
      /@utility\s+(preset-filled-(?:primary|info|success|warning)-(?:500|600))\s*\{([^}]*)\}/g,
    )) {
      if (/\btext-white\b/.test(presetMatch[2])) {
        violations.push(`src/app.css (${presetMatch[1]} uses text-white)`);
      }
    }

    expect(violations).toEqual([]);
  });

  it("validates every built-in src/themes/*.json preset and BUILTIN_THEME_PRESETS parity", () => {
    const files = readdirSync(THEMES_DIR).filter((f) => f.endsWith(".json"));
    expect(files.length).toBeGreaterThanOrEqual(BUILTIN_THEME_PRESETS.length);

    for (const meta of BUILTIN_THEME_PRESETS) {
      const presetPath = join(THEMES_DIR, meta.file);
      expect(existsSync(presetPath), `missing ${meta.file}`).toBe(true);
      const rawJson = JSON.parse(readFileSync(presetPath, "utf8")) as {
        properties?: Record<string, string>;
      };
      if (rawJson.properties) {
        for (const propKey of ["primary", "secondary", "tertiary"] as const) {
          const hex = rawJson.properties[propKey];
          if (hex) {
            expect(
              meta.swatches.map((s) => s.toLowerCase()),
              `${meta.file} ${propKey} (${hex}) missing from preset-catalog.ts swatches`,
            ).toContain(hex.toLowerCase());
          }
        }
      } else {
        // Default preset derives its palette from `src/app.css` `@theme` tokens.
        const appCss = readFileSync(resolve(SRC_DIR, "app.css"), "utf8");
        expect(appCss).toContain("--color-primary-500:");
        expect(appCss).toContain("--color-tertiary-500:");
        expect(appCss).toContain("--color-surface-950:");
        expect(meta.swatches.length).toBe(3);
      }
    }

    const names = new Set<string>();
    const sources = new Set<string>();

    for (const file of files) {
      const raw = readFileSync(join(THEMES_DIR, file), "utf8");
      const parsed = parseThemeFileContent(raw, file);
      expect(parsed.name.length, `${file} missing name`).toBeGreaterThan(0);
      expect(names.has(parsed.name), `duplicate theme name "${parsed.name}" in ${file}`).toBe(
        false,
      );
      names.add(parsed.name);

      if (parsed.presetSource) {
        expect(
          sources.has(parsed.presetSource),
          `duplicate presetSource "${parsed.presetSource}" in ${file}`,
        ).toBe(false);
        sources.add(parsed.presetSource);
      }

      if (parsed.density) {
        expect(
          VALID_DENSITIES.has(parsed.density),
          `${file} invalid density ${parsed.density}`,
        ).toBe(true);
      }
      if (parsed.variant) {
        expect(
          VALID_VARIANTS.has(parsed.variant),
          `${file} invalid variant ${parsed.variant}`,
        ).toBe(true);
      }
      if (parsed.layoutState) {
        for (const key of Object.keys(parsed.layoutState)) {
          expect(VALID_LAYOUT_KEYS.has(key), `${file} unknown layoutState key ${key}`).toBe(true);
        }
      }
      if (parsed.features) {
        for (const key of Object.keys(parsed.features)) {
          expect(VALID_FEATURE_KEYS.has(key), `${file} unknown feature key ${key}`).toBe(true);
        }
      }
    }
  });

  it("keeps setup wizard free of raw Tailwind hex color classes", () => {
    const violations: string[] = [];
    const hexClassRe =
      /\b(?:bg|text|border|from|via|to|ring|fill|stroke|shadow)-\[#[0-9a-fA-F]{3,8}\]/;
    for (const file of walkSourceFiles(SETUP_DIR)) {
      const lines = readFileSync(file, "utf8").split("\n");
      lines.forEach((line, idx) => {
        if (hexClassRe.test(line)) {
          violations.push(`${file.slice(ROOT.length + 1)}:${idx + 1}`);
        }
      });
    }
    expect(violations).toEqual([]);
  });

  it("prevents truncated Tailwind size utilities, missing modal keyframes, and missing OS contrast rules", () => {
    const truncated: string[] = [];
    const truncatedRe = /(?:^|[\s"'`])(?:min-h-|min-w-|max-h-|max-w-)(?=[\s"'`])/;
    for (const file of SOURCE_FILES) {
      if (!file.endsWith(".svelte")) continue;
      readFileSync(file, "utf8")
        .split("\n")
        .forEach((line, idx) => {
          if (truncatedRe.test(line)) {
            truncated.push(`${file.slice(ROOT.length + 1)}:${idx + 1}`);
          }
        });
    }
    expect(truncated).toEqual([]);

    const modalSrc = readFileSync(resolve(SRC_DIR, "components/ui/modal.svelte"), "utf8");
    if (/animation:\s*zoom-in\b/.test(modalSrc)) {
      expect(modalSrc).toContain("@keyframes zoom-in");
    }

    const utilitiesCss = readFileSync(resolve(SRC_DIR, "utilities.css"), "utf8");
    expect(utilitiesCss).toContain("@media (prefers-contrast: more)");
    expect(utilitiesCss).toContain("@media (forced-colors: active)");
  });

  it("keeps core UI stylesheets free of hardcoded dark/brand hex colors and guards ci.yml gh api auth", () => {
    const hexInStyle: string[] = [];
    const styleHexFiles = [
      "src/components/ui/floating-input.svelte",
      "src/components/ui/modal.svelte",
      "src/widgets/core/rich-text/richtext.css",
    ];
    for (const rel of styleHexFiles) {
      const text = readFileSync(resolve(ROOT, rel), "utf8");
      const target = rel.endsWith(".css")
        ? text
        : [...text.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join("\n");
      if (/#(?:242728|1a1a1a|0ea5e9|00d3d0)\b/i.test(target)) {
        hexInStyle.push(rel);
      }
    }
    expect(hexInStyle).toEqual([]);

    const ciYml = readFileSync(resolve(ROOT, ".github/workflows/ci.yml"), "utf8");
    if (ciYml.includes("gh api")) {
      expect(ciYml).toContain("pull-requests: read");
      expect(ciYml).toContain("GH_TOKEN:");
    }
  });
});
