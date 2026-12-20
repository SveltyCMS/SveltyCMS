/**
 * @file src/themes/builtin-defaults.ts
 * @description Built-in default admin theme config sourced from `/src/themes/default.json`.
 *
 * Keeps setup seed, ThemeManager fallback, and file-based presets in sync.
 * Additional theme presets can be added as JSON files in `/src/themes/` —
 * they are auto-synced to the database on server boot.
 *
 * ### Features:
 * - load default.json at runtime
 * - map shorthand palette properties to scoped customCss
 * - export adminTheme config for DB seeding
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { StoredAdminTheme } from "@src/services/core/admin-theme-service";
import { mapPresetToAdminTheme } from "@utils/theme-preset-mapper";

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

/** Built-in theme presets available during first-time setup and Design System. */
export type BuiltinThemePresetId = "default" | "monochrome";

/** Admin theme config applied on fresh installs for a given built-in preset. */
export function buildBuiltinAdminThemeConfig(
  presetId: BuiltinThemePresetId = "default",
): Partial<StoredAdminTheme> & { name: string } {
  const preset = loadBuiltinThemeFile(presetId);
  if (!preset) {
    return {
      ...inlineDefaultFallback(),
      name: presetId === "monochrome" ? "Monochrome" : "Default",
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
    name: typeof name === "string" ? name : presetId === "monochrome" ? "Monochrome" : "Default",
    themeName: presetId,
    ...(typeof presetSource === "string" ? { presetSource } : {}),
    customCss: mapped.customCss || undefined,
  };
}

/** Admin theme config applied on fresh installs (default colorful preset). */
export function buildDefaultAdminThemeConfig(): Partial<StoredAdminTheme> {
  const { name: _name, ...config } = buildBuiltinAdminThemeConfig("default");
  return config;
}

function inlineDefaultFallback(): Partial<StoredAdminTheme> {
  return {
    density: "cozy",
    variant: "bordered",
    themeName: "default",
    features: {
      stickyActionBar: true,
      collapsibleSidebar: true,
      brandedLogin: true,
      highContrastMode: false,
      reducedMotion: false,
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
