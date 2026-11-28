/**
 * @file src/services/intelligence/marketplace-client.ts
 * @description Catalog client for the SveltyCMS Marketplace API (marketplace.sveltycms.com).
 * Handles plugin/widget discovery, license verification and update checks.
 *
 * This module runs in the BROWSER as well (extensions UI), so it stays free of Node
 * builtins and the egress guard. Downloading and installing packages needs both —
 * that half lives in `marketplace-install.server.ts`.
 *
 * ### Features:
 * - Browse marketplace plugins/widgets with search and category filtering
 * - Fail-closed license verification (free, pro, enterprise tiers)
 * - Trusted download origin enforcement + scoped license headers
 * - Version checking and update notifications
 * - Offline-first: caches listings locally, works without marketplace connectivity
 */

import { logger } from "@utils/logger";

// ─── Types ────────────────────────────────────────────────────────────────

export type PluginType = "widget" | "plugin" | "theme" | "dashboard" | "preset" | "integration";

export type LicenseTier = "free" | "pro" | "enterprise";

export interface MarketplacePlugin {
  id: string;
  name: string;
  type: PluginType;
  description: string;
  author: string;
  version: string;
  license: LicenseTier;
  downloads: number;
  rating: number;
  icon?: string;
  tags: string[];
  requiresSveltyCMS: string; // min version
  installPath: string; // relative path e.g. "src/plugins/pagespeed"
  files: Record<string, string>; // filename → content
  updatedAt: string;
  /** SHA-256 hex of canonical file contents (sorted filenames). */
  checksum?: string;
  sha256?: string;
  downloadUrl?: string;
  checkoutUrl?: string;
  price?: number;
}

export interface MarketplaceSearchParams {
  query?: string;
  type?: PluginType;
  license?: LicenseTier;
  page?: number;
  limit?: number;
  sort?: "downloads" | "rating" | "updated" | "name";
}

export interface MarketplaceListResponse {
  plugins: MarketplacePlugin[];
  total: number;
  page: number;
  totalPages: number;
}

export interface LicenseCheckResponse {
  valid: boolean;
  tier: LicenseTier;
  expiresAt?: string;
  pluginId: string;
}

// ─── Client ───────────────────────────────────────────────────────────────

const MARKETPLACE_BASE = "https://marketplace.sveltycms.com/api";
const CACHE_TTL = 30 * 60 * 1000; // 30 minutes
const TEST_LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

let _listingsCache: MarketplacePlugin[] | null = null;
let _cacheTime = 0;

function readProcessEnv(): Record<string, string | undefined> | undefined {
  return typeof process !== "undefined" ? process.env : undefined;
}

function isMarketplaceTestMode(env = readProcessEnv()): boolean {
  if (!env) return false;
  return (
    env.TEST_MODE === "true" ||
    env.TEST_MODE === "1" ||
    env.PLAYWRIGHT_TEST === "true" ||
    env.PLAYWRIGHT_TEST === "1" ||
    env.VITEST === "true" ||
    env.NODE_ENV === "test"
  );
}

function parseAllowedHosts(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
}

function hostMatchesAllowlist(hostname: string, allowlist: readonly string[]): boolean {
  const normalized = hostname.toLowerCase();
  for (const rule of allowlist) {
    if (rule.startsWith("*.")) {
      const suffix = rule.slice(1); // ".example.com"
      if (normalized.endsWith(suffix) && normalized.length > suffix.length) {
        return true;
      }
    } else if (normalized === rule) {
      return true;
    }
  }
  return false;
}

class MarketplaceClient {
  private baseUrl: string;
  private baseOrigin: string;
  private licenseKey?: string;

  constructor(baseUrl = MARKETPLACE_BASE) {
    this.baseUrl = baseUrl;
    this.baseOrigin = new URL(baseUrl).origin;
  }

  /** Set license key for pro/enterprise plugin access. */
  setLicense(key: string): void {
    this.licenseKey = key;
  }

  /** Fetch plugin listings with optional caching. */
  async list(params: MarketplaceSearchParams = {}): Promise<MarketplaceListResponse> {
    if (_listingsCache && Date.now() - _cacheTime < CACHE_TTL && !params.query) {
      const filtered = this.filterCached(params);
      return {
        plugins: filtered,
        total: filtered.length,
        page: params.page || 1,
        totalPages: 1,
      };
    }

    const url = new URL(`${this.baseUrl}/packages`);
    if (params.query) url.searchParams.set("q", params.query);
    if (params.type) url.searchParams.set("type", params.type);
    if (params.license) url.searchParams.set("license", params.license);
    if (params.page) url.searchParams.set("page", String(params.page));
    if (params.limit) url.searchParams.set("limit", String(params.limit));
    if (params.sort) url.searchParams.set("sort", params.sort);

    try {
      const res = await fetch(url.toString(), {
        headers: this.authHeaders(),
        signal: AbortSignal.timeout(8000),
      });

      if (!res.ok) {
        logger.warn(`[Marketplace] List request failed: ${res.status}`);
        return this.fallbackResponse(params);
      }

      const data = await res.json();

      // Update cache
      if (!params.query && !params.type && !params.license) {
        _listingsCache = data.packages || data.plugins || (Array.isArray(data) ? data : []);
        _cacheTime = Date.now();
      }

      return this.normalizeResponse(data, params);
    } catch (err) {
      logger.warn("[Marketplace] Connection failed — serving cached/fallback", err);
      return this.fallbackResponse(params);
    }
  }

  /**
   * Absolute download URL for a package (an explicit `downloadUrl` wins).
   * Public so the server-side install path shares one URL rule.
   */
  downloadUrlFor(pkg: Pick<MarketplacePlugin, "id" | "downloadUrl">): string {
    return pkg.downloadUrl || `${this.baseUrl}/download/${encodeURIComponent(pkg.id)}`;
  }

  /**
   * Enforce that a remote package download URL targets a trusted origin:
   * - Exact origin match with the configured marketplace base URL (HTTPS, or loopback HTTP in test mode)
   * - Explicit HTTPS host match in `SVELTY_MARKETPLACE_ALLOWED_HOSTS`
   * - Loopback HTTP (`127.0.0.1` / `localhost` / `[::1]`) only in test mode
   */
  assertTrustedDownloadUrl(targetUrl: string, allowedHostsOverride?: string): URL {
    let parsed: URL;
    try {
      parsed = new URL(targetUrl);
    } catch {
      throw new Error(`[Security Violation] Invalid marketplace download URL: "${targetUrl}"`);
    }

    if (parsed.username || parsed.password) {
      throw new Error("[Security Violation] Marketplace download URL must not contain credentials");
    }

    const env = readProcessEnv();
    const testMode = isMarketplaceTestMode(env);

    if (parsed.protocol === "http:") {
      if (testMode && TEST_LOCAL_HOSTS.has(parsed.hostname.toLowerCase())) {
        return parsed;
      }
      throw new Error(
        `[Security Violation] Untrusted non-HTTPS marketplace download URL: "${parsed.origin}"`,
      );
    }

    if (parsed.protocol !== "https:") {
      throw new Error(
        `[Security Violation] Disallowed marketplace download protocol: "${parsed.protocol}"`,
      );
    }

    if (parsed.origin === this.baseOrigin) {
      return parsed;
    }

    const allowlist = parseAllowedHosts(
      allowedHostsOverride ?? env?.SVELTY_MARKETPLACE_ALLOWED_HOSTS,
    );
    if (allowlist.length > 0 && hostMatchesAllowlist(parsed.hostname, allowlist)) {
      return parsed;
    }

    throw new Error(
      `[Security Violation] Untrusted marketplace download origin "${parsed.origin}" (expected ${this.baseOrigin})`,
    );
  }

  /** Get package details by slug. */
  async getPackage(slug: string): Promise<MarketplacePlugin> {
    const res = await fetch(`${this.baseUrl}/packages/${encodeURIComponent(slug)}`, {
      headers: this.authHeaders(),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`Package not found: ${slug}`);
    return res.json();
  }

  /** Verify license via marketplace License API v1 (fail-closed when no key is set). */
  async checkLicense(pluginId: string): Promise<LicenseCheckResponse> {
    if (!this.licenseKey) {
      return { valid: false, tier: "free", pluginId };
    }

    const res = await fetch(`${this.baseUrl}/v1/license/verify`, {
      method: "POST",
      headers: {
        ...this.authHeaders(),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ pluginId, licenseKey: this.licenseKey }),
      signal: AbortSignal.timeout(5000),
    });

    if (!res.ok) {
      return { valid: false, tier: "free", pluginId };
    }

    return res.json();
  }

  /** Check for updates for installed plugins. */
  async checkUpdates(installed: { id: string; version: string }[]): Promise<MarketplacePlugin[]> {
    const res = await fetch(`${this.baseUrl}/plugins/updates`, {
      method: "POST",
      headers: {
        ...this.authHeaders(),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ plugins: installed }),
      signal: AbortSignal.timeout(8000),
    });

    if (!res.ok) return [];
    const data = await res.json();
    return data.updates || [];
  }

  /** Search plugins by text query. */
  async search(query: string, type?: PluginType): Promise<MarketplacePlugin[]> {
    const result = await this.list({ query, type, limit: 20 });
    return result.plugins;
  }

  // ─── Public plumbing (shared with the server-side install path) ────────

  /**
   * Headers for authenticated marketplace requests.
   * When `targetUrl` is supplied, `X-License-Key` is only attached if `targetUrl`
   * matches the configured marketplace origin — preventing credential leakage to
   * third-party download mirrors or CDNs.
   */
  public authHeaders(targetUrl?: string): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: "application/json",
      "X-SveltyCMS-Version": "2026.6",
    };
    if (this.licenseKey) {
      if (!targetUrl) {
        headers["X-License-Key"] = this.licenseKey;
      } else {
        try {
          if (new URL(targetUrl).origin === this.baseOrigin) {
            headers["X-License-Key"] = this.licenseKey;
          }
        } catch {
          // Malformed URL — omit license key
        }
      }
    }
    return headers;
  }

  private filterCached(params: MarketplaceSearchParams): MarketplacePlugin[] {
    if (!_listingsCache) return [];
    let results = _listingsCache;
    if (params.type) results = results.filter((p) => p.type === params.type);
    if (params.license) results = results.filter((p) => p.license === params.license);
    if (params.query) {
      const q = params.query.toLowerCase();
      results = results.filter(
        (p) => p.name.toLowerCase().includes(q) || p.description.toLowerCase().includes(q),
      );
    }
    return results;
  }

  private normalizeResponse(
    data: unknown,
    _params: MarketplaceSearchParams,
  ): MarketplaceListResponse {
    if (Array.isArray(data)) {
      return {
        plugins: data as MarketplacePlugin[],
        total: data.length,
        page: 1,
        totalPages: 1,
      };
    }
    const record = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
    const list = (
      Array.isArray(record.packages)
        ? record.packages
        : Array.isArray(record.plugins)
          ? record.plugins
          : []
    ) as MarketplacePlugin[];
    return {
      plugins: list,
      total: typeof record.total === "number" ? record.total : list.length,
      page: typeof record.page === "number" ? record.page : 1,
      totalPages: typeof record.totalPages === "number" ? record.totalPages : 1,
    };
  }

  private fallbackResponse(params: MarketplaceSearchParams): MarketplaceListResponse {
    return {
      plugins: this.filterCached(params),
      total: _listingsCache?.length || 0,
      page: 1,
      totalPages: 1,
    };
  }
}

// ─── Singleton ───────────────────────────────────────────────────────────

export const marketplace = new MarketplaceClient();

/**
 * Set the marketplace license key (for pro/enterprise plugins).
 */
export function setLicenseKey(key: string): void {
  marketplace.setLicense(key);
}
