/**
 * @vitest-environment jsdom
 * @file tests/unit/components/dom/header-edit-interaction.test.ts
 * @description Real DOM interaction tests for HeaderEdit mobile showMore drawer.
 *
 * Features:
 * - Mobile `showMore` Publish `<Toggle>` is disabled when `!canPublish` and enabled when `canPublish`
 * - `getDisplayName` truncates non-current UUIDs (`User <8 chars>...`)
 * - `getDisplayName` resolves the current user's name when `value === user._id`
 * - `getDisplayName` resolves co-authors from the server-provided `authorNames` map
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CollectionEntry, Schema } from "@src/content/types";

interface MockPageUser {
  _id: string;
  username: string;
  role: string;
  permissions: string[];
}

interface MockPageDataShape {
  user: MockPageUser;
  layoutUser: MockPageUser;
  isAdmin: boolean;
  authorNames?: Record<string, string>;
  canPublish?: boolean;
  canDeleteContent?: boolean;
}

const mockPageData = vi.hoisted(() => ({
  data: {
    user: {
      _id: "11111111-2222-4333-8444-555555555555",
      username: "ada-editor",
      role: "editor",
      permissions: [] as string[],
    },
    layoutUser: {
      _id: "11111111-2222-4333-8444-555555555555",
      username: "ada-editor",
      role: "editor",
      permissions: [] as string[],
    },
    isAdmin: false,
  } as MockPageDataShape,
}));

vi.mock("$app/state", () => ({
  page: {
    url: new URL("http://localhost/en/collection/posts/entry-1"),
    params: {},
    get data() {
      return mockPageData.data;
    },
  },
}));

vi.mock("@src/components/collection-display/translation-status.svelte", () => ({
  default: () => {},
}));

import HeaderEdit from "@src/components/header-edit.svelte";
import { collections, setCollectionValue } from "@src/stores/collection-store.svelte";
import { screen } from "@src/stores/screen-size-store.svelte";
import { ui } from "@src/stores/ui-store.svelte";
import { click, renderComponent, settle, type RenderedComponent } from "./render";

const CURRENT_USER_UUID = "11111111-2222-4333-8444-555555555555";
const OTHER_USER_UUID = "abcdef12-3456-4789-8abc-def012345678";

function configureMobileEdit(entryOverrides: Partial<CollectionEntry> = {}): void {
  screen.width = 390;
  ui.state.rightSidebar = "hidden";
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
  setCollectionValue({
    _id: "entry-1",
    status: "draft",
    createdBy: OTHER_USER_UUID,
    updatedBy: CURRENT_USER_UUID,
    ...entryOverrides,
  } as CollectionEntry);
}

describe("HeaderEdit (mobile showMore & authorship)", () => {
  let rendered: RenderedComponent | null = null;

  beforeEach(() => {
    mockPageData.data = {
      user: {
        _id: CURRENT_USER_UUID,
        username: "ada-editor",
        role: "editor",
        permissions: [],
      },
      layoutUser: {
        _id: CURRENT_USER_UUID,
        username: "ada-editor",
        role: "editor",
        permissions: [],
      },
      isAdmin: false,
    };
    configureMobileEdit();
  });

  afterEach(() => {
    rendered?.cleanup();
    rendered = null;
    screen.width = 1280;
  });

  it("disables the mobile showMore publish Toggle when !canPublish and enables it when canPublish", async () => {
    // Without content:publish and not admin -> disabled
    rendered = renderComponent(HeaderEdit);
    await settle();

    const showMoreBtn = rendered.target.querySelector<HTMLButtonElement>(
      'button[aria-label="Show more"]',
    );
    expect(showMoreBtn).not.toBeNull();
    await click(showMoreBtn);

    const disabledToggle = rendered.target.querySelector<HTMLButtonElement>('[role="switch"]');
    expect(disabledToggle).not.toBeNull();
    expect(disabledToggle).toBeDisabled();

    rendered.cleanup();
    rendered = null;

    // Grant content:publish permission -> enabled
    mockPageData.data = {
      ...mockPageData.data,
      user: { ...mockPageData.data.user, permissions: ["content:publish"] },
      layoutUser: { ...mockPageData.data.layoutUser, permissions: ["content:publish"] },
    };
    configureMobileEdit();

    rendered = renderComponent(HeaderEdit);
    await settle();
    await click(rendered.target.querySelector<HTMLButtonElement>('button[aria-label="Show more"]'));

    const enabledToggle = rendered.target.querySelector<HTMLButtonElement>('[role="switch"]');
    expect(enabledToggle).not.toBeNull();
    expect(enabledToggle).toBeEnabled();
  });

  it("enables publish for a role-based editor when the server resolves canPublish", async () => {
    // Regression: user.permissions only carries direct grants; the Editor role's
    // content:publish grant arrives through the layout's server-resolved flag.
    mockPageData.data = {
      ...mockPageData.data,
      user: { ...mockPageData.data.user, permissions: [] },
      layoutUser: { ...mockPageData.data.layoutUser, permissions: [] },
      canPublish: true,
    };
    configureMobileEdit();

    rendered = renderComponent(HeaderEdit);
    await settle();
    await click(rendered.target.querySelector<HTMLButtonElement>('button[aria-label="Show more"]'));

    const toggle = rendered.target.querySelector<HTMLButtonElement>('[role="switch"]');
    expect(toggle).not.toBeNull();
    expect(toggle).toBeEnabled();
  });

  it("truncates non-current user UUIDs and resolves the current user name", async () => {
    rendered = renderComponent(HeaderEdit);
    await settle();

    await click(rendered.target.querySelector<HTMLButtonElement>('button[aria-label="Show more"]'));

    expect(rendered.target.textContent).toContain("Created by: User abcdef12...");
    expect(rendered.target.textContent).not.toContain(OTHER_USER_UUID);
    expect(rendered.target.textContent).toContain("Last updated by: ada-editor");
    expect(rendered.target.textContent).not.toContain(CURRENT_USER_UUID);
  });

  it("resolves co-author display names from the server-provided authorNames map", async () => {
    mockPageData.data = {
      ...mockPageData.data,
      authorNames: { [OTHER_USER_UUID]: "Admin Grace" },
    };

    rendered = renderComponent(HeaderEdit);
    await settle();

    await click(rendered.target.querySelector<HTMLButtonElement>('button[aria-label="Show more"]'));

    expect(rendered.target.textContent).toContain("Created by: Admin Grace");
    expect(rendered.target.textContent).not.toContain("User abcdef12...");
    expect(rendered.target.textContent).not.toContain(OTHER_USER_UUID);
  });
});
