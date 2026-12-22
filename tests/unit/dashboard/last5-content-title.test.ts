/**
 * @file tests/unit/dashboard/last5-content-title.test.ts
 * @description Unit tests for the recent-content title fallback resolution.
 */

import { describe, expect, it } from "vitest";
import { resolveContentTitle } from "@src/routes/(app)/dashboard/widgets/last5-content/title";

describe("resolveContentTitle", () => {
  it("returns a plain string title as-is", () => {
    expect(resolveContentTitle({ title: "Home" })).toBe("Home");
    expect(resolveContentTitle({ title: "  " })).toBe("Untitled");
  });

  it("falls back through name, label, slug and path before Untitled", () => {
    expect(resolveContentTitle({ name: "Ada Lovelace" })).toBe("Ada Lovelace");
    expect(resolveContentTitle({ label: "Marketing" })).toBe("Marketing");
    expect(resolveContentTitle({ slug: "ada-lovelace" })).toBe("ada-lovelace");
    expect(resolveContentTitle({ path: "/team/ada" })).toBe("/team/ada");
    expect(resolveContentTitle({})).toBe("Untitled");
  });

  it("prefers earlier fields when several are present", () => {
    expect(
      resolveContentTitle({ title: "Title", name: "Name", label: "Label", slug: "slug" }),
    ).toBe("Title");
    expect(resolveContentTitle({ name: "Name", label: "Label" })).toBe("Name");
  });

  it("resolves localized field objects using the active language", () => {
    const item = { name: { en: "Ada", de: "Ada-DE" } };
    expect(resolveContentTitle(item, "de")).toBe("Ada-DE");
    expect(resolveContentTitle(item, "en")).toBe("Ada");
    expect(resolveContentTitle(item)).toBe("Ada");
  });

  it("falls back to English then the first non-empty value for localized objects", () => {
    const item = { title: { fr: "Bonjour", es: "Hola" } };
    expect(resolveContentTitle(item, "de")).toBe("Bonjour");
    expect(resolveContentTitle(item)).toBe("Bonjour");
  });

  it("handles a null or missing item", () => {
    expect(resolveContentTitle(null)).toBe("Untitled");
    expect(resolveContentTitle(undefined)).toBe("Untitled");
  });
});
