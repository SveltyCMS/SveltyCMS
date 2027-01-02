/**
 * @file src/components/ui/theme-context.svelte.ts
 * @description Svelte 5 Context Controller for Adaptive Workspaces and Layout Densities.
 */
import { getContext, setContext } from "svelte";

export interface ThemeFeatures {
  stickyActionBar: boolean;
  collapsibleSidebar: boolean;
  brandedLogin: boolean;
  highContrastMode: boolean;
  reducedMotion: boolean;
  /** Caps the admin content column at 1080px on desktop viewports */
  constrainWidth: boolean;
  /** Controls which sidebar displays the collections tree and media galleries */
  layoutRegions?: {
    collections: "left" | "right" | "both" | "floating";
    mediaGalleries: "left" | "right" | "both" | "hidden";
  };
}

/** Per-theme layout state persisted to DB (not localStorage) */
export interface LayoutState {
  leftSidebar: "full" | "hidden";
  rightSidebar: "full" | "hidden";
  pageheader: "full" | "hidden";
  pagefooter: "full" | "hidden";
  header: "full" | "hidden";
  footer: "full" | "hidden";
}

export type LayoutRegionPosition = "left" | "right" | "both" | "floating" | "hidden";

export interface ThemeConfig {
  id: string;
  name: string;
  density: "compact" | "cozy" | "spacious";
  variant: "flat" | "bordered" | "elevated";
  accentMode: "default" | "primary-only" | "custom";
  role: "editor" | "reviewer" | "translator" | "admin" | "manager";
  themeName: string;
  customCss?: string;
  features: ThemeFeatures;
}

export const DEFAULT_THEME_FEATURES: ThemeFeatures = {
  stickyActionBar: false,
  collapsibleSidebar: false,
  brandedLogin: false,
  highContrastMode: false,
  reducedMotion: false,
  constrainWidth: false,
  layoutRegions: {
    collections: "left",
    mediaGalleries: "left",
  },
};

export const ADMIN_THEME_KEY = Symbol.for("admin-theme");

function mergeFeatures(partial?: Partial<ThemeFeatures>): ThemeFeatures {
  return {
    ...DEFAULT_THEME_FEATURES,
    ...partial,
    layoutRegions: {
      collections:
        partial?.layoutRegions?.collections ?? DEFAULT_THEME_FEATURES.layoutRegions!.collections,
      mediaGalleries:
        partial?.layoutRegions?.mediaGalleries ??
        DEFAULT_THEME_FEATURES.layoutRegions!.mediaGalleries,
    },
  };
}

/** Return high-contrast ink (`#0a0a0a` or `#ffffff`) for a custom CSS color string. */
export function getContrastInk(color: string): string {
  const c = color.trim();
  const oklch = c.match(/^oklch\(\s*([\d.]+)(%?)/i);
  if (oklch)
    return (oklch[2] === "%" ? Number(oklch[1]) / 100 : Number(oklch[1])) > 0.62
      ? "#0a0a0a"
      : "#ffffff";
  const hex = c.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i)?.[1];
  let rgb: [number, number, number] | null = null;
  if (hex) {
    const f = hex.length === 3 ? hex.replace(/./g, "$&$&") : hex;
    rgb = [parseInt(f.slice(0, 2), 16), parseInt(f.slice(2, 4), 16), parseInt(f.slice(4, 6), 16)];
  } else {
    const m = c.match(/^rgba?\(\s*([\d.]+)\s*[, ]\s*([\d.]+)\s*[, ]\s*([\d.]+)/i);
    if (m) rgb = [Number(m[1]), Number(m[2]), Number(m[3])];
  }
  if (!rgb) return "#0a0a0a";
  const lum = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lum(rgb[0]) + 0.7152 * lum(rgb[1]) + 0.0722 * lum(rgb[2]) > 0.179
    ? "#0a0a0a"
    : "#ffffff";
}

export class AdminTheme {
  #id = $state<string>("default");
  #name = $state<string>("Default");
  #density = $state<"compact" | "cozy" | "spacious">("cozy");
  #variant = $state<"flat" | "bordered" | "elevated">("bordered");
  #accentMode = $state<"default" | "primary-only" | "custom">("default");
  #role = $state<"editor" | "reviewer" | "translator" | "admin" | "manager">("admin");
  #themeName = $state<string>("default");
  #customCss = $state<string | undefined>(undefined);
  #features = $state<ThemeFeatures>(mergeFeatures());

  constructor(initial?: Partial<ThemeConfig>) {
    if (initial?.id) this.#id = initial.id;
    if (initial?.name) this.#name = initial.name;
    if (initial?.density) this.#density = initial.density;
    if (initial?.variant) this.#variant = initial.variant;
    if (initial?.accentMode) this.#accentMode = initial.accentMode;
    if (initial?.role) this.#role = initial.role;
    if (initial?.themeName) this.#themeName = initial.themeName;
    if (initial?.customCss) this.#customCss = initial.customCss;
    if (initial?.features) this.#features = mergeFeatures(initial.features);
  }

  get id() {
    return this.#id;
  }
  set id(value) {
    this.#id = value;
  }

  get name() {
    return this.#name;
  }
  set name(value) {
    this.#name = value;
  }

  get density() {
    return this.#density;
  }
  set density(value) {
    this.#density = value;
  }

  get variant() {
    return this.#variant;
  }
  set variant(value) {
    this.#variant = value;
  }

  get accentMode() {
    return this.#accentMode;
  }
  set accentMode(value) {
    this.#accentMode = value;
  }

  get role() {
    return this.#role;
  }
  set role(value) {
    this.#role = value;
  }

  get themeName() {
    return this.#themeName;
  }
  set themeName(value) {
    this.#themeName = value;
  }

  get customCss() {
    return this.#customCss;
  }
  set customCss(value) {
    this.#customCss = value;
  }

  get features() {
    return this.#features;
  }
  set features(value) {
    this.#features = mergeFeatures(value);
  }

  // Derived: CSS density multiplier (matches --admin-density)
  get densityScale() {
    switch (this.#density) {
      case "compact":
        return 0.85;
      case "spacious":
        return 1.25;
      default:
        return 1.0; // cozy
    }
  }

  // Derived: legacy spacing scale (kept for component compatibility)
  get spacingScale() {
    switch (this.#density) {
      case "compact":
        return 0.8;
      case "spacious":
        return 1.2;
      default:
        return 1.0;
    }
  }

  // Dynamic layout variables (synced with CSS var fallbacks)
  get sidebarWidth() {
    switch (this.#density) {
      case "compact":
        return "200px";
      case "spacious":
        return "300px";
      default:
        return "240px";
    }
  }

  get headerHeight() {
    switch (this.#density) {
      case "compact":
        return "48px";
      case "spacious":
        return "72px";
      default:
        return "64px";
    }
  }

  get stickyBarHeight() {
    switch (this.#density) {
      case "compact":
        return "44px";
      case "spacious":
        return "64px";
      default:
        return "56px";
    }
  }

  get radiusBase() {
    switch (this.#density) {
      case "compact":
        return "0.25rem";
      case "spacious":
        return "1rem";
      default:
        return "0.375rem";
    }
  }

  get radiusCard() {
    switch (this.#density) {
      case "compact":
        return "6px";
      case "spacious":
        return "16px";
      default:
        return "0.375rem";
    }
  }

  get radiusInput() {
    switch (this.#density) {
      case "compact":
        return "4px";
      case "spacious":
        return "10px";
      default:
        return "0.375rem";
    }
  }

  get radiusButton() {
    switch (this.#density) {
      case "compact":
        return "2px";
      case "spacious":
        return "10px";
      default:
        return "0.375rem";
    }
  }

  // Shadow synthesis based on variant
  get cardShadow() {
    switch (this.#variant) {
      case "flat":
        return "none";
      case "elevated":
        return "var(--admin-shadow-elevated, 0 10px 15px -3px rgb(0 0 0 / 0.05))";
      default:
        return "var(--admin-shadow-elevation, 0 1px 3px 0 rgb(0 0 0 / 0.1))";
    }
  }

  get cardBorder() {
    return this.#variant === "flat" ? "0" : "var(--admin-border-width, 1px)";
  }
}

export function setThemeContext(config?: Partial<ThemeConfig>): AdminTheme {
  const theme = new AdminTheme(config);
  try {
    setContext(ADMIN_THEME_KEY, theme);
  } catch {
    // Fails soft if called outside active component initialization (e.g. async SSR / HMR)
  }
  return theme;
}

export function getThemeContext(): AdminTheme | undefined {
  return getContext<AdminTheme>(ADMIN_THEME_KEY);
}
