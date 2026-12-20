/**
 * @file tests/unit/components/theme-consistency-contract.test.ts
 * @description Locks in the 2027 streamlined admin theme invariants so future features cannot drift back.
 *
 * Features:
 * - Zero `rounded-xl` / `rounded-2xl` / `rounded-3xl` classes in `src/`
 * - Zero removed/undefined `--admin-*` CSS variable names in `src/`
 * - Zero unconditional `bg-primary-500` + `text-white` WCAG 3 contrast pairs in `src/`
 * - Every built-in `src/themes/*.json` preset has unique `name` + `presetSource` and parses cleanly
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parseThemeFileContent } from "@src/services/core/theme-file-sync";

const ROOT = process.cwd();
const SRC_DIR = resolve(ROOT, "src");
const THEMES_DIR = resolve(SRC_DIR, "themes");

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

const ROUNDED_LEGACY_RE =
  /\brounded(-(?:t|b|l|r|s|e|tl|tr|bl|br|ss|se|es|ee))?-(?:xl|2xl|3xl)(!?)(?=$|[\s"'`};,):\]])/;

const UNDEFINED_TOKEN_RE =
  /--admin-(?:surface-card|surface-sidebar|text-heading|text-base|bg-subtle|motion-duration)\b|rounded-\(--admin-radius\)/;

describe("Theme consistency contract", () => {
  it("contains zero legacy rounded-xl/2xl/3xl utilities in src/", () => {
    const violations: string[] = [];
    for (const file of SOURCE_FILES) {
      const lines = readFileSync(file, "utf8").split("\n");
      lines.forEach((line, idx) => {
        if (ROUNDED_LEGACY_RE.test(line)) {
          violations.push(`${file.slice(ROOT.length + 1)}:${idx + 1}`);
        }
      });
    }
    expect(violations).toEqual([]);
  });

  it("contains zero removed/undefined --admin-* CSS variables in src/", () => {
    const violations: string[] = [];
    for (const file of SOURCE_FILES) {
      const lines = readFileSync(file, "utf8").split("\n");
      lines.forEach((line, idx) => {
        if (UNDEFINED_TOKEN_RE.test(line)) {
          violations.push(`${file.slice(ROOT.length + 1)}:${idx + 1}`);
        }
      });
    }
    expect(violations).toEqual([]);
  });

  it("keeps dark ink on solid primary-500 fills (SV-023 / WCAG 3)", () => {
    const violations: string[] = [];
    for (const file of SOURCE_FILES) {
      if (!file.endsWith(".svelte")) continue;
      const lines = readFileSync(file, "utf8").split("\n");
      lines.forEach((line, idx) => {
        const hasUnconditionalPrimary =
          /(?:^|[\s"'`])bg-primary-500(?:\/\d+)?(?=[\s"'`!])/.test(line) &&
          /\btext-white\b/.test(line) &&
          !/\bbg-(tertiary|secondary|error)-500\b/.test(line);
        const hasDarkPrimaryWhite =
          /\bdark:bg-primary-500\b/.test(line) && /\bdark:text-white\b/.test(line);
        if (hasUnconditionalPrimary || hasDarkPrimaryWhite) {
          violations.push(`${file.slice(ROOT.length + 1)}:${idx + 1}`);
        }
      });
    }
    expect(violations).toEqual([]);
  });

  it("validates every built-in src/themes/*.json preset has unique name & presetSource", () => {
    const files = readdirSync(THEMES_DIR).filter((f) => f.endsWith(".json"));
    expect(files.length).toBeGreaterThanOrEqual(2);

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
    }
  });
});
