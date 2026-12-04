/**
 * @file tests/unit/test-harness/global-mock-surface.test.ts
 * @description Guards the global module mocks installed by `tests/unit/setup.ts`.
 *
 * Features:
 * - Asserts each curated global mock is a superset of the real module's runtime exports
 * - Covers the pure `missingMockExports()` helper with synthetic objects
 * - Verifies every `allowedMissing` entry is still accurate (no stale allowlist entries)
 *
 * ### Why a superset (not equality)
 * `setup.ts` registers module-level factories for the whole unit suite. When a real
 * module gains a named export that its factory omits, importers receive `undefined`
 * (or Vitest throws "No … export is defined on the mock") far away from this file —
 * 24 suites once failed with 500s because `getFastSetupCacheGeneration` was missing.
 * The mock must therefore expose *at least* the real surface; extra mock-only keys
 * (spies, `default` shims) are fine, which is why equality would be wrong.
 *
 * ### Adding a module
 * Append an entry to `GLOBAL_MOCK_SURFACES` with a static `import()` for the mocked
 * module and `vi.importActual` for the real one. Only add modules whose real import
 * is safe in the unit environment: no DB/network/top-level I/O and no SvelteKit-only
 * side effects. Heavy modules (`@src/databases/db`, settings-service, cache-service),
 * virtual `$app/*` modules, the filesystem-scanning widget scanner, and the audit
 * service (DB + fs + timers at import) are deliberately excluded.
 */
import { describe, expect, it, vi } from "vitest";

/** Runtime export surface — module namespace objects reduced to a string-keyed record. */
type ModuleSurface = Record<string, unknown>;

/**
 * Returns the real export names the mock does not provide, sorted for stable output.
 *
 * `allowedMissing` must list only exports whose omission is deliberate (or a
 * documented known gap). `default` is NOT ignored implicitly: pass it explicitly
 * when the real module has a default export and the mock intentionally drops it.
 */
export function missingMockExports(
  actual: ModuleSurface,
  mocked: ModuleSurface,
  allowedMissing: readonly string[] = [],
): string[] {
  const allowed = new Set(allowedMissing);
  return Object.keys(actual)
    .filter((key) => !allowed.has(key) && !Object.prototype.hasOwnProperty.call(mocked, key))
    .sort();
}

interface GlobalMockSurfaceCheck {
  readonly specifier: string;
  readonly loadMocked: () => Promise<ModuleSurface>;
  readonly loadActual: () => Promise<ModuleSurface>;
  /**
   * Real exports the global mock may omit. For the logger aliases this is
   * deliberate: the factory exposes only the `logger` singleton (stable spies),
   * and the pure helpers are exercised through `vi.importActual` in
   * `tests/unit/utils/logger.test.ts`. Any other entry is a known gap and the
   * stale guard below forces its removal once `setup.ts` is updated.
   */
  readonly allowedMissing?: readonly string[];
}

/** Module namespace objects are plain objects; widen them for the generic helper. */
const asSurface = (moduleExports: object): ModuleSurface => moduleExports as ModuleSurface;

const GLOBAL_MOCK_SURFACES: readonly GlobalMockSurfaceCheck[] = [
  // Known failure (2026-12): the factory omitted `getFastSetupCacheGeneration`,
  // so importers received `undefined`. Both alias spellings are registered in setup.ts.
  {
    specifier: "@utils/server/setup-check",
    loadMocked: async () => asSurface(await import("@utils/server/setup-check")),
    loadActual: async () =>
      asSurface(
        await vi.importActual<typeof import("@utils/server/setup-check")>(
          "@utils/server/setup-check",
        ),
      ),
  },
  {
    specifier: "@src/utils/server/setup-check",
    loadMocked: async () => asSurface(await import("@src/utils/server/setup-check")),
    loadActual: async () =>
      asSurface(
        await vi.importActual<typeof import("@src/utils/server/setup-check")>(
          "@src/utils/server/setup-check",
        ),
      ),
  },
  // Pure enum module — no imports, safe to load for real.
  {
    specifier: "@src/databases/cache/types",
    loadMocked: async () => asSurface(await import("@src/databases/cache/types")),
    loadActual: async () =>
      asSurface(
        await vi.importActual<typeof import("@src/databases/cache/types")>(
          "@src/databases/cache/types",
        ),
      ),
  },
  // Logger aliases. The real module also exports the pure helpers below; the
  // global factory intentionally narrows to the singleton (see interface docs).
  {
    specifier: "@utils/logger",
    allowedMissing: ["mask", "registerLogSinkHook", "resolveLogConfig"],
    loadMocked: async () => asSurface(await import("@utils/logger")),
    loadActual: async () =>
      asSurface(await vi.importActual<typeof import("@utils/logger")>("@utils/logger")),
  },
  {
    specifier: "@src/utils/logger",
    allowedMissing: ["mask", "registerLogSinkHook", "resolveLogConfig"],
    loadMocked: async () => asSurface(await import("@src/utils/logger")),
    loadActual: async () =>
      asSurface(await vi.importActual<typeof import("@src/utils/logger")>("@src/utils/logger")),
  },
  // Pure singleton (imports the logger + type-only helpers), safe to load for real.
  {
    specifier: "@src/services/background/automation/event-bus",
    loadMocked: async () =>
      asSurface(await import("@src/services/background/automation/event-bus")),
    loadActual: async () =>
      asSurface(
        await vi.importActual<typeof import("@src/services/background/automation/event-bus")>(
          "@src/services/background/automation/event-bus",
        ),
      ),
  },
  // Public-env store. `importActual` is safe (no I/O) but costs ~200 ms once;
  // the factory previously omitted `stopListening`, which importers call on teardown.
  {
    specifier: "@src/stores/global-settings.svelte.ts",
    loadMocked: async () => asSurface(await import("@src/stores/global-settings.svelte.ts")),
    loadActual: async () =>
      asSurface(
        await vi.importActual<typeof import("@src/stores/global-settings.svelte.ts")>(
          "@src/stores/global-settings.svelte.ts",
        ),
      ),
  },
];

describe("global mock surface guard", () => {
  describe("missingMockExports", () => {
    it("returns no gaps when the mock is a superset", () => {
      expect(missingMockExports({ alpha: 1, beta: 2 }, { alpha: 1, beta: 2, extraSpy: 3 })).toEqual(
        [],
      );
    });

    it("names every missing export in stable sorted order", () => {
      expect(missingMockExports({ zeta: 1, alpha: 2, beta: 3 }, { beta: 3 })).toEqual([
        "alpha",
        "zeta",
      ]);
    });

    it("ignores only explicitly allowed omissions", () => {
      expect(missingMockExports({ alpha: 1, beta: 2 }, { beta: 2 }, ["alpha"])).toEqual([]);
      // `default` is not ignored implicitly — it must be listed when intentional.
      expect(missingMockExports({ alpha: 1, default: 1 }, {}, ["alpha"])).toEqual(["default"]);
    });
  });

  it.each(GLOBAL_MOCK_SURFACES)(
    "$specifier mock covers the real export surface",
    async (surface) => {
      const [mocked, actual] = await Promise.all([surface.loadMocked(), surface.loadActual()]);
      const missing = missingMockExports(actual, mocked, surface.allowedMissing);

      expect(
        missing,
        `${surface.specifier}: global mock in tests/unit/setup.ts is missing export(s): ` +
          `${missing.join(", ")}`,
      ).toEqual([]);

      // Keep the allowlist honest: an entry is stale once the real module drops the
      // export or the mock starts providing it.
      const stale = (surface.allowedMissing ?? []).filter(
        (key) =>
          !Object.prototype.hasOwnProperty.call(actual, key) ||
          Object.prototype.hasOwnProperty.call(mocked, key),
      );
      expect(
        stale,
        `${surface.specifier}: remove stale allowedMissing entr(y/ies): ${stale.join(", ")}`,
      ).toEqual([]);
    },
  );

  it("CacheCategory mock mirrors every enum member", async () => {
    const mocked = (await import("@src/databases/cache/types")) as {
      CacheCategory: Record<string, string>;
    };
    const actual = (await vi.importActual<typeof import("@src/databases/cache/types")>(
      "@src/databases/cache/types",
    )) as { CacheCategory: Record<string, string> };

    expect({ ...mocked.CacheCategory }).toEqual({ ...actual.CacheCategory });
  });
});
