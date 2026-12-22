/**
 * @file tests/unit/security/entitlement-registry.test.ts
 * @description Drift and behavior tests for the central license entitlement registry.
 *
 * Features:
 * - Every `DASHBOARD_ENDPOINT_LICENSE` widget id is registered as `dashboard`
 * - Every literal `checkExtensionLicense`/`checkEntitlement`/`requireEntitlement`
 *   call under `src/` TypeScript files is registered with its `type:id` key
 * - Registry lookup helpers, entitlement semantics, and 403/LICENSE_REQUIRED guard
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@src/utils/license-manager", () => ({
  checkExtensionLicense: vi.fn(),
}));

import { checkExtensionLicense } from "@src/utils/license-manager";
import { AppError } from "@utils/error-handling";
import {
  EXTENSION_ENTITLEMENTS,
  checkEntitlement,
  getEntitlement,
  getEntitlementKey,
  isEntitled,
  isEntitlementRegistered,
  requireEntitlement,
  type ExtensionType,
} from "@src/utils/entitlement-registry";
import { DASHBOARD_ENDPOINT_LICENSE } from "../../../src/routes/api/[...path]/handlers/dashboard";

const mockedCheck = vi.mocked(checkExtensionLicense);

const PROJECT_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const SRC_DIR = join(PROJECT_ROOT, "src");
const EXCLUDED_DIRS = new Set(["__tests__", "generated", "node_modules", "paraglide", "tests"]);

interface LicenseCallSite {
  file: string;
  type: ExtensionType;
  id: string;
}

function collectTsFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!EXCLUDED_DIRS.has(entry.name)) files.push(...collectTsFiles(join(dir, entry.name)));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      files.push(join(dir, entry.name));
    }
  }
  return files;
}

function scanLiteralLicenseCallSites(): LicenseCallSite[] {
  const pattern =
    /\b(?:checkExtensionLicense|checkEntitlement|requireEntitlement)\s*\(\s*(["'])(widget|plugin|theme|dashboard)\1\s*,\s*(["'])([^"'\n]+)\3/g;
  const sites: LicenseCallSite[] = [];
  for (const file of collectTsFiles(SRC_DIR)) {
    const content = readFileSync(file, "utf8");
    for (const match of content.matchAll(pattern)) {
      sites.push({
        file: relative(PROJECT_ROOT, file).replaceAll("\\", "/"),
        type: match[2] as ExtensionType,
        id: match[4],
      });
    }
  }
  return sites;
}

describe("entitlement registry catalog", () => {
  it("contains no duplicate type:id keys", () => {
    const keys = EXTENSION_ENTITLEMENTS.map((entry) => getEntitlementKey(entry.type, entry.id));
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("resolves registered entries and rejects unknown ids", () => {
    expect(getEntitlementKey("plugin", "pagespeed")).toBe("plugin:pagespeed");
    expect(getEntitlement("plugin", "pagespeed")).toMatchObject({
      type: "plugin",
      id: "pagespeed",
    });
    expect(getEntitlement("plugin", "not-an-extension")).toBeUndefined();
    expect(isEntitlementRegistered("widget", "seo")).toBe(true);
    expect(isEntitlementRegistered("dashboard", "audit-log")).toBe(true);
    expect(isEntitlementRegistered("widget", "not-an-extension")).toBe(false);
  });

  it("registers every dashboard endpoint widget id as a dashboard entitlement", () => {
    const dashboardIds = Object.values(DASHBOARD_ENDPOINT_LICENSE);
    expect(dashboardIds.length).toBeGreaterThan(0);
    const unregistered = dashboardIds.filter((id) => !isEntitlementRegistered("dashboard", id));
    expect(unregistered).toEqual([]);
  });

  it("registers every literal license/entitlement call found in src/**/*.ts", () => {
    const callSites = scanLiteralLicenseCallSites();
    expect(callSites.length).toBeGreaterThan(0);
    const missing = callSites.filter((site) => !isEntitlementRegistered(site.type, site.id));
    expect(missing).toEqual([]);
  });
});

describe("isEntitled", () => {
  it("treats an active trial as entitled", () => {
    expect(isEntitled({ active: true, hasLicense: false })).toBe(true);
  });

  it("treats an active paid license as entitled", () => {
    expect(isEntitled({ active: true, hasLicense: true })).toBe(true);
  });

  it("treats hasLicense alone as entitled", () => {
    expect(isEntitled({ active: false, hasLicense: true })).toBe(true);
  });

  it("treats neither an active status nor a license as not entitled", () => {
    expect(isEntitled({ active: false, hasLicense: false })).toBe(false);
    expect(isEntitled(null)).toBe(false);
    expect(isEntitled(undefined)).toBe(false);
  });
});

describe("checkEntitlement", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedCheck.mockReset();
  });

  it("wraps checkExtensionLicense and reports the entitlement decision", async () => {
    const status = { active: true, daysRemaining: 7, hasLicense: false };
    mockedCheck.mockResolvedValue(status);

    await expect(checkEntitlement("plugin", "pagespeed")).resolves.toEqual({
      status,
      entitled: true,
    });
    expect(mockedCheck).toHaveBeenCalledWith("plugin", "pagespeed");
  });

  it("reports not entitled when the returned status is inactive", async () => {
    const status = { active: false, daysRemaining: 0, hasLicense: false };
    mockedCheck.mockResolvedValue(status);

    await expect(checkEntitlement("widget", "seo")).resolves.toEqual({
      status,
      entitled: false,
    });
  });
});

describe("requireEntitlement", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedCheck.mockReset();
  });

  it("raises 403 LICENSE_REQUIRED when not entitled", async () => {
    mockedCheck.mockResolvedValue({ active: false, daysRemaining: 0, hasLicense: false });

    await expect(requireEntitlement("plugin", "pagespeed")).rejects.toMatchObject({
      status: 403,
      code: "LICENSE_REQUIRED",
    });
  });

  it("uses the provided denial message", async () => {
    mockedCheck.mockResolvedValue({ active: false, daysRemaining: 0, hasLicense: false });

    await expect(
      requireEntitlement("dashboard", "security", 'The "security" widget requires a license'),
    ).rejects.toMatchObject({
      status: 403,
      code: "LICENSE_REQUIRED",
      message: 'The "security" widget requires a license',
    });
  });

  it("resolves with the license status when entitled", async () => {
    const status = { active: true, daysRemaining: null, hasLicense: true };
    mockedCheck.mockResolvedValue(status);

    await expect(requireEntitlement("plugin", "stripe")).resolves.toEqual(status);
  });

  it("rethrows AppError failures from the license manager unchanged", async () => {
    const failure = new AppError("marketplace rejected token", 503, "INTERNAL_ERROR");
    mockedCheck.mockRejectedValue(failure);

    await expect(requireEntitlement("plugin", "webmcp")).rejects.toBe(failure);
  });

  it("raises 403 LICENSE_REQUIRED when the license check fails unexpectedly", async () => {
    mockedCheck.mockRejectedValue(new Error("unexpected license manager failure"));

    await expect(requireEntitlement("plugin", "webmcp")).rejects.toMatchObject({
      status: 403,
      code: "LICENSE_REQUIRED",
    });
  });
});
