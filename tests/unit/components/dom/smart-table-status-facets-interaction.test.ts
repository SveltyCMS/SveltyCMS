/**
 * @vitest-environment jsdom
 * @file tests/unit/components/dom/smart-table-status-facets-interaction.test.ts
 * @description Real DOM tests for the entry-list status facet chips.
 *
 * Guards the empty-collection case: facet maps often arrive as
 * `{ publish: 0, draft: 0, … }`, and rendering the group for keys-without-entries
 * produced a lone "ALL" chip above an empty table.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import SmartTableStatusFacets from "@components/ui/smart-table/smart-table-status-facets.svelte";
import { click, renderComponent } from "./render";

afterEach(() => {
  document.body.innerHTML = "";
});

describe("SmartTableStatusFacets", () => {
  it("renders nothing when every status count is zero", () => {
    const { target, cleanup } = renderComponent(SmartTableStatusFacets, {
      facets: { publish: 0, draft: 0, archive: 0 },
      active: "",
      onSelect: () => {},
    });
    try {
      expect(target.querySelector('[role="group"]')).toBeNull();
      expect(target.textContent?.trim()).toBe("");
    } finally {
      cleanup();
    }
  });

  it("renders the All reset plus chips that actually have entries", () => {
    const { target, cleanup } = renderComponent(SmartTableStatusFacets, {
      facets: { publish: 3, draft: 0 },
      active: "",
      onSelect: () => {},
    });
    try {
      const group = target.querySelector('[role="group"]');
      expect(group).not.toBeNull();
      expect(target.textContent).toMatch(/All/);
      expect(target.textContent).toMatch(/Published/);
      expect(target.textContent).not.toMatch(/Draft/);
    } finally {
      cleanup();
    }
  });

  it("keeps the reset visible while a status filter is active", async () => {
    const onSelect = vi.fn();
    const { target, cleanup } = renderComponent(SmartTableStatusFacets, {
      facets: { publish: 0 },
      active: "publish",
      onSelect,
    });
    try {
      const all = target.querySelector<HTMLButtonElement>('button[aria-label="All statuses"]');
      expect(all).not.toBeNull();
      expect(all).toHaveAttribute("aria-pressed", "false");

      await click(all);
      expect(onSelect).toHaveBeenCalledWith("");
    } finally {
      cleanup();
    }
  });

  it("keeps All equal to the sum of status buckets even when a status filter reduces totalItems", () => {
    const { target, cleanup } = renderComponent(SmartTableStatusFacets, {
      facets: { publish: 2, draft: 0, unpublish: 1, schedule: 0, archive: 0 },
      total: 2,
      active: "publish",
      onSelect: () => {},
    });
    try {
      const all = target.querySelector<HTMLButtonElement>('button[aria-label="All statuses"]');
      expect(all?.textContent?.replace(/\s+/g, " ").trim()).toBe("All(3)");
      expect(target.textContent).toMatch(/Published.*\(2\)/);
      expect(target.textContent).toMatch(/Unpublished.*\(1\)/);
    } finally {
      cleanup();
    }
  });

  it("falls back to total only while facets are empty and no status filter is active", () => {
    const { target: loadingTarget, cleanup: cleanupLoading } = renderComponent(
      SmartTableStatusFacets,
      {
        facets: {},
        total: 4,
        active: "",
        onSelect: () => {},
      },
    );
    try {
      const all = loadingTarget.querySelector<HTMLButtonElement>(
        'button[aria-label="All statuses"]',
      );
      expect(all?.textContent?.replace(/\s+/g, " ").trim()).toBe("All(4)");
    } finally {
      cleanupLoading();
    }

    const { target: filteredLoading, cleanup: cleanupFiltered } = renderComponent(
      SmartTableStatusFacets,
      {
        facets: {},
        total: 1,
        active: "publish",
        onSelect: () => {},
      },
    );
    try {
      const all = filteredLoading.querySelector<HTMLButtonElement>(
        'button[aria-label="All statuses"]',
      );
      expect(all?.textContent?.replace(/\s+/g, " ").trim()).toBe("All");
    } finally {
      cleanupFiltered();
    }
  });
});
