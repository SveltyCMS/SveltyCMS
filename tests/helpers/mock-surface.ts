/**
 * @file tests/helpers/mock-surface.ts
 * @description Shared helpers for guarding global module mocks against drift.
 *
 * Features:
 * - `ModuleSurface` type + `asSurface()` widening helper for module namespaces
 * - `missingMockExports()` — names the real exports a global mock omits
 * - `extractViMockSpecifiers()` — statically discovers `vi.mock("<specifier>", …)`
 *   registrations from source text so the guard can account for every mock in
 *   `tests/unit/setup.ts` without importing (and re-running) that file
 */

/** Runtime export surface — module namespace objects reduced to a string-keyed record. */
export type ModuleSurface = Record<string, unknown>;

/** Module namespace objects are plain objects; widen them for the generic helper. */
export const asSurface = (moduleExports: object): ModuleSurface => moduleExports as ModuleSurface;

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

/**
 * Extracts the module specifiers from literal `vi.mock("<specifier>", …)` calls in
 * source text. Deduplicated and sorted for stable, deterministic output.
 *
 * Deliberately ignores `moduleMock(...)` / `mock.module(...)` / `vi.doMock(...)`
 * registrations: those use a helper or a resolved-path variable (not a string
 * literal specifier) and are the concern of the heavier-service allowlist, not
 * this top-level `vi.mock` surface guard.
 */
export function extractViMockSpecifiers(source: string): string[] {
  const found = new Set<string>();
  const re = /\bvi\.mock\(\s*["'`]([^"'`]+)["'`]/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(source)) !== null) {
    found.add(match[1]);
  }
  return [...found].sort();
}
