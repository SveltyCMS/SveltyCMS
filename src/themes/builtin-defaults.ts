/**
 * @file src/themes/builtin-defaults.ts
 * @description Single source of truth for built-in theme presets sourced from `/src/themes/*.json`.
 *
 * Keeps setup wizard, Valibot schemas, ThemeManager fallback, and file-based presets in sync.
 * Additional theme presets can be added as JSON files in `/src/themes/` —
 * they are auto-synced to the database on server boot.
 *
 * ### Features:
 * - Single `BUILTIN_THEME_PRESETS` catalog (id, title, description, swatches, file)
 * - Preset-aware fallback (`inlineFallbackFor`)
 * - Map shorthand palette properties to scoped `customCss`
 * - Export `adminTheme` config for DB seeding
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { StoredAdminTheme } from "@src/services/core/admin-theme-service";
import { mapPresetToAdminTheme } from "@utils/theme-preset-mapper";
import {
  BUILTIN_THEME_PRESETS,
  BUILTIN_THEME_PRESET_IDS,
  getBuiltinThemePresetMeta,
  type BuiltinThemePresetId,
} from "./preset-catalog";

export {
  BUILTIN_THEME_PRESETS,
  BUILTIN_THEME_PRESET_IDS,
  getBuiltinThemePresetMeta,
  type BuiltinThemePresetId,
};

/** Read a built-in theme JSON file from `/src/themes/` */
function loadBuiltinThemeFile(basename: string): Record<string, unknown> | null {
  const filePath = join(process.cwd(), "src", "themes", `${basename}.json`);
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, "utf-8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Admin theme config applied on fresh installs for a given built-in preset. */
export function buildBuiltinAdminThemeConfig(
  presetId: BuiltinThemePresetId = "default",
): Partial<StoredAdminTheme> & { name: string } {
  const meta = BUILTIN_THEME_PRESETS.find((p) => p.id === presetId) ?? BUILTIN_THEME_PRESETS[0];
  const preset = loadBuiltinThemeFile(meta.id);
  if (!preset) {
    return {
      ...inlineFallbackFor(meta.id),
      name: meta.id === "monochrome" ? "Monochrome" : "Default",
    };
  }

  const mapped = mapPresetToAdminTheme(preset);
  const {
    name,
    description: _description,
    properties: _properties,
    presetSource,
    ...layout
  } = preset;

  return {
    ...layout,
    name: typeof name === "string" ? name : meta.id === "monochrome" ? "Monochrome" : "Default",
    themeName: meta.id,
    ...(typeof presetSource === "string" ? { presetSource } : {}),
    customCss: mapped.customCss || undefined,
  };
}

/** Admin theme config applied on fresh installs (default colorful preset). */
export function buildDefaultAdminThemeConfig(): Partial<StoredAdminTheme> {
  const { name: _name, ...config } = buildBuiltinAdminThemeConfig("default");
  return config;
}

function inlineFallbackFor(presetId: BuiltinThemePresetId): Partial<StoredAdminTheme> {
  return {
    density: "cozy",
    variant: "bordered",
    themeName: presetId,
    ...(presetId === "monochrome" ? { presetSource: "sveltycms-monochrome" } : {}),
    features: {
      stickyActionBar: true,
      collapsibleSidebar: true,
      brandedLogin: true,
      highContrastMode: false,
      reducedMotion: false,
      constrainWidth: false,
      layoutRegions: { collections: "left", mediaGalleries: "left" },
    },
    layoutState: {
      leftSidebar: "full",
      rightSidebar: "hidden",
      pageheader: "hidden",
      pagefooter: "hidden",
      header: "hidden",
      footer: "hidden",
    },
  };
}
