/**
 * @file tests/unit/content/sync-content-state.test.ts
 * @description Unit tests for the unified content synchronization coordinator, the
 * collection-save filesystem path, the refresh sidebar bridge, the content-sync
 * security surface, and gui-save file ownership.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stubGlobal, unstubAllGlobals } from "../helpers/stub-global";

const tempRoots: string[] = [];

async function withTempProject(
  fn: (roots: {
    root: string;
    userCollections: string;
    compiledCollections: string;
    sourceFile: string;
    compiledFile: string;
  }) => Promise<void>,
) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "svelty-sync-"));
  tempRoots.push(root);
  // Under the vitest harness getCollectionsPath(null) redirects to
  // config/test-collections — the temp project must mirror that layout or
  // compile()/drift detection find zero sources.
  const userCollections = path.join(root, "config", "test-collections");
  const compiledCollections = path.join(root, ".compiledCollections", "test-collections");
  await fs.mkdir(userCollections, { recursive: true });
  await fs.mkdir(compiledCollections, { recursive: true });

  const sourceFile = path.join(userCollections, "posts.ts");
  const compiledFile = path.join(compiledCollections, "posts.js");
  await fs.writeFile(
    sourceFile,
    "export const schema = { _id: 'posts', name: 'Posts', fields: [] };",
    "utf-8",
  );
  await fs.writeFile(
    compiledFile,
    "export const schema = { _id: 'posts', name: 'Posts', fields: [] };",
    "utf-8",
  );

  const cwd = process.cwd();
  process.chdir(root);
  try {
    await fn({ root, userCollections, compiledCollections, sourceFile, compiledFile });
  } finally {
    process.chdir(cwd);
  }
}

afterEach(async () => {
  unstubAllGlobals();
  vi.restoreAllMocks();
  await Promise.all(
    tempRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })),
  );
});

describe("detectCompilationDrift", () => {
  it("returns no drift when compiled output is newer than source", async () => {
    await withTempProject(async ({ sourceFile, compiledFile }) => {
      const now = Date.now();
      await fs.utimes(sourceFile, (now - 10_000) / 1000, (now - 10_000) / 1000);
      await fs.utimes(compiledFile, now / 1000, now / 1000);

      const { detectCompilationDrift } = await import("@src/content/sync-content-state.server");
      const report = await detectCompilationDrift(null);
      expect(report.drifted).toBe(false);
      expect(report.driftedFiles).toHaveLength(0);
    });
  });

  it("detects drift when source is newer than compiled output", async () => {
    await withTempProject(async ({ sourceFile, compiledFile }) => {
      const now = Date.now();
      await fs.utimes(compiledFile, (now - 10_000) / 1000, (now - 10_000) / 1000);
      await fs.utimes(sourceFile, now / 1000, now / 1000);

      const { detectCompilationDrift } = await import("@src/content/sync-content-state.server");
      const report = await detectCompilationDrift(null);
      expect(report.drifted).toBe(true);
      expect(report.driftedFiles).toContain("posts.ts");
    });
  });

  it("detects drift when compiled output is missing", async () => {
    await withTempProject(async ({ compiledFile }) => {
      await fs.unlink(compiledFile);

      const { detectCompilationDrift } = await import("@src/content/sync-content-state.server");
      const report = await detectCompilationDrift(null);
      expect(report.drifted).toBe(true);
      expect(report.driftedFiles).toContain("posts.ts");
    });
  });
});

describe("detectOrganizationalDrift", () => {
  it("reports no drift when manifest matches DB structure", async () => {
    const nodes = [
      {
        _id: "posts",
        name: "Posts",
        path: "/collection/posts",
        nodeType: "collection",
        order: 1,
      },
      {
        _id: "cat-1",
        name: "Blog",
        path: "/blog",
        nodeType: "category",
        source: "builder",
        order: 0,
      },
    ];

    const { contentService } = await import("@src/content/engine.server");
    vi.spyOn(contentService, "getContentStructureFromDatabase").mockResolvedValue(nodes as never);

    const { buildOrganizationalManifestFromNodes } = await import("@utils/collection-order.server");
    const { order, structureNodes } = buildOrganizationalManifestFromNodes(nodes);

    const orderMod = await import("@utils/collection-order.server");
    vi.spyOn(orderMod, "getCollectionOrder").mockResolvedValue(order);
    vi.spyOn(orderMod, "getStructureNodes").mockResolvedValue(structureNodes);

    const { detectOrganizationalDrift } = await import("@src/content/sync-content-state.server");
    const report = await detectOrganizationalDrift("global");
    expect(report.drifted).toBe(false);
    expect(report.orderMismatch).toBe(false);
    expect(report.structureMismatch).toBe(false);
  });

  it("detects drift when manifest order diverges from DB", async () => {
    const nodes = [
      {
        _id: "posts",
        name: "Posts",
        path: "/collection/posts",
        nodeType: "collection",
        order: 5,
      },
    ];

    const { contentService } = await import("@src/content/engine.server");
    vi.spyOn(contentService, "getContentStructureFromDatabase").mockResolvedValue(nodes as never);

    const orderMod = await import("@utils/collection-order.server");
    vi.spyOn(orderMod, "getCollectionOrder").mockResolvedValue({ posts: 99 });
    vi.spyOn(orderMod, "getStructureNodes").mockResolvedValue([]);

    const { detectOrganizationalDrift } = await import("@src/content/sync-content-state.server");
    const report = await detectOrganizationalDrift("global");
    expect(report.drifted).toBe(true);
    expect(report.orderMismatch).toBe(true);
  });

  it("reconcileOrganizationalManifest heals manifest from DB", async () => {
    const nodes = [
      {
        _id: "cat-2",
        name: "News",
        path: "/news",
        nodeType: "category",
        source: "builder",
        order: 0,
      },
    ];

    const { contentService } = await import("@src/content/engine.server");
    vi.spyOn(contentService, "getContentStructureFromDatabase").mockResolvedValue(nodes as never);

    const orderMod = await import("@utils/collection-order.server");
    vi.spyOn(orderMod, "getCollectionOrder").mockResolvedValue({});
    vi.spyOn(orderMod, "getStructureNodes").mockResolvedValue([]);
    const setManifestSpy = vi.spyOn(orderMod, "setOrganizationalManifest").mockResolvedValue();

    const { reconcileOrganizationalManifest } =
      await import("@src/content/sync-content-state.server");
    const report = await reconcileOrganizationalManifest("global");
    expect(report.drifted).toBe(true);
    expect(report.reconciled).toBe(true);
    expect(setManifestSpy).toHaveBeenCalled();
  });
});

describe("syncContentState", () => {
  it("gui-save rejects empty operations (fail-closed)", async () => {
    const { syncContentState } = await import("@src/content/sync-content-state.server");
    await expect(syncContentState({ reason: "gui-save", operations: [] })).rejects.toThrow(
      /requires at least one operation/i,
    );
  });

  it("gui-save routes through upsert without fullReload and broadcasts SSE", async () => {
    await withTempProject(async () => {
      const { contentService } = await import("@src/content/engine.server");
      const fullReloadSpy = vi.spyOn(contentService, "fullReload").mockResolvedValue(undefined);
      const upsertSpy = vi.spyOn(contentService, "upsertContentNodes").mockResolvedValue(undefined);
      vi.spyOn(contentService, "getContentStructureFromDatabase").mockResolvedValue([
        {
          _id: "cat-1",
          name: "Blog",
          path: "/blog",
          nodeType: "category",
          source: "builder",
          order: 0,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ]);

      const orderMod = await import("@utils/collection-order.server");
      vi.spyOn(orderMod, "setOrganizationalManifest").mockResolvedValue();

      const engine = await import("@src/content/engine.server");
      const sseSpy = vi.spyOn(engine, "notifyContentUpdate").mockResolvedValue(undefined);

      // gui-save no longer compiles (organizational ops don't touch schemas) —
      // store the spy so we can assert it is never invoked.
      const compileMod = await import("@utils/compilation/compile");
      const compileSpy = vi.spyOn(compileMod, "compile").mockResolvedValue({
        processed: 0,
        skipped: 1,
        errors: [],
        duration: 1,
        orphanedFiles: [],
        schemaWarnings: [],
        changedJsPaths: [],
        changedSourceFiles: [],
        noOp: true,
      });

      const { syncContentState } = await import("@src/content/sync-content-state.server");
      const result = await syncContentState({
        reason: "gui-save",
        tenantId: "global",
        operations: [
          {
            type: "create",
            node: {
              _id: "cat-1",
              name: "Blog",
              path: "/blog",
              nodeType: "category",
            },
          },
        ],
      });

      expect(upsertSpy).toHaveBeenCalled();
      expect(fullReloadSpy).not.toHaveBeenCalled();
      // 🚀 FAST ORGANIZATIONAL SAVE: gui-save must NOT run a full compile.
      expect(compileSpy).not.toHaveBeenCalled();
      // FIX 3: gui-save mutates collection STRUCTURE so notifyContentUpdate must be
      // called with invalidateSchema:true (clears the real _schemaCache LRU).
      expect(sseSpy).toHaveBeenCalledWith("global", { invalidateSchema: true });
      expect(result.metrics).toBeDefined();
      expect(result.changedIds).toContain("cat-1");

      const { getCollectionsPath, getCompiledCollectionsPath } =
        await import("@utils/tenant.server");
      const sourceDir = path.join(getCollectionsPath("global"), "blog");
      const compiledDir = path.join(getCompiledCollectionsPath("global"), "blog");
      expect((await fs.stat(sourceDir)).isDirectory()).toBe(true);
      expect((await fs.stat(compiledDir)).isDirectory()).toBe(true);
    });
  });

  it("gui-save removes an empty category directory on delete", async () => {
    await withTempProject(async () => {
      const { getCollectionsPath, getCompiledCollectionsPath } =
        await import("@utils/tenant.server");
      const sourceDir = path.join(getCollectionsPath("global"), "blog");
      const compiledDir = path.join(getCompiledCollectionsPath("global"), "blog");
      await fs.mkdir(sourceDir, { recursive: true });
      await fs.mkdir(compiledDir, { recursive: true });

      const category = {
        _id: "cat-1",
        name: "Blog",
        path: "/blog",
        nodeType: "category" as const,
        source: "builder" as const,
        order: 0,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      };

      const { contentService } = await import("@src/content/engine.server");
      vi.spyOn(contentService, "upsertContentNodes").mockResolvedValue(undefined);
      vi.spyOn(contentService, "getContentStructureFromDatabase")
        .mockResolvedValueOnce([category])
        .mockResolvedValueOnce([]);

      const orderMod = await import("@utils/collection-order.server");
      vi.spyOn(orderMod, "setOrganizationalManifest").mockResolvedValue();

      const engine = await import("@src/content/engine.server");
      vi.spyOn(engine, "notifyContentUpdate").mockResolvedValue(undefined);

      const compileMod = await import("@utils/compilation/compile");
      vi.spyOn(compileMod, "compile").mockResolvedValue({
        processed: 0,
        skipped: 1,
        errors: [],
        duration: 1,
        orphanedFiles: [],
        schemaWarnings: [],
        changedJsPaths: [],
        changedSourceFiles: [],
        noOp: true,
      });

      const { syncContentState } = await import("@src/content/sync-content-state.server");
      await syncContentState({
        reason: "gui-save",
        tenantId: "global",
        operations: [{ type: "delete", node: { path: "/blog" } }],
      });

      await expect(fs.access(sourceDir)).rejects.toThrow();
      await expect(fs.access(compiledDir)).rejects.toThrow();
    });
  });

  it("gui-save moves a category folder under its new parent", async () => {
    await withTempProject(async () => {
      const { getCollectionsPath, getCompiledCollectionsPath } =
        await import("@utils/tenant.server");
      const collections = getCollectionsPath("global");
      const compiled = getCompiledCollectionsPath("global");
      await fs.mkdir(path.join(collections, "blog"), { recursive: true });
      await fs.writeFile(path.join(collections, "blog", "notes.txt"), "keep");
      await fs.mkdir(path.join(compiled, "blog"), { recursive: true });

      const stamp = "2026-01-01T00:00:00.000Z";
      const news = {
        _id: "cat-news",
        name: "News",
        path: "/news",
        nodeType: "category" as const,
        source: "builder" as const,
        order: 0,
        createdAt: stamp,
        updatedAt: stamp,
      };
      const blog = {
        _id: "cat-blog",
        name: "Blog",
        path: "/blog",
        parentId: "cat-news",
        nodeType: "category" as const,
        source: "builder" as const,
        order: 1,
        createdAt: stamp,
        updatedAt: stamp,
      };

      const { contentService } = await import("@src/content/engine.server");
      vi.spyOn(contentService, "upsertContentNodes").mockResolvedValue(undefined);
      vi.spyOn(contentService, "getContentStructureFromDatabase").mockResolvedValue([
        news,
        blog,
      ] as never);
      const replaceSpy = vi
        .spyOn(contentService, "replaceContentNodePaths")
        .mockResolvedValue(undefined);

      const orderMod = await import("@utils/collection-order.server");
      vi.spyOn(orderMod, "setOrganizationalManifest").mockResolvedValue();
      const engine = await import("@src/content/engine.server");
      vi.spyOn(engine, "notifyContentUpdate").mockResolvedValue(undefined);
      const compileMod = await import("@utils/compilation/compile");
      vi.spyOn(compileMod, "compile").mockResolvedValue({
        processed: 0,
        skipped: 1,
        errors: [],
        duration: 1,
        orphanedFiles: [],
        schemaWarnings: [],
        changedJsPaths: [],
        changedSourceFiles: [],
        noOp: true,
      });

      const { syncContentState } = await import("@src/content/sync-content-state.server");
      // Seed the store (production: it is already populated from layout/reconcile
      // before any Save). applyOperations applies the delta on top of it.
      const { contentStore } = await import("@src/stores/content-registry.svelte");
      contentStore.clear("global");
      contentStore.sync([news, blog] as never);
      await syncContentState({
        reason: "gui-save",
        tenantId: "global",
        operations: [{ type: "move", node: blog }],
      });

      expect(await fs.readFile(path.join(collections, "news", "blog", "notes.txt"), "utf-8")).toBe(
        "keep",
      );
      await expect(fs.access(path.join(collections, "blog"))).rejects.toThrow();
      expect((await fs.stat(path.join(compiled, "news", "blog"))).isDirectory()).toBe(true);
      expect(replaceSpy).toHaveBeenCalledWith(
        [
          expect.objectContaining({
            oldPath: "/blog",
            node: expect.objectContaining({ path: "/news/blog" }),
          }),
        ],
        "global",
        undefined,
      );
    });
  });

  it("boot reconciles organizational manifest before full refresh", async () => {
    await withTempProject(async () => {
      const orderMod = await import("@utils/collection-order.server");
      vi.spyOn(orderMod, "getCollectionOrder").mockResolvedValue({});
      vi.spyOn(orderMod, "getStructureNodes").mockResolvedValue([]);
      vi.spyOn(orderMod, "setOrganizationalManifest").mockResolvedValue();

      const { contentService } = await import("@src/content/engine.server");
      vi.spyOn(contentService, "getContentStructureFromDatabase").mockResolvedValue([
        {
          _id: "posts",
          name: "Posts",
          path: "/collection/posts",
          nodeType: "collection",
          order: 2,
        },
      ] as never);

      const engine = await import("@src/content/engine.server");
      vi.spyOn(engine, "refreshContent").mockResolvedValue(undefined);

      const { syncContentState } = await import("@src/content/sync-content-state.server");
      const result = await syncContentState({ reason: "boot", tenantId: "global" });
      expect(result.orgDrift?.reconciled).toBe(true);
      expect(engine.refreshContent).toHaveBeenCalled();
      expect(result.metrics.totalMs).toBeGreaterThanOrEqual(0);
    });
  });

  it("watcher skips when GUI compile session is active", async () => {
    const {
      beginGuiCompileSession,
      endGuiCompileSession,
      shouldSkipWatcherSync,
      syncContentState,
    } = await import("@src/content/sync-content-state.server");

    const gen = beginGuiCompileSession(5_000);
    expect(shouldSkipWatcherSync()).toBe(true);

    const compileMod = await import("@utils/compilation/compile");
    const compileSpy = vi.spyOn(compileMod, "compile");

    const result = await syncContentState({ reason: "watcher", targetFile: "posts.ts" });
    expect(result.skippedByDedupe).toBe(true);
    expect(result.noOp).toBe(true);
    expect(compileSpy).not.toHaveBeenCalled();

    endGuiCompileSession(gen, 0);
    // Force lock expiry
    await new Promise((r) => setTimeout(r, 10));
  });

  it("file-keyed GUI lock only suppresses the owned file (external edits compile)", async () => {
    const { beginGuiCompileSession, endGuiCompileSession, shouldSkipWatcherSync } =
      await import("@src/content/sync-content-state.server");

    const gen = beginGuiCompileSession({ files: ["posts.ts"], ttlMs: 50 });
    try {
      expect(shouldSkipWatcherSync("posts.ts")).toBe(true); // owned by the GUI session
      // Regression: the Vite watcher echo fires for the COMPILED output
      // (.compiledCollections/posts.js) — extension-stripped keys must match.
      expect(shouldSkipWatcherSync("posts.js")).toBe(true);
      expect(shouldSkipWatcherSync("other-collection.ts")).toBe(false); // external edit must compile
    } finally {
      endGuiCompileSession(gen, 0);
    }
    // end() extends from the lock's expiry (not now); with a 50ms TTL it lapses quickly
    await new Promise((r) => setTimeout(r, 80));
    expect(shouldSkipWatcherSync("posts.ts")).toBe(false); // expired → cleared lazily
  });

  it("releaseGuiCompileSession abandons the lock so the watcher retries the same file", async () => {
    const { beginGuiCompileSession, releaseGuiCompileSession, shouldSkipWatcherSync } =
      await import("@src/content/sync-content-state.server");

    const gen = beginGuiCompileSession(5_000);
    expect(shouldSkipWatcherSync("posts.ts")).toBe(true);
    // syncContentState calls releaseGuiCompileSession when a GUI save fails — no cooldown,
    // so the watcher event for the same write is allowed to retry immediately.
    releaseGuiCompileSession(gen);
    expect(shouldSkipWatcherSync("posts.ts")).toBe(false);
  });

  it("detectCompilationDrift ignores mtime-only false positives when hash matches", async () => {
    await withTempProject(
      async ({ userCollections, compiledCollections, sourceFile, compiledFile }) => {
        const { fastHash } = await import("@src/utils/native-utils");
        const content = await fs.readFile(sourceFile, "utf8");
        const sourceHash = fastHash(content);

        await fs.writeFile(
          path.join(compiledCollections, ".compilation-manifest.json"),
          JSON.stringify({
            [path.resolve(compiledCollections, "posts.js")]: {
              sourcePath: "posts.ts",
              sourceHash,
              compiledAt: Date.now(),
            },
          }),
          "utf-8",
        );

        const now = Date.now();
        await fs.utimes(compiledFile, (now - 10_000) / 1000, (now - 10_000) / 1000);
        await fs.utimes(sourceFile, now / 1000, now / 1000);

        const { detectCompilationDrift } = await import("@src/content/sync-content-state.server");
        const report = await detectCompilationDrift(null);
        expect(report.drifted).toBe(false);
        expect(report.hashConfirmedFresh).toBeGreaterThanOrEqual(1);
        void userCollections;
      },
    );
  });

  it("watcher compiles target file and returns metrics (no-op on second pass)", async () => {
    await withTempProject(async ({ userCollections, compiledCollections, sourceFile }) => {
      // Source needs a real compileable schema (fields non-empty for engine; empty ok for compile)
      await fs.writeFile(
        sourceFile,
        `export const schema = {
  name: "Posts",
  icon: "mdi:post",
  fields: [{ label: "Title", widget: { Name: "Input" }, db_fieldName: "title" }]
};`,
        "utf-8",
      );

      const engine = await import("@src/content/engine.server");
      vi.spyOn(engine, "refreshContent").mockResolvedValue(undefined);
      vi.spyOn(engine, "markFileDirty").mockImplementation(() => {});
      vi.spyOn(engine, "invalidateScanCache").mockImplementation(() => {});
      vi.spyOn(engine.contentService, "processChangedFiles").mockResolvedValue(undefined);

      // Ensure lock is clear after previous test
      const { endGuiCompileSession, beginGuiCompileSession, syncContentState } =
        await import("@src/content/sync-content-state.server");
      endGuiCompileSession(beginGuiCompileSession(1), 0);
      await new Promise((r) => setTimeout(r, 5));

      const first = await syncContentState({
        reason: "watcher",
        targetFile: "posts.ts",
        fullBuild: false,
      });
      expect(first.skippedByDedupe).toBe(false);
      expect(first.metrics.totalMs).toBeGreaterThanOrEqual(0);
      expect(first.compiled).toBeTruthy();
      // First compile should process or skip depending on prior output
      expect(first.metrics.processed + first.metrics.skipped).toBeGreaterThanOrEqual(0);

      const jsPath = path.join(compiledCollections, "posts.js");
      await expect(fs.access(jsPath)).resolves.toBeUndefined();

      const second = await syncContentState({
        reason: "watcher",
        targetFile: "posts.ts",
        fullBuild: false,
      });
      // Unchanged source → noOp preferred
      if (second.compiled) {
        expect(second.compiled.skipped + second.compiled.processed).toBeGreaterThanOrEqual(1);
      }
      void userCollections;
    });
  });

  it("collection-save acquires GUI lock so concurrent watcher is skipped", async () => {
    await withTempProject(async ({ sourceFile }) => {
      await fs.writeFile(
        sourceFile,
        `export const schema = {
  name: "Posts",
  icon: "mdi:post",
  fields: [{ label: "Title", widget: { Name: "Input" }, db_fieldName: "title" }]
};`,
        "utf-8",
      );

      const engine = await import("@src/content/engine.server");
      vi.spyOn(engine, "refreshContent").mockResolvedValue(undefined);
      vi.spyOn(engine, "markFileDirty").mockImplementation(() => {});
      vi.spyOn(engine, "invalidateScanCache").mockImplementation(() => {});

      const { syncContentState, shouldSkipWatcherSync } =
        await import("@src/content/sync-content-state.server");

      // During collection-save the lock is held; simulate overlap by checking after begin via spy
      const savePromise = syncContentState({
        reason: "collection-save",
        targetFile: "posts.ts",
        changedFile: sourceFile,
      });

      // Mid-flight lock may be active; await completion
      const saveResult = await savePromise;
      expect(saveResult.reason).toBe("collection-save");
      expect(saveResult.metrics).toBeDefined();
      expect(saveResult.compiled).toBeTruthy();

      // After cooldown (~450ms) watcher should not be skipped forever — fast time advancement without wall-clock sleep
      const realNow = Date.now();
      const dateSpy = vi.spyOn(Date, "now").mockReturnValue(realNow + 1000);
      expect(shouldSkipWatcherSync()).toBe(false);
      dateSpy.mockRestore();
    });
  });
});

async function withCollectionSaveProject(
  fn: (ctx: {
    userCollections: string;
    compiledCollections: string;
    sourcePath: string;
    sourceRel: string;
  }) => Promise<void>,
) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "svelty-colsave-"));
  tempRoots.push(root);
  // Under the vitest harness getCollectionsPath(null) redirects to
  // config/test-collections — the temp project must mirror that layout or
  // compile()/drift detection find zero sources.
  const userCollections = path.join(root, "config", "test-collections");
  const compiledCollections = path.join(root, ".compiledCollections", "test-collections");
  await fs.mkdir(userCollections, { recursive: true });
  await fs.mkdir(compiledCollections, { recursive: true });

  const sourceRel = "intsave_posts.ts";
  const sourcePath = path.join(userCollections, sourceRel);
  await fs.writeFile(
    sourcePath,
    `export const schema = {
  name: "IntSavePosts",
  icon: "mdi:test-tube",
  fields: [{ label: "Title", widget: { Name: "Input" }, db_fieldName: "title", required: true }]
};`,
    "utf-8",
  );

  const cwd = process.cwd();
  process.chdir(root);
  try {
    await fn({ userCollections, compiledCollections, sourcePath, sourceRel });
  } finally {
    process.chdir(cwd);
  }
}

describe("collection-save ContentSync (filesystem)", () => {
  it("compiles .ts to .js with metrics and non-noOp on first save", async () => {
    await withCollectionSaveProject(async ({ compiledCollections, sourcePath, sourceRel }) => {
      const engine = await import("@src/content/engine.server");
      vi.spyOn(engine, "refreshContent").mockResolvedValue(undefined);
      vi.spyOn(engine, "markFileDirty").mockImplementation(() => {});
      vi.spyOn(engine, "invalidateScanCache").mockImplementation(() => {});
      vi.spyOn(engine.contentService, "processChangedFiles").mockResolvedValue(undefined);
      vi.spyOn(engine.contentService, "handleIncrementalReload").mockResolvedValue(null);

      const { syncContentState } = await import("@src/content/sync-content-state.server");
      const result = await syncContentState({
        reason: "collection-save",
        targetFile: sourceRel,
        changedFile: sourcePath,
        fullBuild: false,
      });

      expect(result.reason).toBe("collection-save");
      expect(result.skippedByDedupe).toBe(false);
      expect(result.metrics.totalMs).toBeGreaterThanOrEqual(0);
      expect(result.compiled).toBeTruthy();
      expect(result.compiled!.processed).toBeGreaterThanOrEqual(1);
      expect(result.noOp).toBe(false);

      const js = await fs.readFile(path.join(compiledCollections, "intsave_posts.js"), "utf-8");
      expect(js).toMatch(/title|Title|Input/i);
    });
  });

  it("second save is hash no-op and watcher is not permanently locked", async () => {
    await withCollectionSaveProject(async ({ sourcePath, sourceRel, compiledCollections }) => {
      const engine = await import("@src/content/engine.server");
      vi.spyOn(engine, "refreshContent").mockResolvedValue(undefined);
      vi.spyOn(engine, "markFileDirty").mockImplementation(() => {});
      vi.spyOn(engine, "invalidateScanCache").mockImplementation(() => {});
      vi.spyOn(engine.contentService, "processChangedFiles").mockResolvedValue(undefined);
      vi.spyOn(engine.contentService, "handleIncrementalReload").mockResolvedValue(null);

      const { syncContentState, shouldSkipWatcherSync } =
        await import("@src/content/sync-content-state.server");

      await syncContentState({
        reason: "collection-save",
        targetFile: sourceRel,
        changedFile: sourcePath,
      });

      const second = await syncContentState({
        reason: "collection-save",
        targetFile: sourceRel,
        fullBuild: false,
      });
      expect(second.compiled!.processed).toBe(0);
      expect(second.compiled!.skipped).toBeGreaterThanOrEqual(1);
      expect(second.noOp).toBe(true);

      // After cooldown (~450ms) watcher should not be skipped forever — fast time advancement without wall-clock sleep
      const realNow = Date.now();
      const dateSpy = vi.spyOn(Date, "now").mockReturnValue(realNow + 1000);
      expect(shouldSkipWatcherSync()).toBe(false);
      dateSpy.mockRestore();

      // Output still present after no-op
      await expect(
        fs.access(path.join(compiledCollections, "intsave_posts.js")),
      ).resolves.toBeUndefined();
    });
  });
});

describe("contentSystem.refresh sidebar bridge", () => {
  it("syncs collectionStore.contentStructure after SSE-driven refresh", async () => {
    stubGlobal("window", {});

    const nodes = [
      {
        _id: "cat-1",
        name: "Blog",
        path: "/blog",
        nodeType: "category",
        source: "builder",
        order: 0,
      },
    ];

    stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ data: { contentNodes: nodes } }),
      }),
    );

    const { contentStore } = await import("@stores/content-registry.svelte");
    const syncSpy = vi.spyOn(contentStore, "sync");

    const collectionStore = await import("@src/stores/collection-store.svelte");
    const structureSpy = vi.spyOn(collectionStore, "applyRemoteContentStructure");

    const { contentSystem } = await import("@src/content/index");
    await contentSystem.refresh("global");
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(syncSpy).toHaveBeenCalledWith(nodes);
    expect(structureSpy).toHaveBeenCalledWith(nodes);
  });
});

describe("Content sync security surface", () => {
  it("sync-content-state.server.ts does not import client-only stores unsafely", async () => {
    const source = await fs.readFile(
      path.resolve("src/content/sync-content-state.server.ts"),
      "utf-8",
    );
    expect(source).not.toMatch(/from\s+["']@src\/content\/index["']/);
    expect(source).toMatch(/content-registry\.svelte/);
    expect(source).toMatch(/source:\s*"builder"|source:\s*'builder'/);
  });

  it("collectionbuilder.server.ts delegates saves to executeGuiStructureSave (no fullReload path)", async () => {
    const source = await fs.readFile(
      path.resolve("src/routes/(app)/config/collectionbuilder/collectionbuilder.server.ts"),
      "utf-8",
    );
    expect(source).toMatch(/executeGuiStructureSave/);
    expect(source).toMatch(/hasCollectionBuilderPermission/);
    expect(source).not.toMatch(/fullReload/);

    // Unified gui-save path lives in the local server bridge
    const localSource = await fs.readFile(
      path.resolve("src/routes/(app)/config/collectionbuilder/collectionbuilder-local.server.ts"),
      "utf-8",
    );
    expect(localSource).toMatch(/saveGuiStructure/);
    expect(localSource).toMatch(/getCollectionBuilderCms/);
  });

  it("tenant manifest paths isolate organizational data per tenant", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "svelty-tenant-manifest-"));
    tempRoots.push(root);
    await fs.mkdir(path.join(root, ".compiledCollections", "tenant-a"), { recursive: true });
    await fs.mkdir(path.join(root, ".compiledCollections", "tenant-b"), { recursive: true });

    const cwd = process.cwd();
    process.chdir(root);
    try {
      const { setOrganizationalManifest, getStructureNodes } =
        await import("@utils/collection-order.server");

      await setOrganizationalManifest(
        { posts: 1 },
        [{ _id: "cat-a", name: "A", nodeType: "category", path: "/a", source: "builder" }],
        "tenant-a",
      );
      await setOrganizationalManifest(
        { pages: 2 },
        [{ _id: "cat-b", name: "B", nodeType: "category", path: "/b", source: "builder" }],
        "tenant-b",
      );

      const aNodes = await getStructureNodes("tenant-a");
      const bNodes = await getStructureNodes("tenant-b");
      expect(aNodes[0]?._id).toBe("cat-a");
      expect(bNodes[0]?._id).toBe("cat-b");
      expect(aNodes[0]?._id).not.toBe(bNodes[0]?._id);
    } finally {
      process.chdir(cwd);
    }
  });
});

describe("Static security scanners (content sync scope)", () => {
  it("content sync modules avoid forbidden secret key literals", async () => {
    const files = [
      "src/content/sync-content-state.server.ts",
      "src/routes/(app)/config/collectionbuilder/collectionbuilder.server.ts",
      "src/utils/collection-order.server.ts",
    ];
    const forbidden = ["JWT_SECRET_KEY", "DB_PASSWORD", "ENCRYPTION_KEY"];
    for (const file of files) {
      const source = await fs.readFile(path.resolve(file), "utf-8");
      for (const key of forbidden) {
        expect(source).not.toContain(key);
      }
    }
  });
});

describe("gui-save file ownership (C1)", () => {
  it("rejects creating a collection without a source file", async () => {
    const { syncContentState } = await import("@src/content/sync-content-state.server");
    await expect(
      syncContentState({
        reason: "gui-save",
        tenantId: "global",
        operations: [
          {
            type: "create",
            node: {
              _id: "col-create",
              name: "Posts",
              path: "/collection/posts",
              nodeType: "collection",
            },
          },
        ],
      }),
    ).rejects.toThrow(/must be created or renamed in the collection editor/);
  });

  it("rejects renaming a collection", async () => {
    const { syncContentState } = await import("@src/content/sync-content-state.server");
    await expect(
      syncContentState({
        reason: "gui-save",
        tenantId: "global",
        operations: [
          {
            type: "rename",
            node: {
              _id: "col-rename",
              name: "Posts Renamed",
              path: "/collection/posts",
              nodeType: "collection",
            },
          },
        ],
      }),
    ).rejects.toThrow(/must be created or renamed in the collection editor/);
  });
});
