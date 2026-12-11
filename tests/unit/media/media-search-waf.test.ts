/**
 * @file tests/unit/media/media-search-waf.test.ts
 * @description MEDIA-04 — an apostrophe in a media search box is not an attack.
 *
 * The WAF payload scanner treats any apostrophe as critical SQLi and the
 * response service IP-blocks on critical. Free-text search is parameterized, so
 * the read-surface classifier must scan the path strictly while treating the
 * query string with the URL rules (keyword/XSS only, never the quote heuristic).
 */

import { describe, expect, it } from "vitest";
import { scanPayload } from "@src/services/security/threat-scan";
import { scanReadSurface } from "@utils/security/read-surface";

describe("scanReadSurface — free-text search", () => {
  it("documents the raw payload scanner's apostrophe false positive", () => {
    expect(scanPayload("O'Neil")).toBe("critical");
  });

  it("allows an apostrophe in the gallery search query", () => {
    expect(scanReadSurface("/mediagallery", "?q=O'Neil")).toBe("none");
    expect(scanReadSurface("/mediagallery", "?q=O%27Neil")).toBe("none");
    expect(scanReadSurface("/api/media/search", "?filename=D%27Angelo.pdf")).toBe("none");
  });

  it("does not run SQL-keyword heuristics on free-text search", () => {
    expect(scanReadSurface("/mediagallery", "?q=union%20select%20from")).toBe("none");
  });

  it("still flags a dangerous pathname and traversal", () => {
    expect(scanReadSurface("/api/media/../../etc/passwd", "")).not.toBe("none");
    expect(scanReadSurface("/api/media/<script>alert(1)</script>", "")).not.toBe("none");
  });
});
