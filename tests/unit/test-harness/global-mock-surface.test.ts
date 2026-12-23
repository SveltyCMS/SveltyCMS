/**
 * @file tests/unit/test-harness/global-mock-surface.test.ts
 * @description Guards the global module mocks installed by `tests/unit/setup.ts`.
 *
 * Features:
 * - Auto-discovers every `vi.mock("<specifier>", …)` in `tests/unit/setup.ts` and
 *   fails if a discovered mock is neither covered nor explicitly exempt/aliased
 * - Asserts each curated global mock is a superset of the real module's runtime exports
 * - Covers the pure `missingMockExports()` / `extractViMockSpecifiers()` helpers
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
 * service (DB + fs + timers at import) are deliberately excluded — they belong in
 * `SURFACE_EXEMPT` below when they appear as top-level `vi.mock` registrations.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  asSurface,
  extractViMockSpecifiers,
  missingMockExports,
  type ModuleSurface,
} from "@tests/helpers/mock-surface";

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

/**
 * Top-level `vi.mock` specifiers that are intentionally NOT surface-checked.
 *
 * Each reason must stay short and concrete. The auto-discovery guard fails when
 * `setup.ts` gains a `vi.mock` that is neither listed in `GLOBAL_MOCK_SURFACES`
 * nor here, so this table is the documented "we chose not to importActual it"
 * allowlist.
 */
const SURFACE_EXEMPT: Readonly<Record<string, string>> = {
  // Virtual SvelteKit modules have no real module to `importActual` in unit env.
  "$app/navigation": "virtual SvelteKit module — no real import to diff against",
  "$app/environment": "virtual SvelteKit module — no real import to diff against",
  "$app/env": "virtual SvelteKit module — no real import to diff against",
  "$app/state": "virtual SvelteKit module — no real import to diff against",
  "$app/server": "virtual SvelteKit module — no real import to diff against",
  "@sveltejs/kit": "SvelteKit entry module — server side effects, not importActual-safe",
  // Logger `.server` spelling — same singleton factory as `@utils/logger`; its
  // pure-helper surface is covered by the `@utils/logger` entry above.
  "@src/utils/logger.server": "logger `.server` alias — covered by the @utils/logger surface",
  // Settings service conditionally calls `importOriginal()` based on argv/env and
  // reads config at import; unsafe to `importActual` blindly in the unit env.
  "@src/services/core/settings-service":
    "heavy: conditional importOriginal + env/config reads at import",
};

/**
 * Alias pairs registered as separate top-level `vi.mock` calls. Each alias maps to
 * its canonical specifier, which must itself be covered or exempt. `@utils/logger`
 * and `@src/utils/logger` are deliberately NOT here: both spellings are covered as
 * independent `GLOBAL_MOCK_SURFACES` entries.
 */
const SURFACE_ALIASES: Readonly<Record<string, string>> = {
  "@src/stores/global-settings.svelte": "@src/stores/global-settings.svelte.ts",
  "@services/core/settings-service": "@src/services/core/settings-service",
};

const setupSource = readFileSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "setup.ts"),
  "utf8",
);

const coveredSpecifiers = new Set(GLOBAL_MOCK_SURFACES.map((surface) => surface.specifier));

/** True when a discovered specifier is accounted for by the surface table or allowlists. */
function isAccountedFor(specifier: string): boolean {
  if (coveredSpecifiers.has(specifier)) return true;
  if (specifier in SURFACE_EXEMPT) return true;
  const canonical = SURFACE_ALIASES[specifier];
  if (canonical && (coveredSpecifiers.has(canonical) || canonical in SURFACE_EXEMPT)) return true;
  return false;
}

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

  describe("extractViMockSpecifiers", () => {
    it("extracts literal vi.mock specifiers, deduped and sorted", () => {
      const source = [
        'vi.mock("@src/a", () => ({}));',
        'vi.mock("@utils/b", () => ({}));',
        'vi.mock("@src/a", () => ({}));',
        'vi.mock("@src/c", () => ({}));',
      ].join("\n");
      expect(extractViMockSpecifiers(source)).toEqual(["@src/a", "@src/c", "@utils/b"]);
    });

    it("supports single-quoted and backtick specifiers", () => {
      const source = [
        "vi.mock('@src/single', () => ({}));",
        "vi.mock(`@src/tick`, () => ({}));",
      ].join("\n");
      expect(extractViMockSpecifiers(source)).toEqual(["@src/single", "@src/tick"]);
    });

    it("ignores helper-based and variable-specifier registrations", () => {
      const source = [
        'moduleMock("@src/helper", () => ({}));',
        'mock.module("@src/resolved", factory);',
        "vitest.vi.doMock(somePath, factory);",
      ].join("\n");
      expect(extractViMockSpecifiers(source)).toEqual([]);
    });
  });

  it("every vi.mock specifier in setup.ts is covered, exempt, or aliased", () => {
    const discovered = extractViMockSpecifiers(setupSource);
    expect(discovered.length).toBeGreaterThan(0);

    const unaccounted = discovered.filter((specifier) => !isAccountedFor(specifier));
    expect(
      unaccounted,
      "setup.ts registers a vi.mock that is neither in GLOBAL_MOCK_SURFACES nor SURFACE_EXEMPT " +
        `nor SURFACE_ALIASES: ${unaccounted.join(", ")}`,
    ).toEqual([]);
  });

  it("keeps the exempt/alias allowlists honest (no stale entries)", () => {
    const discovered = new Set(extractViMockSpecifiers(setupSource));

    const staleExempt = Object.keys(SURFACE_EXEMPT).filter(
      (specifier) => !discovered.has(specifier),
    );
    expect(
      staleExempt,
      `stale SURFACE_EXEMPT entries (not vi.mock'd in setup.ts): ${staleExempt.join(", ")}`,
    ).toEqual([]);

    const staleAlias = Object.entries(SURFACE_ALIASES)
      .filter(([alias, canonical]) => !discovered.has(alias) || !isAccountedFor(canonical))
      .map(([alias]) => alias);
    expect(staleAlias, `stale SURFACE_ALIASES entries: ${staleAlias.join(", ")}`).toEqual([]);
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
