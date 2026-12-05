/**
 * @file tests/unit/scripts/audit-docs-site.test.ts
 * @description Fixture coverage for the deployed docs-site crawler.
 *
 * ### Features:
 * - Link and anchor extraction from rendered HTML
 * - URL normalization and docs-prefix scoping
 * - Internal 404 and missing-fragment detection
 * - Optional external-link probing with an injectable fetch
 */

import { describe, expect, it } from "vitest";
import {
  auditDocsSite,
  extractAnchors,
  extractLinks,
  isDocsUrl,
  normalizeStartPath,
  normalizeUrl,
  type AuditIssue,
} from "../../../scripts/check/audit-docs-site";

const BASE = "https://example.test";

function htmlResponse(html: string, status = 200): Response {
  return new Response(html, {
    status,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

function fixtureFetch(pages: Record<string, string>, statuses: Record<string, number> = {}) {
  return async (input: RequestInfo | URL): Promise<Response> => {
    const url = String(input);
    const status = statuses[url] ?? 200;
    if (status !== 200) return new Response("missing", { status });
    const html = pages[url];
    if (html === undefined) return new Response("missing", { status: 404 });
    return htmlResponse(html);
  };
}

function issueTypes(issues: AuditIssue[]): string[] {
  return issues.map((issue) => issue.type).sort();
}

describe("extractLinks", () => {
  it("extracts anchor and area hrefs and decodes entities", () => {
    const html = `
      <a href="/docs/a">A</a>
      <a class="x" href='/docs/b?x=1&amp;y=2'>B</a>
      <area href="/docs/c" />
      <a href="#skip">Skip</a>
    `;
    expect(extractLinks(html)).toEqual(["/docs/a", "/docs/b?x=1&y=2", "/docs/c", "#skip"]);
  });
});

describe("extractAnchors", () => {
  it("collects id and name attributes in lowercase", () => {
    const anchors = extractAnchors(
      '<h2 id="Present">x</h2><a name="Legacy"></a><div id="Other"></div>',
    );
    expect([...anchors]).toEqual(["present", "legacy", "other"]);
  });
});

describe("normalizeUrl", () => {
  it("resolves relative links and strips hash and query", () => {
    expect(normalizeUrl("./a?x=1#frag", `${BASE}/docs/page`)).toBe(`${BASE}/docs/a`);
    expect(normalizeUrl("/docs/", `${BASE}/docs`)).toBe(`${BASE}/docs`);
  });

  it("rejects non-http and empty links", () => {
    expect(normalizeUrl("#anchor", BASE)).toBeNull();
    expect(normalizeUrl("mailto:a@example.com", BASE)).toBeNull();
    expect(normalizeUrl("javascript:void(0)", BASE)).toBeNull();
  });
});

describe("normalizeStartPath", () => {
  it("normalizes Git Bash's Windows path conversion and relative prefixes", () => {
    expect(normalizeStartPath("C:/Program Files/Git/docs")).toBe("/docs");
    expect(normalizeStartPath("docs")).toBe("/docs");
    expect(normalizeStartPath("/docs")).toBe("/docs");
  });
});

describe("isDocsUrl", () => {
  it("scopes to the docs prefix on the same origin", () => {
    expect(isDocsUrl(`${BASE}/docs`, `${BASE}/docs`)).toBe(true);
    expect(isDocsUrl(`${BASE}/docs/reference/api`, `${BASE}/docs`)).toBe(true);
    expect(isDocsUrl(`${BASE}/docs-other`, `${BASE}/docs`)).toBe(false);
    expect(isDocsUrl("https://elsewhere.test/docs", `${BASE}/docs`)).toBe(false);
  });
});

describe("auditDocsSite", () => {
  it("reports internal 404s and missing fragments but accepts present anchors", async () => {
    const pages = {
      [`${BASE}/docs`]: `
        <a href="/docs/a">A</a>
        <a href="/docs/a#present">Present</a>
        <a href="/docs/a#missing">Missing</a>
        <a href="/docs/missing">Missing page</a>
      `,
      [`${BASE}/docs/a`]: '<h2 id="present">Present</h2>',
    };

    const result = await auditDocsSite({
      baseUrl: BASE,
      startPath: "/docs",
      fetchImpl: fixtureFetch(pages),
    });

    expect(result.pages).toBe(2);
    expect(issueTypes(result.issues)).toEqual(["fragment", "page"]);
    expect(result.issues.find((issue) => issue.type === "page")?.url).toBe(`${BASE}/docs/missing`);
    expect(result.issues.find((issue) => issue.type === "fragment")?.url).toBe(
      `${BASE}/docs/a#missing`,
    );
  });

  it("does not probe external links unless requested", async () => {
    const calls: string[] = [];
    const pages = {
      [`${BASE}/docs`]: '<a href="https://external.test/ok">External</a>',
    };
    const fetchImpl = async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input);
      calls.push(url);
      if (url === "https://external.test/ok") return htmlResponse("ok");
      return fixtureFetch(pages)(input);
    };

    const withoutExternal = await auditDocsSite({
      baseUrl: BASE,
      startPath: "/docs",
      fetchImpl,
    });
    expect(withoutExternal.issues).toHaveLength(0);
    expect(calls).not.toContain("https://external.test/ok");

    calls.length = 0;
    const withExternal = await auditDocsSite({
      baseUrl: BASE,
      startPath: "/docs",
      checkExternal: true,
      fetchImpl,
    });
    expect(withExternal.issues).toHaveLength(0);
    expect(calls).toContain("https://external.test/ok");
  });

  it("reports external failures when probing is enabled", async () => {
    const pages = {
      [`${BASE}/docs`]: '<a href="https://external.test/missing">External</a>',
    };
    const fetchImpl = async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input);
      if (url === "https://external.test/missing") return new Response("missing", { status: 404 });
      return fixtureFetch(pages)(input);
    };

    const result = await auditDocsSite({
      baseUrl: BASE,
      startPath: "/docs",
      checkExternal: true,
      fetchImpl,
    });
    expect(issueTypes(result.issues)).toEqual(["external"]);
  });

  it("checks same-origin links outside the docs prefix without crawling them", async () => {
    const pages = {
      [`${BASE}/docs`]: '<a href="/login">Login</a>',
      [`${BASE}/login`]: "<h1>Login</h1>",
    };

    const result = await auditDocsSite({
      baseUrl: BASE,
      startPath: "/docs",
      fetchImpl: fixtureFetch(pages),
    });
    expect(result.pages).toBe(1);
    expect(result.issues).toHaveLength(0);
  });
});
