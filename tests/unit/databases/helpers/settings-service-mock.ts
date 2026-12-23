/**
 * @file tests/unit/databases/helpers/settings-service-mock.ts
 * @description Shared complete settings-service mock surface for databases unit files.
 *
 * Incomplete settings factories leak into sibling suites under the shared test
 * setup (magic-link, cache-service). One parameterized factory keeps the export
 * surface complete and prevents the two files from drifting apart.
 *
 * ### Features:
 * - full settings-service export surface (sync/async getters, cache lifecycle)
 * - cache-service private-setting preset (`MULTI_TENANT`/`CACHE_TTL_*`/`USE_REDIS`)
 */

import { vi } from "vitest";

export type PrivateSettingSync = (key: string) => unknown;

/** Private-setting lookup used by the CacheService whitebox suites. */
export function cacheSettingsPrivate(key: string): unknown {
  if (key === "MULTI_TENANT") return false;
  if (key.startsWith("CACHE_TTL_")) return 300;
  if (key === "USE_REDIS") return false;
  return null;
}

/** Complete settings-service module mock; defaults to magic-link's `false` lookup. */
export function createSettingsServiceMock(getPrivateSettingSync: PrivateSettingSync = () => false) {
  return {
    getPrivateSettingSync: vi.fn(getPrivateSettingSync),
    getPublicSettingSync: vi.fn((key: string) =>
      key === "SITE_NAME" ? "SveltyCMS Test" : undefined,
    ),
    getPrivateSetting: vi.fn(async () => null),
    getPublicSetting: vi.fn(async () => null),
    loadSettingsCache: vi.fn(async () => ({ loaded: true, private: {}, public: {} })),
    invalidateSettingsCache: vi.fn(async () => {}),
    isCacheLoaded: vi.fn(() => true),
    getAllSettings: vi.fn(async () => ({ public: {}, private: {} })),
  };
}
