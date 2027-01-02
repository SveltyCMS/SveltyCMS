/**
 * @file src/services/core/admin-theme-service.ts
 * @description Server-side service for admin theme management.
 *
 * Manages multiple named admin themes.
 * Each Theme DB record stores its admin settings in `config.adminTheme`.
 *
 * ### Features:
 * - Create, list, activate, delete named themes
 * - Save/load per-theme admin config (density, variant, features, custom CSS)
 * - Custom CSS sanitization
 * - Theme preset import
 * - Tenant-aware storage
 */

import { ThemeManager } from "@src/databases/theme-manager";
import type { ThemeConfig as AdminThemeSettings } from "@components/ui/theme-context.svelte";
import { logger } from "@utils/logger";
import { generateUUID } from "@utils/native-utils";
import { mapPresetToAdminTheme, type ThemePreset } from "@utils/theme-preset-mapper";
import { auditPresetJson, type ContrastWarning } from "@utils/theme-contrast";
import type { DatabaseId } from "@src/content/types";
import type { Theme } from "@src/databases/db-interface";
import { stripHtml } from "@utils/sanitize-html";
import { nowISODateString } from "@utils/date";
import { lazyModule } from "@utils/lazy-module";

const loadDbModule = /* @__PURE__ */ lazyModule(() => import("@src/databases/db"));

/** Admin-controlled locks — when true, users cannot override that preference */
export interface AdminLockedSettings {
  density?: boolean;
  variant?: boolean;
  reducedMotion?: boolean;
  highContrast?: boolean;
  layoutState?: boolean;
  themeId?: boolean;
}

/** Shape stored in Theme.config.adminTheme */
export interface StoredAdminTheme extends AdminThemeSettings {
  updatedAt?: string;
  presetSource?: string;
  /** Per-theme layout state (sidebar visibility, regions) persisted to DB */
  layoutState?: import("@components/ui/theme-context.svelte").LayoutState;
  /** Settings users are not allowed to override via personal preferences */
  lockedSettings?: AdminLockedSettings;
}

/** Lightweight theme summary for the selector UI */
export interface ThemeSummary {
  id: string;
  name: string;
  isActive: boolean;
  isDefault: boolean;
  density?: string;
  variant?: string;
  updatedAt?: string;
}

const ADMIN_THEME_KEY = "adminTheme";
const THEME_LIST_CACHE_TTL_MS = 60_000;
const THEME_LIST_CACHE_MAX_ENTRIES = 500;

interface CachedThemeEntry {
  id: string;
  name: string;
  adminTheme: StoredAdminTheme;
}

interface CachedThemeList {
  summaries: ThemeSummary[];
  byId: Map<string, CachedThemeEntry>;
  expiresAt: number;
  globalEpoch: number;
  tenantVersion: number;
}

const themeListCacheByDb = new WeakMap<object, Map<string, CachedThemeList>>();
const tenantInvalidationVersion = new Map<string, number>();
let globalThemeCacheEpoch = 0;

function getThemeListCacheForDb(db: object): Map<string, CachedThemeList> {
  let cache = themeListCacheByDb.get(db);
  if (!cache) {
    cache = new Map<string, CachedThemeList>();
    themeListCacheByDb.set(db, cache);
  }
  return cache;
}

function themeListCacheKey(tenantId?: string | null): string {
  return tenantId ? String(tenantId) : "global";
}

function invalidateThemeListCache(tenantId?: string | null): void {
  const key = themeListCacheKey(tenantId);
  if (
    tenantInvalidationVersion.size >= THEME_LIST_CACHE_MAX_ENTRIES &&
    !tenantInvalidationVersion.has(key)
  ) {
    const oldest = tenantInvalidationVersion.keys().next().value;
    if (oldest !== undefined) tenantInvalidationVersion.delete(oldest);
  }
  tenantInvalidationVersion.set(key, (tenantInvalidationVersion.get(key) ?? 0) + 1);
}

/** Clear all cached theme list summaries (for tests or global invalidation). */
export function clearThemeListCache(): void {
  globalThemeCacheEpoch++;
}

function stripScriptBlocks(str: string): string {
  if (!str.includes("<")) return str;
  let output = "";
  let inScript = false;
  let tagBuffer = "";
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === "<") tagBuffer = "<";
    else if (ch === ">") {
      tagBuffer += ">";
      const lower = tagBuffer.toLowerCase();
      if (lower.startsWith("<script")) inScript = true;
      else if (lower.startsWith("</script")) inScript = false;
      tagBuffer = "";
    } else if (tagBuffer) {
      if (tagBuffer.length < 15) tagBuffer += ch;
    } else if (!inScript) output += ch;
  }
  return output;
}

export function sanitizeCss(css: string): string {
  let cleaned = css;
  let prev: string;
  do {
    prev = cleaned;
    cleaned = cleaned
      .replace(/url\s*\([^)]*\)/gi, "url()")
      .replace(/expression\s*\(/gi, "/* blocked */")
      .replace(/javascript\s*:/gi, "/* blocked */")
      .replace(/vbscript\s*:/gi, "/* blocked */")
      .replace(/data\s*:\s*(?:image\/svg|text\/html)/gi, "/* blocked */")
      .replace(/behavior\s*:/gi, "/* blocked */")
      .replace(/@import/gi, "/* blocked */");
  } while (cleaned !== prev);
  if (cleaned.includes("<")) cleaned = stripHtml(stripScriptBlocks(cleaned));
  return cleaned;
}

function extractAdminTheme(theme: Theme): StoredAdminTheme | null {
  const raw = (theme.config as Record<string, unknown>)?.[ADMIN_THEME_KEY];
  if (!raw || typeof raw !== "object") return null;
  return raw as StoredAdminTheme;
}

function buildDefaults(name: string): StoredAdminTheme {
  return {
    id: "default",
    name,
    density: "cozy",
    variant: "bordered",
    accentMode: "default",
    role: "admin",
    themeName: "default",
    features: {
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
    },
    updatedAt: nowISODateString(),
  };
}

export class AdminThemeService {
  private static instance: AdminThemeService;

  public static getInstance(): AdminThemeService {
    if (!AdminThemeService.instance) {
      AdminThemeService.instance = new AdminThemeService();
    }
    return AdminThemeService.instance;
  }

  // ═══════════════════════════════════════════════
  //  Theme CRUD
  // ═══════════════════════════════════════════════

  /** Clear all cached theme list summaries */
  clearThemeListCache(): void {
    clearThemeListCache();
  }

  /** Load and L1-cache tenant themes (shared by listThemes and getThemeById). */
  private async loadTenantThemesCached(tenantId?: string | null): Promise<CachedThemeList | null> {
    const { getDb } = await loadDbModule();
    const db = getDb();
    if (!db) return null;

    const themeListCache = getThemeListCacheForDb(db);
    const cacheKey = themeListCacheKey(tenantId);
    const currentTenantVersion = tenantInvalidationVersion.get(cacheKey) ?? 0;
    const cached = themeListCache.get(cacheKey);
    if (cached) {
      if (
        cached.expiresAt > Date.now() &&
        cached.globalEpoch === globalThemeCacheEpoch &&
        cached.tenantVersion === currentTenantVersion
      ) {
        return cached;
      }
      themeListCache.delete(cacheKey);
    }

    const themes: Theme[] = await db.system.themes.getAllThemes({
      tenantId: tenantId as unknown as DatabaseId,
    });
    const summaries: ThemeSummary[] = [];
    const byId = new Map<string, CachedThemeEntry>();
    if (Array.isArray(themes)) {
      for (let i = 0; i < themes.length; i++) {
        const t = themes[i]!;
        const id = String(t._id);
        const admin = extractAdminTheme(t);
        summaries.push({
          id,
          name: t.name,
          isActive: t.isActive,
          isDefault: t.isDefault,
          density: admin?.density,
          variant: admin?.variant,
          updatedAt: admin?.updatedAt,
        });
        byId.set(id, {
          id,
          name: t.name,
          adminTheme: admin || buildDefaults(t.name),
        });
      }
    }

    if (themeListCache.size >= THEME_LIST_CACHE_MAX_ENTRIES) {
      const oldestKey = themeListCache.keys().next().value;
      if (oldestKey !== undefined) themeListCache.delete(oldestKey);
    }
    const entry: CachedThemeList = {
      summaries,
      byId,
      expiresAt: Date.now() + THEME_LIST_CACHE_TTL_MS,
      globalEpoch: globalThemeCacheEpoch,
      tenantVersion: currentTenantVersion,
    };
    themeListCache.set(cacheKey, entry);
    return entry;
  }

  /** List all themes with their admin config summaries */
  async listThemes(tenantId?: string | null): Promise<ThemeSummary[]> {
    const entry = await this.loadTenantThemesCached(tenantId);
    if (!entry) throw new Error("ThemeManager DB not available");
    return entry.summaries.map((s) => ({ ...s }));
  }

  /** Get a single theme's admin config by id (tenant-scoped, for per-user overrides). */
  async getThemeById(
    themeId: string,
    tenantId?: string | null,
  ): Promise<{ id: string; name: string; adminTheme: StoredAdminTheme } | null> {
    const entry = await this.loadTenantThemesCached(tenantId);
    if (!entry) return null;
    const match = entry.byId.get(themeId);
    if (!match) return null;
    return {
      id: match.id,
      name: match.name,
      adminTheme: { ...match.adminTheme },
    };
  }

  /** Get the active admin theme config (falls back to defaults) */
  async getAdminTheme(tenantId?: string | null): Promise<StoredAdminTheme | null> {
    const tm = ThemeManager.getInstance();
    try {
      const theme = await tm.getTheme(tenantId);
      if (!theme) return null;
      return extractAdminTheme(theme) || buildDefaults(theme.name);
    } catch (err) {
      logger.error("Failed to load admin theme:", err);
      return null;
    }
  }

  /** Save admin config to a specific theme (defaults to active theme) */
  async saveAdminTheme(
    settings: Partial<StoredAdminTheme>,
    tenantId?: string | null,
    themeId?: string,
  ): Promise<StoredAdminTheme> {
    const tm = ThemeManager.getInstance();
    const { getDb } = await loadDbModule();
    const db = getDb();
    if (!db) throw new Error("ThemeManager DB not available");

    // Determine target theme
    let theme: Theme;
    if (themeId) {
      const themes: Theme[] = await db.system.themes.getAllThemes({
        tenantId: tenantId as unknown as DatabaseId,
      });
      const found = themes.find((t) => String(t._id) === themeId);
      if (!found) throw new Error(`Theme ${themeId} not found`);
      theme = found;
    } else {
      theme = await tm.getTheme(tenantId);
    }

    if (!theme) throw new Error("No theme found");

    if (settings.customCss) {
      settings.customCss = sanitizeCss(settings.customCss);
    }

    const existing = extractAdminTheme(theme);
    const merged: StoredAdminTheme = {
      ...buildDefaults(theme.name),
      ...existing,
      ...settings,
      name: settings.name || existing?.name || theme.name,
      updatedAt: nowISODateString(),
    } as StoredAdminTheme;

    const updatedConfig = {
      ...(theme.config as Record<string, unknown>),
      [ADMIN_THEME_KEY]: merged,
    };

    await db.system.themes.update(theme._id, {
      config: updatedConfig,
      // Keep the `customCss` COLUMN in sync with `config.adminTheme.customCss`.
      // They feed different consumers — the column drives branded-login CSS via
      // `handle-user-preferences`, while the config value is what the admin layout
      // injects — and once they drift a stale palette can override `src/app.css`
      // forever (a file-sync that clears the config never touched the column).
      customCss: merged.customCss ?? null,
    } as any);
    await tm.refresh();

    if (settings.name && settings.name !== theme.name) {
      await db.system.themes.update(theme._id, { name: settings.name } as any);
      await tm.refresh();
    }

    invalidateThemeListCache(tenantId);
    logger.info("Admin theme saved", { themeId: String(theme._id), tenantId });
    return merged;
  }

  /** Create a new theme with admin settings */
  async createTheme(
    name: string,
    settings?: Partial<StoredAdminTheme>,
    tenantId?: string | null,
  ): Promise<ThemeSummary> {
    const tm = ThemeManager.getInstance();
    const { getDb } = await loadDbModule();
    const db = getDb();
    if (!db) throw new Error("ThemeManager DB not available");

    // 🛡️ XSS: sanitize admin-supplied CSS before persisting (mirrors saveAdminTheme).
    if (settings?.customCss) {
      settings.customCss = sanitizeCss(settings.customCss);
    }

    const adminConfig = {
      ...buildDefaults(name),
      ...settings,
      name,
      updatedAt: nowISODateString(),
    };

    const result = await db.system.themes.install({
      _id: generateUUID(),
      name,
      path: `/themes/${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
      isActive: false,
      isDefault: false,
      config: {
        assetsPath: "",
        tailwindConfigPath: "",
        [ADMIN_THEME_KEY]: adminConfig,
      },
      customCss: settings?.customCss,
    } as any);

    if (!result.success || !result.data) {
      throw new Error("Failed to create theme");
    }

    await tm.refresh();
    invalidateThemeListCache(tenantId);
    logger.info("Theme created", { name, tenantId });

    return {
      id: String(result.data._id),
      name,
      isActive: false,
      isDefault: false,
      density: adminConfig.density,
      variant: adminConfig.variant,
    };
  }

  /** Delete a theme (cannot delete the active/default theme) */
  async deleteTheme(themeId: string, tenantId?: string | null): Promise<void> {
    const tm = ThemeManager.getInstance();
    const { getDb } = await loadDbModule();
    const db = getDb();
    if (!db) throw new Error("ThemeManager DB not available");

    const themes: Theme[] = await db.system.themes.getAllThemes({
      tenantId: tenantId as unknown as DatabaseId,
    });
    const theme = themes.find((t) => String(t._id) === themeId);
    if (!theme) throw new Error("Theme not found");
    if (theme.isActive || theme.isDefault) {
      throw new Error("Cannot delete the active or default theme. Activate another theme first.");
    }

    await db.system.themes.uninstall(themeId as DatabaseId);
    await tm.refresh();
    invalidateThemeListCache(tenantId);
    logger.info("Theme deleted", { themeId, tenantId });
  }

  /** Activate a theme (deactivates others) */
  async activateTheme(themeId: string, tenantId?: string | null): Promise<StoredAdminTheme> {
    const tm = ThemeManager.getInstance();
    const { getDb } = await loadDbModule();
    const db = getDb();
    if (!db) throw new Error("ThemeManager DB not available");

    const themes: Theme[] = await db.system.themes.getAllThemes({
      tenantId: tenantId as unknown as DatabaseId,
    });
    const target = themes.find((t) => String(t._id) === themeId);
    if (!target) throw new Error("Theme not found");

    // Deactivate all, then activate target
    await db.system.themes.setDefault(themeId as DatabaseId);
    await tm.refresh();
    invalidateThemeListCache(tenantId);

    const admin = extractAdminTheme(target) || buildDefaults(target.name);
    logger.info("Theme activated", { themeId, name: target.name, tenantId });
    return admin;
  }

  /** Clone an existing theme */
  async cloneTheme(
    sourceId: string,
    newName: string,
    tenantId?: string | null,
  ): Promise<ThemeSummary> {
    const { getDb } = await loadDbModule();
    const db = getDb();
    if (!db) throw new Error("ThemeManager DB not available");

    const themes: Theme[] = await db.system.themes.getAllThemes({
      tenantId: tenantId as unknown as DatabaseId,
    });
    const source = themes.find((t) => String(t._id) === sourceId);
    if (!source) throw new Error("Source theme not found");

    const sourceAdmin = extractAdminTheme(source) || buildDefaults(source.name);

    const cloned = await this.createTheme(newName, { ...sourceAdmin, name: newName }, tenantId);
    invalidateThemeListCache(tenantId);
    return cloned;
  }

  // ═══════════════════════════════════════════════
  //  Presets
  // ═══════════════════════════════════════════════

  async importPreset(
    presetJson: string,
    tenantId?: string | null,
  ): Promise<{ theme: StoredAdminTheme; contrastWarnings: ContrastWarning[] }> {
    let preset: Record<string, unknown>;
    try {
      preset = JSON.parse(presetJson);
    } catch {
      throw new Error("Invalid JSON preset format.");
    }

    const mapped: Partial<StoredAdminTheme> = { presetSource: "imported" };

    if (preset.id && preset.density) {
      // Native SveltyCMS theme JSON — use directly.
      Object.assign(mapped, preset as Partial<StoredAdminTheme>);
    } else {
      // Shorthand palette / css / code payload → map to admin theme CSS.
      const presetMapped = mapPresetToAdminTheme(preset as ThemePreset);
      mapped.name = presetMapped.name;
      if (presetMapped.customCss) mapped.customCss = presetMapped.customCss;
    }

    const contrastWarnings = auditPresetJson(presetJson);
    const theme = await this.saveAdminTheme(mapped, tenantId);
    return { theme, contrastWarnings };
  }

  async resetToDefaults(tenantId?: string | null): Promise<StoredAdminTheme> {
    const reset = await this.saveAdminTheme(buildDefaults("Default"), tenantId);
    invalidateThemeListCache(tenantId);
    return reset;
  }
}

export const adminThemeService = AdminThemeService.getInstance();
