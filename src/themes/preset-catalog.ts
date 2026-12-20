/**
 * @file src/themes/preset-catalog.ts
 * @description Client-safe single source of truth for built-in theme presets.
 */

export const BUILTIN_THEME_PRESETS = [
  {
    id: "default",
    file: "default.json",
    name: "Default",
    title: "Colorful (Default)",
    description: "Vibrant SveltyCMS green & blue accents with clear hierarchy.",
    swatches: ["#5fd317", "#1d4ed8", "#0f172a"],
  },
  {
    id: "monochrome",
    file: "monochrome.json",
    name: "Monochrome",
    title: "Monochrome (Editorial)",
    description: "Calm neutral palette with WCAG 3-aligned ink and quiet chrome.",
    swatches: ["#d4d4d8", "#52525b", "#27272a"],
  },
] as const;

export type BuiltinThemePresetId = (typeof BUILTIN_THEME_PRESETS)[number]["id"];
export const BUILTIN_THEME_PRESET_IDS = BUILTIN_THEME_PRESETS.map(
  (p) => p.id,
) as unknown as readonly [BuiltinThemePresetId, ...BuiltinThemePresetId[]];

export function getBuiltinThemePresetMeta(id?: string | null) {
  return BUILTIN_THEME_PRESETS.find((p) => p.id === id) ?? BUILTIN_THEME_PRESETS[0];
}
