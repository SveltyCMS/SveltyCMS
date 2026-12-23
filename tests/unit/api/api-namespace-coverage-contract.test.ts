/**
 * @file tests/unit/api/api-namespace-coverage-contract.test.ts
 * @description Contract that every canonical `API_ROUTE_TABLE` namespace and alias
 * has a concrete HTTP probe entry in the integration coverage manifest, and that
 * the manifest has no stale keys or drifted dispatcher bindings.
 *
 * ### Features:
 * - Derives the expected key set from `API_ROUTE_TABLE` (canonical + aliases)
 * - Fails on a new namespace without HTTP coverage
 * - Fails on stale manifest keys, handler/fn drift, or missing unauth probes
 */

import { describe, expect, it } from "vitest";
import { API_ROUTE_TABLE, buildNamespaceConfig } from "@src/routes/api/[...path]/route-table";
import { API_NAMESPACE_COVERAGE } from "../../integration/api/api-namespace-coverage.manifest";

function expectedKeys(): string[] {
  const keys: string[] = [];
  for (const [namespace, entry] of Object.entries(API_ROUTE_TABLE)) {
    keys.push(namespace);
    for (const alias of entry.aliases ?? []) keys.push(alias);
  }
  return keys.sort();
}

describe("API namespace HTTP coverage manifest contract", () => {
  const routeKeys = expectedKeys();
  const manifestKeys = Object.keys(API_NAMESPACE_COVERAGE).sort();

  it("covers every canonical API_ROUTE_TABLE key and alias", () => {
    const missing = routeKeys.filter((key) => !(key in API_NAMESPACE_COVERAGE));
    expect(
      missing,
      `Add a coverage entry in api-namespace-coverage.manifest.ts for: ${missing.join(", ")}`,
    ).toEqual([]);
  });

  it("has no stale manifest entries outside API_ROUTE_TABLE", () => {
    const known = new Set(routeKeys);
    const stale = manifestKeys.filter((key) => !known.has(key));
    expect(stale, `Remove stale manifest entries: ${stale.join(", ")}`).toEqual([]);
  });

  it("pins the exact dispatcher binding for every covered key", () => {
    const bindings = buildNamespaceConfig(API_ROUTE_TABLE);
    const mismatches: string[] = [];
    for (const key of routeKeys) {
      const expected = bindings[key] ?? null;
      const actual = API_NAMESPACE_COVERAGE[key]?.dispatch ?? null;
      if (JSON.stringify(expected) !== JSON.stringify(actual)) {
        mismatches.push(
          `${key}: expected ${JSON.stringify(expected)} but manifest has ${JSON.stringify(actual)}`,
        );
      }
    }
    expect(mismatches).toEqual([]);
  });

  it("gives every key at least one unauth probe plus an exact-status probe", () => {
    const problems: string[] = [];
    for (const key of routeKeys) {
      const entry = API_NAMESPACE_COVERAGE[key];
      if (!entry || entry.probes.length === 0) {
        problems.push(`${key}: no probes`);
        continue;
      }
      if (!entry.probes.some((probe) => probe.auth === "none")) {
        problems.push(`${key}: no unauthenticated probe`);
      }
      for (const probe of entry.probes) {
        if (!Number.isInteger(probe.expect.status)) {
          problems.push(`${key}: probe "${probe.name}" has non-integer status`);
        }
        const prefix = `/api/${key}`;
        const inNamespace =
          probe.path === prefix ||
          probe.path.startsWith(`${prefix}/`) ||
          probe.path.startsWith(`${prefix}?`);
        if (!inNamespace) {
          problems.push(`${key}: probe path "${probe.path}" is outside ${prefix}`);
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it("uses unique probe names inside each namespace entry", () => {
    const duplicates: string[] = [];
    for (const [key, entry] of Object.entries(API_NAMESPACE_COVERAGE)) {
      const names = entry.probes.map((probe) => probe.name);
      if (new Set(names).size !== names.length) duplicates.push(key);
    }
    expect(duplicates).toEqual([]);
  });
});
