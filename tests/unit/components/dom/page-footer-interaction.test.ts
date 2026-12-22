/**
 * @vitest-environment jsdom
 * @file tests/unit/components/dom/page-footer-interaction.test.ts
 * @description Entry metadata footer used when the desktop right sidebar is hidden.
 *
 * Covers:
 * - created/updated timestamps and their authors
 * - server-resolved `authorNames` map for another user's UUID + shortened-id fallback
 * - revision count from route data
 * - no metadata outside edit/create/modify modes
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import PageFooter from "@src/components/page-footer.svelte";
import { collections } from "@src/stores/collection-store.svelte";
import { page } from "../../mocks/$app/state";
import { renderComponent, settle, type RenderedComponent } from "./render";

const OTHER_USER_UUID = "abcdef12-3456-4789-8abc-def012345678";

describe("PageFooter entry metadata", () => {
  let rendered: RenderedComponent | null = null;

  beforeEach(() => {
    page.data = {
      user: { _id: "u1", username: "editor", email: "editor@example.com" },
      revisions: [{ _id: "r1" }, { _id: "r2" }],
    };
  });

  afterEach(() => {
    rendered?.cleanup();
    rendered = null;
  });

  it("renders created/updated authors and the revision count in edit mode", async () => {
    collections.setMode("edit");
    collections.setCollectionValue({
      _id: "entry-1",
      createdAt: "2026-01-02T10:00:00.000Z",
      updatedAt: "2026-01-03T11:30:00.000Z",
      createdBy: "alice",
      updatedBy: "bob",
    });

    rendered = renderComponent(PageFooter);
    await settle();

    const text = rendered.target.textContent ?? "";
    expect(text).toContain("alice");
    expect(text).toContain("bob");
    expect(text).toMatch(/Ver\./);
    expect(text).toContain("2");
  });

  it("renders nothing in view mode", async () => {
    collections.setMode("view");
    collections.setCollectionValue({ _id: "entry-1", createdAt: "2026-01-02T10:00:00.000Z" });

    rendered = renderComponent(PageFooter);
    await settle();

    expect(rendered.target.textContent?.trim()).toBe("");
  });

  it("resolves another user's UUID through the server-provided authorNames map", async () => {
    page.data = {
      user: { _id: "u1", username: "editor", email: "editor@example.com" },
      revisions: [],
      authorNames: { [OTHER_USER_UUID]: "Administrator" },
    };
    collections.setMode("edit");
    collections.setCollectionValue({
      _id: "entry-2",
      createdAt: "2026-01-02T10:00:00.000Z",
      updatedAt: "2026-01-03T11:30:00.000Z",
      createdBy: OTHER_USER_UUID,
      updatedBy: OTHER_USER_UUID,
    });

    rendered = renderComponent(PageFooter);
    await settle();

    const text = rendered.target.textContent ?? "";
    expect(text).toContain("Administrator");
    expect(text).not.toContain("User abcdef12");
    expect(text).not.toContain(OTHER_USER_UUID);
  });

  it("falls back to a shortened id when an old author no longer resolves", async () => {
    collections.setMode("edit");
    collections.setCollectionValue({
      _id: "entry-3",
      createdAt: "2026-01-02T10:00:00.000Z",
      updatedAt: "2026-01-03T11:30:00.000Z",
      createdBy: OTHER_USER_UUID,
      updatedBy: "u1",
    });

    rendered = renderComponent(PageFooter);
    await settle();

    const text = rendered.target.textContent ?? "";
    expect(text).toContain("User abcdef12…");
    expect(text).not.toContain(OTHER_USER_UUID);
    expect(text).toContain("editor");
  });
});
