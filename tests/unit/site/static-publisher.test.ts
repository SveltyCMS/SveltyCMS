/**
 * @file tests/unit/site/static-publisher.test.ts
 * @description Unit tests for the atomic static site generator pipeline.
 *
 * Covers the swap contract (no half-published states on success or failure), the
 * preview manifest, HTML-injection hardening, and slug path-traversal
 * neutralization.
 *
 * Features:
 * - Atomic publish and rebuild swap with no staging/backup leftovers
 * - Mid-publish failure keeps the live build intact and cleans staging
 * - Dry-run preview never touches the live directory
 * - Table-driven XSS payloads and path-traversal slugs
 * - Empty page set and duplicate-slug last-wins policy
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import { listPublishLeftovers, withTempDir } from "@tests/helpers/temp-dir";
import type { TempDirFixture } from "@tests/helpers/temp-dir";

// Mutable page fixture shared with the mocked SDK below (hoisted so the
// `vi.mock` factory can close over it before imports are evaluated).
const state = vi.hoisted(() => ({
  pages: [] as Array<Record<string, unknown>>,
  findError: null as Error | null,
}));

vi.mock("@src/databases/db", () => ({
  dbAdapter: {
    isConnected: () => true,
    crud: {},
  },
}));

vi.mock("@src/services/sdk", () => ({
  LocalCMS: class {
    collections = {
      find: vi.fn(async () => {
        if (state.findError) throw state.findError;
        return { success: true, data: state.pages };
      }),
    };
  },
}));

import { publishStaticSite } from "@src/services/site/static-publisher.server";

const defaultPages = [
  {
    slug: "home",
    title: "Home Page",
    heroHeading: "Welcome to SveltyCMS",
    body: "The high-performance headless CMS.",
  },
  {
    slug: "about",
    title: "About Us",
    heroHeading: "About Our Company",
    body: "Built for the future.",
  },
];

/** Read a published route's HTML file from the live build. */
async function readRouteHtml(targetDir: string, routePath: string): Promise<string> {
  const rel =
    routePath === "/" ? "index.html" : path.join(routePath.replace(/^\//, ""), "index.html");
  return fs.readFile(path.join(targetDir, rel), "utf8");
}

describe("Static Site Publisher", () => {
  let fixture: TempDirFixture;
  let testTargetDir: string;

  beforeEach(() => {
    state.pages = structuredClone(defaultPages);
    state.findError = null;
    fixture = withTempDir("svelty-ssg-test");
    testTargetDir = fixture.dir;
  });

  afterEach(async () => {
    await fixture.cleanup();
  });

  it("pre-renders published pages and performs an atomic folder swap", async () => {
    const result = await publishStaticSite({ targetDir: testTargetDir });

    expect(result.success).toBe(true);
    expect(result.preview).toBe(false);
    expect(result.pagesPublished).toBe(2);
    expect(result.targetDir).toBe(testTargetDir);
    expect(result.routes.map((r) => r.path).sort()).toEqual(["/", "/about"]);
    expect(result.routes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "/", bytes: expect.any(Number) }),
        expect.objectContaining({ path: "/about", bytes: expect.any(Number) }),
      ]),
    );
    expect(result.routes.every((r) => r.bytes > 0)).toBe(true);

    // Every manifest route resolves to a file on disk with the reported byte size.
    for (const route of result.routes) {
      const html = await readRouteHtml(testTargetDir, route.path);
      expect(Buffer.byteLength(html, "utf8")).toBe(route.bytes);
    }

    const indexHtml = await fs.readFile(path.join(testTargetDir, "index.html"), "utf8");
    expect(indexHtml).toContain("Welcome to SveltyCMS");
    expect(indexHtml).toContain("SveltyCMS Static Publisher");

    const aboutHtml = await fs.readFile(path.join(testTargetDir, "about", "index.html"), "utf8");
    expect(aboutHtml).toContain("About Our Company");
    expect(await listPublishLeftovers(testTargetDir)).toEqual([]);
  });

  it("replaces an existing build and cleans up staging/backup directories", async () => {
    await publishStaticSite({ targetDir: testTargetDir });

    state.pages = [{ slug: "home", title: "Home v2", body: "second build" }];
    const second = await publishStaticSite({ targetDir: testTargetDir });

    expect(second.pagesPublished).toBe(1);
    const indexHtml = await fs.readFile(path.join(testTargetDir, "index.html"), "utf8");
    expect(indexHtml).toContain("Home v2");
    expect(indexHtml).not.toContain("Welcome to SveltyCMS");
    expect(await listPublishLeftovers(testTargetDir)).toEqual([]);
  });

  it("keeps the live build intact and cleans staging when publishing fails mid-flight", async () => {
    // Seed a known live build that a failed publish must not disturb.
    await fs.mkdir(testTargetDir, { recursive: true });
    await fs.writeFile(path.join(testTargetDir, "index.html"), "LIVE_V1", "utf8");
    state.findError = new Error("synthetic fetch failure");

    const result = await publishStaticSite({ targetDir: testTargetDir });

    expect(result.success).toBe(false);
    expect(result.pagesPublished).toBe(0);
    expect(result.routes).toEqual([]);
    expect(result.error).toContain("synthetic fetch failure");
    expect(await fs.readFile(path.join(testTargetDir, "index.html"), "utf8")).toBe("LIVE_V1");
    expect(await listPublishLeftovers(testTargetDir)).toEqual([]);
  });

  it("previews the route manifest without touching the live directory", async () => {
    // Pre-existing live build that a preview must never disturb.
    await fs.mkdir(testTargetDir, { recursive: true });
    await fs.writeFile(path.join(testTargetDir, "index.html"), "LIVE", "utf8");

    const result = await publishStaticSite({ targetDir: testTargetDir, dryRun: true });

    expect(result.success).toBe(true);
    expect(result.preview).toBe(true);
    expect(result.pagesPublished).toBe(2);
    expect(result.routes.map((r) => r.path).sort()).toEqual(["/", "/about"]);

    const live = await fs.readFile(path.join(testTargetDir, "index.html"), "utf8");
    expect(live).toBe("LIVE");
    expect(await listPublishLeftovers(testTargetDir)).toEqual([]);
  });

  it.each([
    {
      name: "escapes text fields and strips authored script tags",
      page: {
        slug: "home",
        title: "<script>alert(1)</script>",
        heroHeading: "Heading <b>bold</b>",
        body: '<p>ok</p><script>alert("x")</script>',
      },
      expectInHtml: [
        "&lt;script&gt;alert(1)&lt;/script&gt;",
        "Heading &lt;b&gt;bold&lt;/b&gt;",
        "<p>ok</p>",
      ],
      expectNotInHtml: ["<script>alert(1)</script>", 'alert("x")'],
    },
    {
      name: "drops event-handler attributes and javascript: URLs from body markup",
      page: {
        slug: "home",
        title: "Payload",
        body: '<p>safe</p><img src="x" onerror="alert(1)"><a href="javascript:alert(1)">click</a>',
      },
      expectInHtml: ["<p>safe</p>", '<img src="x"', ">click</a>"],
      expectNotInHtml: ["onerror", "javascript:"],
    },
  ])("$name", async ({ page, expectInHtml, expectNotInHtml }) => {
    state.pages = [page];

    const result = await publishStaticSite({ targetDir: testTargetDir });
    expect(result.success).toBe(true);

    const html = await readRouteHtml(testTargetDir, "/");
    for (const snippet of expectInHtml) expect(html).toContain(snippet);
    for (const snippet of expectNotInHtml) expect(html).not.toContain(snippet);
  });

  it.each([
    ["../../evil", "/evil"],
    ["..\\evil", "/---evil"],
    ["/absolute/evil", "/absolute/evil"],
    ["", "/"],
    [".", "/"],
    ["..", "/"],
    ["home", "/"],
    ["blog/post/", "/blog/post"],
    ["a//b", "/a/b"],
    ["Hello World", "/Hello-World"],
  ])("neutralizes slug %j to route %j", async (slug, expectedPath) => {
    state.pages = [{ slug, title: "T", body: "b" }];

    const result = await publishStaticSite({ targetDir: testTargetDir, dryRun: true });

    expect(result.success).toBe(true);
    expect(result.preview).toBe(true);
    expect(result.routes).toHaveLength(1);
    expect(result.routes[0]?.path).toBe(expectedPath);
    expect(result.routes[0]?.path).not.toMatch(/\.\.|\\/);
  });

  it("publishes nothing cleanly for an empty page set", async () => {
    state.pages = [];

    const result = await publishStaticSite({ targetDir: testTargetDir, dryRun: true });

    expect(result.success).toBe(true);
    expect(result.preview).toBe(true);
    expect(result.pagesPublished).toBe(0);
    expect(result.routes).toEqual([]);
  });

  it("uses last-wins semantics for duplicate slugs", async () => {
    state.pages = [
      { slug: "home", title: "First", body: "FIRST_BODY" },
      { slug: "home", title: "Second", body: "SECOND_BODY" },
    ];

    const result = await publishStaticSite({ targetDir: testTargetDir });

    expect(result.success).toBe(true);
    expect(result.pagesPublished).toBe(2);
    expect(result.routes.map((r) => r.path)).toEqual(["/", "/"]);

    const html = await readRouteHtml(testTargetDir, "/");
    expect(html).toContain("SECOND_BODY");
    expect(html).not.toContain("FIRST_BODY");
  });
});
