/**
 * @file tests/unit/security/input-sanitization.test.ts
 * @description Tests for the input sanitization utility and its XSS pre-check gate.
 *
 * Features:
 * - XSS vectors stripped from string values
 * - Safe HTML preserved
 * - Event handlers removed
 * - javascript:/vbscript:/data: URLs sanitized
 * - Nested/encoded vectors caught by `containsXssVector`
 * - Non-string values pass through unchanged
 * - `containsXssVector` is a superset of every dangerous vector class so the
 *   `sanitizeObject` pre-check can never skip sanitization on a false negative
 */

import { describe, it, expect } from "vitest";
import {
  sanitizeString,
  sanitizeObject,
  containsXssVector,
} from "@src/utils/security/input-sanitizer";

describe("sanitizeString", () => {
  it("strips script tags with content", () => {
    const result = sanitizeString('hello<script>alert("xss")</script>world');
    expect(result).toBe("helloworld");
  });

  it("strips iframe tags", () => {
    const result = sanitizeString('<iframe src="https://evil.com"></iframe>');
    expect(result).toBe("");
  });

  it("strips object tags", () => {
    const result = sanitizeString('<object data="evil.swf"></object>');
    expect(result).toBe("");
  });

  it("strips embed tags", () => {
    const result = sanitizeString('<embed src="evil.svg" />');
    expect(result).toBe("");
  });

  it("removes event handlers (onclick, onload, onerror)", () => {
    const result = sanitizeString('<p onclick="alert(1)">Click</p>');
    expect(result).toBe("<p>Click</p>");
  });

  it("removes javascript: URLs in href", () => {
    const result = sanitizeString('<a href="javascript:alert(1)">link</a>');
    expect(result).toBe("<a>link</a>");
  });

  it("removes javascript: URLs in src", () => {
    const result = sanitizeString('<img src="javascript:alert(1)" />');
    expect(result).toBe("<img />");
  });

  it("removes entity-encoded javascript: URLs", () => {
    expect(sanitizeString('<a href="&#106;avascript:alert(1)">link</a>')).toBe("<a>link</a>");
    expect(sanitizeString('<a href="javascript&colon;alert(1)">link</a>')).toBe("<a>link</a>");
  });

  it("does not let non-allowlisted tags survive", () => {
    expect(sanitizeString('<custom-element onclick="x()">t</custom-element>')).toBe("t");
  });

  it("preserves safe HTML tags", () => {
    const input = "<p><strong>Safe</strong> <em>content</em></p>";
    const result = sanitizeString(input);
    // The safe tags (p, strong, em) should be preserved — DANGEROUS_TAGS_RE doesn't include them
    expect(result).toContain("<p>");
    expect(result).toContain("<strong>");
    expect(result).toContain("Safe");
  });

  it("strips dangerous tags but keeps safe ones mixed", () => {
    const input = "<div><script>evil()</script><p>hello <b>world</b></p></div>";
    const result = sanitizeString(input);
    expect(result).not.toContain("<script>");
    expect(result).toContain("<p>");
    expect(result).toContain("<b>");
    expect(result).toContain("hello");
  });

  it("handles null/empty input", () => {
    expect(sanitizeString("")).toBe("");
  });

  it("returns clean large payloads by reference (>100k chars)", () => {
    const large = "a".repeat(100_001);
    expect(sanitizeString(large)).toBe(large);
  });

  it("sanitizes large payloads containing XSS vectors (>100k chars)", () => {
    const prefix = "a".repeat(100_000);
    const result = sanitizeString(`${prefix}<script>alert(1)</script>`);
    expect(result).not.toContain("<script");
    expect(result).toContain(prefix);
  });

  it("removes onmouseover handler", () => {
    const result = sanitizeString('<span onmouseover="alert(1)">hover</span>');
    expect(result).toBe("<span>hover</span>");
  });

  it("strips data:text/html URIs in src", () => {
    const result = sanitizeString(
      '<iframe src="data:text/html,<script>alert(1)</script>"></iframe>',
    );
    // IFRAME tag itself is stripped, but data URI should be caught too
    expect(result).toBe("");
  });
});

describe("sanitizeObject", () => {
  it("sanitizes all string values in a nested object", () => {
    const input = {
      title: "Hello<script>alert(1)</script>",
      body: '<p onclick="evil()">Safe text</p>',
      meta: { description: '<iframe src="x"></iframe>nested' },
    };
    const result = sanitizeObject(input);
    expect(result.title).not.toContain("<script>");
    expect(result.body).not.toContain("onclick");
    expect(result.meta.description).not.toContain("<iframe>");
    expect(result.title).toBe("Hello");
    expect(result.body).toBe("<p>Safe text</p>");
    expect(result.meta.description).toBe("nested");
  });

  it("sanitizes arrays of objects", () => {
    const input = [{ name: '<b onclick="x()">bold</b>' }, { name: "<script>evil()</script>clean" }];
    const result = sanitizeObject(input);
    expect(result[0].name).not.toContain("onclick");
    expect(result[1].name).not.toContain("<script>");
    expect(result[0].name).toBe("<b>bold</b>");
    expect(result[1].name).toBe("clean");
  });

  it("passes non-string values through unchanged", () => {
    const input = { num: 42, bool: true, nil: null, arr: [1, 2, 3] };
    const result = sanitizeObject(input);
    expect(result.num).toBe(42);
    expect(result.bool).toBe(true);
    expect(result.nil).toBeNull();
    expect(result.arr).toEqual([1, 2, 3]);
  });

  it("handles deeply nested objects (max depth 20)", () => {
    let deep: any = { value: "<script>deep</script>" };
    let current = deep;
    for (let i = 0; i < 15; i++) {
      current.nested = { value: "<script>nested</script>" };
      current = current.nested;
    }
    const result = sanitizeObject(deep);
    expect(result.value).toBe("");
  });

  it("sanitizes strings that contain data: URIs (was a pre-check gap)", () => {
    const out = sanitizeObject({ desc: '<img src="data:text/html;base64,PHNjcmlwdD4=">' });
    expect(JSON.stringify(out)).not.toContain("data:text/html");
  });

  it("returns objects unchanged when no vector is present", () => {
    const input = { a: "hello", b: { c: "world" } };
    expect(sanitizeObject(input)).toBe(input);
  });

  it("sanitizes large (>100KB) strings containing XSS vectors", () => {
    const prefix = "a".repeat(100_000);
    const out = sanitizeObject({ body: `${prefix}<script>alert(1)</script>` });
    expect(out.body).not.toContain("<script");
    expect(out.body).toContain(prefix);
  });
});

describe("containsXssVector — URL schemes", () => {
  it.each([
    ["plain javascript:", 'href="javascript:alert(1)"'],
    ["whitespace-injected javascript:", "java\tscript:alert(1)"],
    ["vbscript:", 'href="vbscript:msgbox(1)"'],
    ["data:text/html", "data:text/html;base64,PHNjcmlwdD4="],
    ["data:image/svg+xml", "data:image/svg+xml;base64,PHN2Zz4="],
    ["entity-encoded javascript:", '<a href="&#106;avascript:alert(1)">x</a>'],
    ["named-entity colon:", "javascript&colon;alert(1)"],
    ["entity-encoded script tag:", "<scr&#105;pt>alert(1)</scr&#105;pt>"],
  ])("detects %s", (_label, input) => {
    expect(containsXssVector(input)).toBe(true);
  });
});

describe("containsXssVector — event handlers", () => {
  it.each([
    ["onclick", "onclick=alert(1)"],
    ["onload", "onload=alert(1)"],
    ["onfocus", "onfocus=alert(1)"],
    ["ontoggle", "ontoggle=alert(1)"],
    ["onmouseover", "onmouseover=alert(1)"],
  ])("detects %s (not just the old four)", (_label, input) => {
    expect(containsXssVector(input)).toBe(true);
  });
});

describe("containsXssVector — dangerous containers", () => {
  it.each([
    ["script", "<script>alert(1)</script>"],
    ["iframe", '<iframe src="x"></iframe>'],
    ["svg use", '<svg><use href="data:image/svg+xml,..."></svg>'],
    ["object", '<object data="//evil.com/x.swf"></object>'],
    ["base", '<base href="https://evil.com/">'],
    ["meta refresh", '<meta http-equiv="refresh" content="0;url=https://evil.com">'],
    ["embed", '<embed src="//evil.com/x.swf">'],
    ["form", '<form action="https://evil.com">'],
    ["style", "<style>body{display:none}</style>"],
    ["template", "<template><img src=x></template>"],
  ])("detects %s", (_label, input) => {
    expect(containsXssVector(input)).toBe(true);
  });
});

describe("containsXssVector — harmless input", () => {
  it.each([
    ["safe HTML", "<p>Hello world</p>"],
    ["plain text", "Content for item… plain"],
    ["data attribute", 'data-id="123"'],
    ["data- prefix with colon", "data-id: 123"],
    ["empty string", ""],
  ])("returns false for %s", (_label, input) => {
    expect(containsXssVector(input)).toBe(false);
  });
});
