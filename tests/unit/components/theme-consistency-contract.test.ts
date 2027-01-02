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

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { parseThemeFileContent } from "@src/services/core/theme-file-sync";
import { BUILTIN_THEME_PRESETS } from "@src/themes/preset-catalog";

const ROOT = process.cwd();
const SRC_DIR = resolve(ROOT, "src");
const THEMES_DIR = resolve(SRC_DIR, "themes");
const SETUP_DIR = resolve(SRC_DIR, "routes/setup");

function walkSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "paraglide" || entry.name === "messages" || entry.name === "node_modules") {
      continue;
    }
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkSourceFiles(full, out);
    else if (entry.isFile() && /\.(svelte|ts|css)$/.test(entry.name)) out.push(full);
  }
  return out;
}

const SOURCE_FILES = walkSourceFiles(SRC_DIR);
const SETUP_FILES = SOURCE_FILES.filter((file) => file.startsWith(`${SETUP_DIR}${sep}`));

// Each contract below inspects the same ~5.5k files; read each file once per
// worker instead of re-reading the tree for every assertion.
const sourceTextCache = new Map<string, string>();
function sourceText(file: string): string {
  let text = sourceTextCache.get(file);
  if (text === undefined) {
    text = readFileSync(file, "utf8");
    sourceTextCache.set(file, text);
  }
  return text;
}

const sourceLinesCache = new Map<string, string[]>();
function sourceLines(file: string): string[] {
  let lines = sourceLinesCache.get(file);
  if (lines === undefined) {
    lines = sourceText(file).split("\n");
    sourceLinesCache.set(file, lines);
  }
  return lines;
}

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
  "constrainWidth",
  "layoutRegions",
]);

function collectDefinedAdminVars(): Set<string> {
  const defined = new Set<string>();
  const defFiles = [
    resolve(SRC_DIR, "utilities.css"),
    resolve(SRC_DIR, "routes/(app)/+layout.svelte"),
  ];
  for (const file of defFiles) {
    const text = sourceText(file);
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
      if (!sourceText(file).includes("rounded")) continue;
      sourceLines(file).forEach((line, idx) => {
        if (line.includes("rounded") && ROUNDED_FORBIDDEN_RE.test(line)) {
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
      if (!sourceText(file).includes("--admin-")) continue;
      sourceLines(file).forEach((line, idx) => {
        if (!line.includes("--admin-")) return;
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
      const text = sourceText(file);
      if (!text.includes("class")) continue;
      // Matches arrive in source order: advance the line counter incrementally so
      // the scan stays O(text) instead of slicing from 0 for every match.
      let line = 1;
      let cursor = 0;
      const lineAt = (index: number): number => {
        for (let i = cursor; i < index; i += 1) {
          if (text.charCodeAt(i) === 10) line += 1;
        }
        cursor = index;
        return line;
      };
      for (const m of text.matchAll(classBlockRe)) {
        const entryLine = lineAt(m.index ?? 0);
        if (m[1] !== undefined || m[2] !== undefined) {
          const seg = (m[1] ?? m[2] ?? "").replace(/\s+/g, " ");
          if (isBrightFillWhiteInk(seg)) {
            violations.push(`${file.slice(ROOT.length + 1)}:${entryLine}`);
          }
        } else {
          const expr = m[3] ?? "";
          for (const sm of expr.matchAll(stringLitRe)) {
            const seg = (sm[1] ?? sm[2] ?? sm[3] ?? "").replace(/\s+/g, " ");
            if (isBrightFillWhiteInk(seg)) {
              violations.push(`${file.slice(ROOT.length + 1)}:${entryLine}`);
            }
          }
        }
      }
    }

    const appCss = sourceText(resolve(SRC_DIR, "app.css"));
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
      const rawJson = JSON.parse(sourceText(presetPath)) as {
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
        const appCss = sourceText(resolve(SRC_DIR, "app.css"));
        expect(appCss).toContain("--color-primary-500:");
        expect(appCss).toContain("--color-tertiary-500:");
        expect(appCss).toContain("--color-surface-950:");
        expect(meta.swatches.length).toBe(3);
      }
    }

    const names = new Set<string>();
    const sources = new Set<string>();

    for (const file of files) {
      const raw = sourceText(join(THEMES_DIR, file));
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
    for (const file of SETUP_FILES) {
      sourceLines(file).forEach((line, idx) => {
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
      sourceLines(file).forEach((line, idx) => {
        if (
          (line.includes("min-h-") ||
            line.includes("min-w-") ||
            line.includes("max-h-") ||
            line.includes("max-w-")) &&
          truncatedRe.test(line)
        ) {
          truncated.push(`${file.slice(ROOT.length + 1)}:${idx + 1}`);
        }
      });
    }
    expect(truncated).toEqual([]);

    const modalSrc = sourceText(resolve(SRC_DIR, "components/ui/modal.svelte"));
    if (/animation:\s*zoom-in\b/.test(modalSrc)) {
      expect(modalSrc).toContain("@keyframes zoom-in");
    }

    const utilitiesCss = sourceText(resolve(SRC_DIR, "utilities.css"));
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
      const text = sourceText(resolve(ROOT, rel));
      const target = rel.endsWith(".css")
        ? text
        : [...text.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join("\n");
      if (/#(?:242728|1a1a1a|0ea5e9|00d3d0)\b/i.test(target)) {
        hexInStyle.push(rel);
      }
    }
    expect(hexInStyle).toEqual([]);

    const ciYml = sourceText(resolve(ROOT, ".github/workflows/ci.yml"));
    if (ciYml.includes("gh api")) {
      expect(ciYml).toContain("pull-requests: read");
      expect(ciYml).toContain("GH_TOKEN:");
    }
  });
});
