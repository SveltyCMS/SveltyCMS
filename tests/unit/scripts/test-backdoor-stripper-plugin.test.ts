/**
 * @file tests/unit/scripts/test-backdoor-stripper-plugin.test.ts
 * @description Build-time stripping of the testing handler and the tenant-header override.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  shouldStripTestModules,
  TENANT_HEADER_NOOP_ID,
  TENANT_HEADER_STRIPPED_MARKER,
  TEST_NOOP_ID,
  testBackdoorStripperPlugin,
} from "../../../scripts/security/test-backdoor-stripper-plugin";

type ResolveHook = (
  id: string,
  importer: string | undefined,
  options: { ssr?: boolean },
) => unknown;
type LoadHook = (id: string) => unknown;

function hooks() {
  const plugin = testBackdoorStripperPlugin();
  return {
    resolveId: plugin.resolveId as unknown as ResolveHook,
    load: plugin.load as unknown as LoadHook,
  };
}

describe("testBackdoorStripperPlugin", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("strips the tenant-header boundary module in production builds", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("TEST_MODE", "");
    vi.stubEnv("COMPILE_ALL_ADAPTERS", "");
    expect(shouldStripTestModules()).toBe(true);

    const { resolveId, load } = hooks();
    expect(resolveId("../utils/tenant-header-override.server", undefined, { ssr: true })).toBe(
      TENANT_HEADER_NOOP_ID,
    );
    const stub = load(TENANT_HEADER_NOOP_ID) as { code: string };
    expect(stub.code).toContain("readTenantHeaderOverride=noop");
    expect(stub.code).toContain("readTestBypassTenantHeader=noop");
    expect(stub.code).toContain("readRawTestTenantHeader=noop");
    expect(stub.code).toContain(TENANT_HEADER_STRIPPED_MARKER);
  });

  it("keeps the boundary module in dev builds", () => {
    vi.stubEnv("NODE_ENV", "development");
    const { resolveId } = hooks();
    expect(
      resolveId("../utils/tenant-header-override.server", undefined, { ssr: true }),
    ).toBeNull();
  });

  it("keeps the boundary module in TEST_MODE and COMPILE_ALL_ADAPTERS harness builds", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("TEST_MODE", "true");
    expect(hooks().resolveId("../utils/tenant-header-override.server", undefined, {})).toBeNull();

    vi.stubEnv("TEST_MODE", "");
    vi.stubEnv("COMPILE_ALL_ADAPTERS", "true");
    expect(hooks().resolveId("../utils/tenant-header-override.server", undefined, {})).toBeNull();
  });

  it("still strips the testing handler and the test-isolation hook in production", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("TEST_MODE", "");
    vi.stubEnv("COMPILE_ALL_ADAPTERS", "");
    const { resolveId, load } = hooks();
    expect(resolveId("../../handlers/testing.ts", undefined, { ssr: true })).toBe(TEST_NOOP_ID);
    expect(resolveId("../src/hooks/handle-test-isolation.ts", undefined, {})).toBe(TEST_NOOP_ID);
    const stub = load(TEST_NOOP_ID) as { code: string };
    expect(stub.code).toContain("SVELTY_TEST_BACKDOOR_STRIPPED");
  });

  it("leaves unrelated modules and bare specifiers untouched", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("TEST_MODE", "");
    vi.stubEnv("COMPILE_ALL_ADAPTERS", "");
    const { resolveId } = hooks();
    expect(resolveId("some-package", undefined, {})).toBeNull();
    expect(resolveId("../utils/logger.ts", undefined, {})).toBeNull();
  });
});
