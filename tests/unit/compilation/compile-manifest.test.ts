/**
 * @file tests/unit/compilation/compile-manifest.test.ts
 * @description Regression tests for compilation manifest integrity and the real
 * widget-collection transformer pipeline.
 *
 * Features:
 * - atomic `.js` output, `changedJsPaths` / `noOp`, literal preservation through the emit
 * - manifest path normalization, missing-output recompile, `collectionOrder` / `structureNodes` preservation
 * - folder discovery under the collection root
 * - widget factory rewrite (`widgets.*` → `globalThis.widgets.*`) and deterministic uuid injection
 * - byte-identical output across fresh compiles and loader-parity module execution
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { compile } from "@src/utils/compilation/compile";

/** Suppress [Compile] progress noise in this suite (still surfaces errors). */
const quietLogger = {
  info: () => {},
  success: () => {},
  warn: () => {},
  error: (msg: string, err?: unknown) => console.error(`[Compile] ${msg}`, err),
};

const tempRoots: string[] = [];
const sharedRoots: string[] = [];

async function createTempCompileFixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "svelty-compile-"));
  tempRoots.push(root);

  const userCollections = path.join(root, "config", "collections");
  const compiledCollections = path.join(root, ".compiledCollections");
  await fs.mkdir(userCollections, { recursive: true });
  await fs.mkdir(compiledCollections, { recursive: true });

  await fs.writeFile(
    path.join(userCollections, "demo.ts"),
    `export const schema = {
  name: "demo",
  icon: "mdi:test",
  fields: [{ label: "Title", widget: { Name: "Input" }, db_fieldName: "title" }]
};`,
    "utf-8",
  );

  return { root, userCollections, compiledCollections };
}

async function cleanupTempRoots() {
  await Promise.all(
    tempRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })),
  );
}

afterAll(async () => {
  await Promise.all(
    sharedRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })),
  );
});

describe("compile() manifest integrity", () => {
  beforeEach(() => {
    tempRoots.length = 0;
  });

  afterEach(async () => {
    await cleanupTempRoots();
  });

  it("writes atomic .js output and reports changedJsPaths / noOp", async () => {
    const { userCollections, compiledCollections } = await createTempCompileFixture();
    const result = await compile({
      userCollections,
      compiledCollections,
      logger: quietLogger,
    });
    expect(result.processed).toBeGreaterThanOrEqual(1);
    expect(result.changedJsPaths.length).toBe(result.processed);
    expect(result.noOp).toBe(false);
    const out = path.join(compiledCollections, "demo.js");
    const content = await fs.readFile(out, "utf-8");
    expect(content.length).toBeGreaterThan(0);

    const second = await compile({
      userCollections,
      compiledCollections,
      logger: quietLogger,
    });
    expect(second.skipped).toBeGreaterThanOrEqual(1);
    expect(second.noOp).toBe(true);
    expect(second.changedJsPaths).toHaveLength(0);
  });

  it("preserves string and template contents verbatim through the compile emit", async () => {
    const { userCollections, compiledCollections } = await createTempCompileFixture();
    // Every literal below was rewritten by the regex "minifier" this guards
    // against: `/**/` read as a block comment, `//` as a line comment running to
    // end-of-line, and the whitespace passes collapsing runs inside strings.
    await fs.writeFile(
      path.join(userCollections, "literals.ts"),
      [
        "export const schema = {",
        '  name: "literals",',
        '  icon: "mdi:test",',
        '  glob: "src/**/*.ts",',
        '  homepage: "https://example.com/docs",',
        '  doc: "a/*b*/c",',
        '  spaced: "two  spaces",',
        "  template: `line one",
        "    indented   spaces`,",
        '  fields: [{ label: "Title", widget: { Name: "Input" }, db_fieldName: "title" }]',
        "};",
      ].join("\n"),
      "utf-8",
    );

    await compile({ userCollections, compiledCollections, logger: quietLogger });

    const out = await fs.readFile(path.join(compiledCollections, "literals.js"), "utf-8");
    expect(out).toContain('"src/**/*.ts"');
    expect(out).toContain('"https://example.com/docs"');
    expect(out).toContain('"a/*b*/c"');
    expect(out).toContain('"two  spaces"');
    expect(out).toContain("indented   spaces");
  });

  it("does not delete freshly compiled output when manifest keys use a different path shape", async () => {
    const { userCollections, compiledCollections } = await createTempCompileFixture();

    const absoluteJsPath = path.resolve(compiledCollections, "demo.js");
    const relativeJsKey = path.join(".compiledCollections", "demo.js");

    await fs.writeFile(
      path.join(compiledCollections, ".compilation-manifest.json"),
      JSON.stringify(
        {
          [relativeJsKey]: {
            sourcePath: "demo.ts",
            sourceHash: "stale-hash",
            compiledAt: 1,
          },
          collectionOrder: { demo: 2 },
        },
        null,
        2,
      ),
      "utf-8",
    );

    const result = await compile({
      userCollections,
      compiledCollections,
      concurrency: 1,
      logger: quietLogger,
    });

    expect(result.errors).toHaveLength(0);
    expect(result.orphanedFiles).toHaveLength(0);

    const compiledExists = await fs
      .access(absoluteJsPath)
      .then(() => true)
      .catch(() => false);
    expect(compiledExists).toBe(true);

    const manifest = JSON.parse(
      await fs.readFile(path.join(compiledCollections, ".compilation-manifest.json"), "utf-8"),
    ) as Record<string, unknown>;

    expect(manifest.collectionOrder).toEqual({ demo: 2 });
    expect(manifest[absoluteJsPath]).toBeDefined();
    expect(manifest[relativeJsKey]).toBeUndefined();
  });

  it("recompiles when manifest hash matches but compiled output file is missing", async () => {
    const { userCollections, compiledCollections } = await createTempCompileFixture();

    await compile({ userCollections, compiledCollections, concurrency: 1, logger: quietLogger });

    const compiledPath = path.join(compiledCollections, "demo.js");
    await fs.unlink(compiledPath);

    const result = await compile({
      userCollections,
      compiledCollections,
      concurrency: 1,
      logger: quietLogger,
    });

    expect(result.processed).toBe(1);
    expect(result.orphanedFiles).toHaveLength(0);
    const recompiled = await fs
      .access(compiledPath)
      .then(() => true)
      .catch(() => false);
    expect(recompiled).toBe(true);
  });

  it("preserves collectionOrder across subsequent compiles", async () => {
    const { userCollections, compiledCollections } = await createTempCompileFixture();

    await compile({ userCollections, compiledCollections, concurrency: 1, logger: quietLogger });

    const manifestPath = path.join(compiledCollections, ".compilation-manifest.json");
    const first = JSON.parse(await fs.readFile(manifestPath, "utf-8")) as Record<string, unknown>;
    first.collectionOrder = { demo: 5 };
    await fs.writeFile(manifestPath, JSON.stringify(first, null, 2), "utf-8");

    await compile({ userCollections, compiledCollections, concurrency: 1, logger: quietLogger });

    const second = JSON.parse(await fs.readFile(manifestPath, "utf-8")) as Record<string, unknown>;
    expect(second.collectionOrder).toEqual({ demo: 5 });
  });

  it("preserves structureNodes across subsequent compiles", async () => {
    const { userCollections, compiledCollections } = await createTempCompileFixture();

    await compile({ userCollections, compiledCollections, concurrency: 1, logger: quietLogger });

    const manifestPath = path.join(compiledCollections, ".compilation-manifest.json");
    const guiCategories = [
      {
        _id: "cat-blog",
        name: "Blog",
        nodeType: "category",
        path: "/blog",
        order: 0,
        source: "builder",
      },
    ];
    const first = JSON.parse(await fs.readFile(manifestPath, "utf-8")) as Record<string, unknown>;
    first.structureNodes = guiCategories;
    await fs.writeFile(manifestPath, JSON.stringify(first, null, 2), "utf-8");

    await fs.mkdir(path.join(compiledCollections, "obsolete"), { recursive: true });

    await compile({ userCollections, compiledCollections, concurrency: 1, logger: quietLogger });

    const second = JSON.parse(await fs.readFile(manifestPath, "utf-8")) as Record<string, unknown>;
    expect(second.structureNodes).toEqual(guiCategories);
    expect((await fs.stat(path.join(userCollections, "blog"))).isDirectory()).toBe(true);
    expect((await fs.stat(path.join(compiledCollections, "blog"))).isDirectory()).toBe(true);
    await expect(fs.access(path.join(compiledCollections, "obsolete"))).rejects.toThrow();
  });

  it("records a folder created under the collection root", async () => {
    const { userCollections, compiledCollections } = await createTempCompileFixture();
    await fs.mkdir(path.join(userCollections, "recipes"));

    const result = await compile({
      userCollections,
      compiledCollections,
      concurrency: 1,
      logger: quietLogger,
    });

    expect(result.structureChanged).toBe(true);
    const manifest = JSON.parse(
      await fs.readFile(path.join(compiledCollections, ".compilation-manifest.json"), "utf-8"),
    ) as { structureNodes?: { path?: string; source?: string }[] };
    expect(manifest.structureNodes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "/recipes", source: "filesystem", name: "Recipes" }),
      ]),
    );
    expect((await fs.stat(path.join(compiledCollections, "recipes"))).isDirectory()).toBe(true);

    const second = await compile({
      userCollections,
      compiledCollections,
      concurrency: 1,
      logger: quietLogger,
    });
    expect(second.structureChanged).toBe(false);
  });
});

/** Read-only fixture source — compiled once per suite into a shared temp dir. */
const FIXTURES_DIR = path.resolve(__dirname, "fixtures", "collections");
/** The unit setup installs a widgets mock on globalThis — restore it, don't delete it. */
const preExistingWidgets = (globalThis as Record<string, unknown>).widgets;

async function compileWidgetFixture(compiledDir: string) {
  return compile({
    userCollections: FIXTURES_DIR,
    compiledCollections: compiledDir,
    concurrency: 2,
    logger: quietLogger,
  });
}

describe("widget collection compile regression (transformer v6)", () => {
  let compiledDir = "";
  let result: Awaited<ReturnType<typeof compileWidgetFixture>>;
  let output = "";

  beforeAll(async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "widget-regression-"));
    sharedRoots.push(root);
    compiledDir = path.join(root, ".compiledCollections");
    await fs.mkdir(compiledDir, { recursive: true });
    result = await compileWidgetFixture(compiledDir);
    output = await fs.readFile(path.join(compiledDir, "posts.js"), "utf8");
  });

  afterAll(() => {
    if (preExistingWidgets === undefined) {
      delete (globalThis as Record<string, unknown>).widgets;
    } else {
      (globalThis as Record<string, unknown>).widgets = preExistingWidgets;
    }
  });

  it("rewrites widgets.* to globalThis.widgets.* under the exported schema", () => {
    expect(result.errors).toHaveLength(0);

    // Pass 4 must reach widget calls nested in schema.fields (v6 descend fix).
    expect(output).toContain("globalThis.widgets.text({");
    expect(output).toContain("globalThis.widgets.group({");
    expect(output).toContain("globalThis.widgets.textarea({");
    // No bare `widgets.` member access may remain (dot-prefixed
    // globalThis.widgets.* is the rewritten form and must not match).
    expect(output).not.toMatch(/(^|[^\w$.])widgets\.\w/);
    // Widget proxy import removed, helper import got its .js suffix.
    expect(output).not.toContain("widget-manager");
    expect(output).toContain("./helpers.js");
    // Schema injection still applies.
    expect(output).toContain('_id: "posts"');
  });

  it("injects a deterministic uuid into every widget call argument (nested included)", () => {
    expect(result.errors).toHaveLength(0);

    // text + group + textarea = 3 factory calls, each gets exactly one uuid.
    const uuidMatches = output.match(
      /uuid: "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}"/g,
    );
    expect(uuidMatches).toHaveLength(3);
    // uuid is the first property of each options object.
    expect(output.indexOf("uuid:")).toBeLessThan(output.indexOf("db_fieldName"));
  });

  it("is byte-identical across fresh compiles (deterministic)", async () => {
    const freshRoot = await fs.mkdtemp(path.join(os.tmpdir(), "widget-regression-"));
    sharedRoots.push(freshRoot);
    const freshCompiledDir = path.join(freshRoot, ".compiledCollections");
    await fs.mkdir(freshCompiledDir, { recursive: true });
    await compileWidgetFixture(freshCompiledDir);

    const fresh = await fs.readFile(path.join(freshCompiledDir, "posts.js"), "utf8");
    expect(fresh).toBe(output);
  });

  it("compiled module executes and field configs carry the injected uuid (loader parity)", async () => {
    expect(result.errors).toHaveLength(0);

    // Loader parity (loader.server.ts sets globalThis.widgets before import()).
    (globalThis as Record<string, unknown>).widgets = new Proxy(
      {},
      { get: () => (opts: Record<string, unknown>) => ({ ...opts }) },
    );
    const url = pathToFileURL(path.join(compiledDir, "posts.js"));
    url.search = `?v=${Date.now()}`;
    const module = await import(/* @vite-ignore */ url.href);

    const fields = (module as { schema?: { fields?: Array<Record<string, unknown>> } }).schema
      ?.fields;
    expect(fields).toHaveLength(2);
    expect(fields?.[0]?.uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4/);
    const groupChildren = (fields?.[1]?.fields as Array<Record<string, unknown>>) ?? [];
    expect(groupChildren[0]?.uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4/);
    // Module-level helper export still wired to the .js dependency.
    const makeSlug = (module as { makeSlug?: (s: string) => string }).makeSlug;
    expect(makeSlug?.("Hello World")).toBe("hello-world");
  });
});
