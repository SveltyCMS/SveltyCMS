/**
 * @file src/utils/theme-merge.ts
 * @description Merges tenant theme defaults, per-user preferences, and locked settings.
 */

import {
  DEFAULT_THEME_FEATURES,
  type LayoutState,
  type ThemeFeatures,
} from "@components/ui/theme-context.svelte";

export type AdminDensity = "compact" | "cozy" | "spacious";
export type AdminVariant = "flat" | "bordered" | "elevated";

export interface AdminLockedSettings {
  density?: boolean;
  variant?: boolean;
  reducedMotion?: boolean;
  highContrast?: boolean;
  layoutState?: boolean;
  themeId?: boolean;
}

export interface TenantAdminThemeConfig {
  density?: AdminDensity;
  variant?: AdminVariant;
  features?: Partial<ThemeFeatures>;
  layoutState?: Partial<LayoutState>;
  customCss?: string;
  lockedSettings?: AdminLockedSettings;
  themeName?: string;
  name?: string;
}

export interface UserThemePreferences {
  themeId?: string;
  density?: AdminDensity;
  variant?: AdminVariant;
  reducedMotion?: boolean;
  highContrast?: boolean;
  layoutState?: Record<string, "full" | "hidden">;
}

export interface MergedAdminTheme {
  density: AdminDensity;
  variant: AdminVariant;
  features: ThemeFeatures;
  layoutState: Partial<LayoutState>;
}

export interface LoginBranding {
  siteName: string;
  brandedLogin: boolean;
  customCss?: string;
  variant?: AdminVariant;
  themeName?: string;
  logoUrl?: string;
  accentColor?: string;
}

/** Check if a specific preference is locked by admin settings */
export function isPreferenceLocked(
  locked: AdminLockedSettings | undefined | null,
  key: keyof AdminLockedSettings,
): boolean {
  return locked?.[key] === true;
}

/**
 * Deep merge helper to prevent shallow-copy issues
 * when merging complex LayoutState objects.
 */
function deepMerge<T extends Record<string, unknown>>(
  target: T,
  source: Partial<T> | undefined,
): T {
  if (!source) return target;
  const output: Record<string, unknown> = { ...target };
  for (const key in source) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    if (!Object.hasOwn(source, key)) continue;
    const sv = source[key];
    const tv = output[key];
    if (
      typeof sv === "object" &&
      sv !== null &&
      !Array.isArray(sv) &&
      typeof tv === "object" &&
      tv !== null &&
      !Array.isArray(tv)
    ) {
      output[key] = deepMerge(tv as Record<string, unknown>, sv as Record<string, unknown>);
    } else {
      output[key] = sv;
    }
  }
  return output as T;
}

/** Rejects CSS containing scriptable payloads, @import, behavior:, or HTML/<style> tags. */
export function sanitizeCss(css?: string): string | undefined {
  if (!css) return undefined;
  if (
    /expression\s*\(|javascript\s*:|vbscript\s*:|data\s*:\s*(?:image\/svg|text\/html)|behavior\s*:|@import|</i.test(
      css,
    )
  ) {
    return undefined;
  }
  return css;
}

export function getRoleBasedDensity(role: string): AdminDensity {
  if (role === "admin" || role === "manager") return "spacious";
  if (role === "translator") return "compact";
  return "cozy";
}

function buildTenantThemeDefaults(
  tenantConfig: TenantAdminThemeConfig | null | undefined,
  role: string,
): MergedAdminTheme {
  const density = tenantConfig?.density ?? getRoleBasedDensity(role);
  const variant = tenantConfig?.variant ?? "bordered";

  // Use deep merge for nested layoutRegions to prevent clobbering defaults
  const features: ThemeFeatures = deepMerge(
    DEFAULT_THEME_FEATURES as unknown as Record<string, unknown>,
    tenantConfig?.features as unknown as Record<string, unknown>,
  ) as unknown as ThemeFeatures;

  return {
    density,
    variant,
    features,
    layoutState: { ...tenantConfig?.layoutState },
  };
}

/** Merge user preferences on top of tenant theme; locked settings block user overrides */
export function mergeAdminThemeWithUserPrefs(
  tenantConfig: TenantAdminThemeConfig | null | undefined,
  userPrefs: UserThemePreferences | null | undefined,
  role: string,
): MergedAdminTheme {
  const base = buildTenantThemeDefaults(tenantConfig, role);
  const locked = tenantConfig?.lockedSettings ?? {};

  return {
    density: !locked.density && userPrefs?.density ? userPrefs.density : base.density,
    variant: !locked.variant && userPrefs?.variant ? userPrefs.variant : base.variant,
    features: {
      ...base.features,
      reducedMotion:
        !locked.reducedMotion && userPrefs?.reducedMotion !== undefined
          ? userPrefs.reducedMotion
          : base.features.reducedMotion,
      highContrastMode:
        !locked.highContrast && userPrefs?.highContrast !== undefined
          ? userPrefs.highContrast
          : base.features.highContrastMode,
    },
    layoutState:
      !locked.layoutState && userPrefs?.layoutState
        ? (deepMerge(
            base.layoutState as unknown as Record<string, unknown>,
            userPrefs.layoutState as unknown as Record<string, unknown>,
          ) as Partial<LayoutState>)
        : base.layoutState,
  };
}

/** Resolve login-page branding from tenant admin theme + site name */
export function resolveLoginBranding(
  adminTheme: TenantAdminThemeConfig | null | undefined,
  siteName: string,
  tenantAssets?: { logoUrl?: string | null; accentColor?: string | null },
): LoginBranding {
  const brandedLogin = adminTheme?.features?.brandedLogin ?? false;

  return {
    siteName: siteName || "SveltyCMS",
    brandedLogin,
    customCss: brandedLogin ? sanitizeCss(adminTheme?.customCss) : undefined,
    variant: brandedLogin ? adminTheme?.variant : undefined,
    themeName: brandedLogin ? adminTheme?.themeName || adminTheme?.name : undefined,
    logoUrl: brandedLogin ? (tenantAssets?.logoUrl ?? undefined) : undefined,
    accentColor: brandedLogin ? (tenantAssets?.accentColor ?? undefined) : undefined,
  };
}
