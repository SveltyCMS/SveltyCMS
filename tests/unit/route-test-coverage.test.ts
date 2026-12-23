/**
 * @file tests/unit/route-test-coverage.test.ts
 * @description Enforces the page route → test coverage manifest in CI.
 *
 * This is the gate that answers "does every page route under `src/routes`
 * (admin `(app)`, auth `login`/`setup`, public `(site)`, `share`) have a test
 * at some layer, and do classified entries assert their access contract?". It
 * fails on untracked routes, stale manifest entries, missing or empty covering
 * test files, unclassified non-admin routes, and missing guard assertions.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  APP_ROUTE_COVERAGE,
  enumerateAppRouteGroups,
  enumerateNonAppPageRoutes,
  enumeratePageRoutes,
  verifyAppRouteCoverage,
  type AppRouteCoverageEntry,
} from "../route-test-coverage";

const PROJECT_ROOT = resolve(import.meta.dirname, "../..");

function withTempProject(files: Record<string, string>, run: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "route-coverage-"));
  try {
    for (const [relativePath, content] of Object.entries(files)) {
      const absolutePath = join(root, relativePath);
      mkdirSync(dirname(absolutePath), { recursive: true });
      writeFileSync(absolutePath, content, "utf-8");
    }
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function gapTypesFor(
  files: Record<string, string>,
  manifest: readonly AppRouteCoverageEntry[],
): string[] {
  let types: string[] = [];
  withTempProject(files, (root) => {
    types = verifyAppRouteCoverage({ projectRoot: root, manifest }).gaps.map((gap) => gap.type);
  });
  return types;
}

describe("page route → test coverage gate", () => {
  it("discovers admin and non-admin page routes from disk", () => {
    const routes = enumerateAppRouteGroups(PROJECT_ROOT);
    expect(routes.length).toBeGreaterThan(0);
    expect(routes).toContain("dashboard");
    expect(routes).toContain("user");
    expect(routes).toContain("config/system-settings");
    expect(routes).not.toContain("login");

    const nonAppRoutes = enumerateNonAppPageRoutes(PROJECT_ROOT);
    expect(nonAppRoutes).toContain("(site)");
    expect(nonAppRoutes).toContain("(site)/shop");
    expect(nonAppRoutes).toContain("login");
    expect(nonAppRoutes).toContain("login/oauth");
    expect(nonAppRoutes).toContain("setup");
    expect(nonAppRoutes).toContain("share/[token]");
    expect(nonAppRoutes).not.toContain("dashboard");

    const allRoutes = enumeratePageRoutes(PROJECT_ROOT);
    expect(allRoutes.length).toBe(routes.length + nonAppRoutes.length);
    expect(new Set(allRoutes).size).toBe(allRoutes.length);
  });

  it("has no duplicate manifest entries", () => {
    const keys = APP_ROUTE_COVERAGE.map((e) => e.route);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("classifies every non-admin route with an access contract", () => {
    const appRoutes = new Set(enumerateAppRouteGroups(PROJECT_ROOT));
    const nonAppRoutes = enumerateNonAppPageRoutes(PROJECT_ROOT);

    for (const route of nonAppRoutes) {
      const entry = APP_ROUTE_COVERAGE.find((candidate) => candidate.route === route);
      expect(entry, `missing manifest row for ${route}`).toBeDefined();
      expect(entry?.access, `missing access contract for ${route}`).toBeDefined();
    }
    for (const entry of APP_ROUTE_COVERAGE) {
      if (!appRoutes.has(entry.route)) {
        expect(["auth-guarded", "public"]).toContain(entry.access);
      }
    }
  });

  it("passes full coverage verification (inventory + file parity + assertions)", () => {
    const result = verifyAppRouteCoverage({ projectRoot: PROJECT_ROOT });
    if (!result.passed) {
      // Surface every gap at once so a failing CI run is self-explanatory.
      const detail = result.gaps
        .map((g) => `  [${g.type}] ${g.route}${g.filePath ? ` → ${g.filePath}` : ""}`)
        .join("\n");
      expect(result.gaps, `route coverage gaps:\n${detail}`).toEqual([]);
    }
    expect(result.passed).toBe(true);
    expect(result.totalRoutes).toBeGreaterThan(32);
  });

  it("reports untracked non-admin page routes", () => {
    const types = gapTypesFor(
      {
        "src/routes/(site)/cart/+page.server.ts": "export const load = () => ({});",
        "tests/unit/cart.test.ts": 'it("renders", () => { expect(true).toBe(true); });',
      },
      [],
    );
    expect(types).toContain("untracked-route");
  });

  it("requires an access classification for non-admin routes", () => {
    const types = gapTypesFor(
      {
        "src/routes/(site)/shop/+page.server.ts": "export const load = () => ({});",
        "tests/unit/shop.test.ts": 'it("renders", () => { expect(true).toBe(true); });',
      },
      [{ route: "(site)/shop", testFiles: ["tests/unit/shop.test.ts"] }],
    );
    expect(types).toEqual(["missing-access-classification"]);
  });

  it("reports a missing guard assertion for an auth-guarded route", () => {
    const types = gapTypesFor(
      {
        "src/routes/login/+page.server.ts": "export const load = () => ({});",
        "tests/unit/login.test.ts": 'it("renders", () => { expect(true).toBe(true); });',
      },
      [{ route: "login", access: "auth-guarded", testFiles: ["tests/unit/login.test.ts"] }],
    );
    expect(types).toEqual(["missing-assertion"]);
  });

  it("accepts a public route whose test asserts an allowed path", () => {
    const types = gapTypesFor(
      {
        "src/routes/(site)/shop/+page.server.ts": "export const load = () => ({});",
        "tests/unit/shop.test.ts":
          'it("renders the catalogue", async () => { const data = await load(event); expect(data).toMatchObject({ enabled: true }); });',
      },
      [{ route: "(site)/shop", access: "public", testFiles: ["tests/unit/shop.test.ts"] }],
    );
    expect(types).toEqual([]);
  });

  it("accepts an auth-guarded route whose test asserts a redirect or 403", () => {
    const redirectTypes = gapTypesFor(
      {
        "src/routes/(site)/account/orders/+page.server.ts": "export const load = () => ({});",
        "tests/unit/account.test.ts":
          'it("redirects anonymous visitors", async () => { await expect(load(event)).rejects.toMatchObject({ status: 302, location: "/login" }); });',
      },
      [
        {
          route: "(site)/account/orders",
          access: "auth-guarded",
          testFiles: ["tests/unit/account.test.ts"],
        },
      ],
    );
    expect(redirectTypes).toEqual([]);

    const forbiddenTypes = gapTypesFor(
      {
        "src/routes/(site)/account/orders/+page.server.ts": "export const load = () => ({});",
        "tests/unit/account.test.ts":
          'it("rejects a non-admin", async () => { await expect(load(event)).rejects.toMatchObject({ status: 403 }); });',
      },
      [
        {
          route: "(site)/account/orders",
          access: "auth-guarded",
          testFiles: ["tests/unit/account.test.ts"],
        },
      ],
    );
    expect(forbiddenTypes).toEqual([]);
  });

  it("enforces entry-specific expectedAssertions patterns", () => {
    const failingTypes = gapTypesFor(
      {
        "src/routes/setup/+page.server.ts": "export const load = () => ({});",
        "tests/unit/setup.test.ts":
          'it("renders the wizard", async () => { const data = await load(event); expect(data).toMatchObject({ origin: "https://example.test" }); });',
      },
      [
        {
          route: "setup",
          access: "public",
          testFiles: ["tests/unit/setup.test.ts"],
          expectedAssertions: [String.raw`status\s*:\s*403`],
        },
      ],
    );
    expect(failingTypes).toEqual(["missing-assertion"]);

    const passingTypes = gapTypesFor(
      {
        "src/routes/setup/+page.server.ts": "export const load = () => ({});",
        "tests/unit/setup.test.ts":
          'it("blocks remote setup", async () => { await expect(load(event)).rejects.toMatchObject({ status: 403 }); });',
      },
      [
        {
          route: "setup",
          access: "public",
          testFiles: ["tests/unit/setup.test.ts"],
          expectedAssertions: [String.raw`status\s*:\s*403`],
        },
      ],
    );
    expect(passingTypes).toEqual([]);
  });

  it("reports an invalid expectedAssertions regex as a missing assertion", () => {
    const types = gapTypesFor(
      {
        "src/routes/setup/+page.server.ts": "export const load = () => ({});",
        "tests/unit/setup.test.ts":
          'it("renders the wizard", async () => { await expect(load(event)).resolves.toMatchObject({ origin: "https://example.test" }); });',
      },
      [
        {
          route: "setup",
          access: "public",
          testFiles: ["tests/unit/setup.test.ts"],
          expectedAssertions: ["[unclosed"],
        },
      ],
    );
    expect(types).toEqual(["missing-assertion"]);
  });

  it("reports an empty covering test file", () => {
    const types = gapTypesFor(
      {
        "src/routes/login/+page.server.ts": "export const load = () => ({});",
        "tests/unit/login.test.ts": "// no test cases yet\n",
      },
      [{ route: "login", access: "public", testFiles: ["tests/unit/login.test.ts"] }],
    );
    expect(types).toEqual(["empty-test-file"]);
  });
});
