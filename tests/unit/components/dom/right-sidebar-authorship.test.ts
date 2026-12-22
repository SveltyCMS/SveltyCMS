/**
 * @vitest-environment jsdom
 * @file tests/unit/components/dom/right-sidebar-authorship.test.ts
 * @description Entry authorship in the right sidebar resolves co-authors without
 * the `user:read` grant that the client `/api/user/:id` lookup requires.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import RightSidebar from "@src/components/right-sidebar.svelte";
import { collections } from "@src/stores/collection-store.svelte";
import type { Schema } from "@src/content/types";
import { page } from "../../mocks/$app/state";
import { renderComponent, settle, type RenderedComponent } from "./render";

const CURRENT_USER_UUID = "11111111-2222-4333-8444-555555555555";
const OTHER_USER_UUID = "abcdef12-3456-4789-8abc-def012345678";

describe("RightSidebar authorship", () => {
  let rendered: RenderedComponent | null = null;

  beforeEach(() => {
    page.data = {
      layoutUser: {
        _id: CURRENT_USER_UUID,
        username: "ada-editor",
        role: "editor",
        permissions: [],
      },
      canReadUsers: false,
      isAdmin: false,
      authorNames: { [OTHER_USER_UUID]: "Admin Grace" },
    };
    collections.mode = "edit";
    collections.active = {
      _id: "col-posts",
      name: "Posts",
      slug: "posts",
      icon: "mdi:file-document",
      fields: [],
      permissions: {
        editor: { create: true, read: true, write: true, delete: true },
      },
    } as unknown as Schema;
    collections.setCollectionValue({
      _id: "entry-1",
      status: "draft",
      createdBy: OTHER_USER_UUID,
      updatedBy: CURRENT_USER_UUID,
    });
  });

  afterEach(() => {
    rendered?.cleanup();
    rendered = null;
  });

  it("shows the resolved display name instead of a shortened id for co-authors", async () => {
    rendered = renderComponent(RightSidebar);
    await settle();

    const text = rendered.target.textContent ?? "";
    expect(text).toContain("Admin Grace");
    expect(text).toContain("ada-editor");
    expect(text).not.toContain("User abcdef12...");
    expect(text).not.toContain(OTHER_USER_UUID);
  });

  it("falls back to the shortened id when no name resolves", async () => {
    page.data = {
      ...page.data,
      authorNames: {},
    };

    rendered = renderComponent(RightSidebar);
    await settle();

    const text = rendered.target.textContent ?? "";
    expect(text).toContain("User abcdef12...");
    expect(text).not.toContain(OTHER_USER_UUID);
  });

  it("honors server-resolved role capabilities instead of direct user.permissions", async () => {
    // Editor role grants reach the client as layout flags; `user.permissions`
    // itself only holds direct user-level grants (empty for role-based Editors).
    page.data = {
      ...page.data,
      canPublish: true,
      canDeleteContent: true,
    };

    rendered = renderComponent(RightSidebar);
    await settle();

    const publishToggle = rendered.target.querySelector<HTMLButtonElement>('[role="switch"]');
    expect(publishToggle).not.toBeNull();
    expect(publishToggle).toBeEnabled();
    expect(rendered.target.textContent ?? "").not.toContain("Requires publish permission");

    const deleteButton = Array.from(
      rendered.target.querySelectorAll<HTMLButtonElement>("button"),
    ).find((button) => /delete/i.test(button.textContent ?? ""));
    expect(deleteButton).toBeDefined();
    expect(deleteButton).toBeEnabled();
  });

  it("disables delete when the role lacks content:delete", async () => {
    page.data = {
      ...page.data,
      canPublish: false,
      canDeleteContent: false,
    };

    rendered = renderComponent(RightSidebar);
    await settle();

    const deleteButton = Array.from(
      rendered.target.querySelectorAll<HTMLButtonElement>("button"),
    ).find((button) => /delete/i.test(button.textContent ?? ""));
    expect(deleteButton).toBeDefined();
    expect(deleteButton).toBeDisabled();
  });
});
