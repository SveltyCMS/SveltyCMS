/**
 * @vitest-environment jsdom
 * @file tests/unit/components/dom/media-widget-selection-dirty.test.ts
 * @description Real DOM regression test for the media widget dirty-state gate.
 *
 * Symptom (retest 2026-12-26): adding only a photo to an existing entry left the
 * status at "All changes saved" and pressing Save sent no request. The form's
 * dirty tracker only arms on native input/change events; the picker confirm,
 * remove and reorder actions write the bound value programmatically, so the
 * change was never reported. `commitSelection()` now marks the interaction.
 *
 * ### Features:
 * - mounts `MediaUploadInput` with a cached media asset
 * - removes the asset through the real Remove button
 * - asserts the store's interaction gate (and therefore the Save button) arms
 * - asserts the bound value is cleared back to `null`
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import MediaUploadInput from "@src/widgets/core/media-upload/input.svelte";
import { primeMediaCacheEntry, resetMediaCache } from "@src/widgets/core/media-upload/media-cache";
import { collections } from "@src/stores/collection-store.svelte";
import { click, renderComponent, settle } from "./render";

vi.mock("$app/state", () => ({
  page: {
    data: {
      tenantId: "test-tenant",
      pluginStates: {},
      csrfToken: "csrf-token",
    },
  },
}));

vi.mock("$app/env", () => import("./mocks/app-env"));

const field = {
  label: "Image",
  db_fieldName: "image",
  translated: false,
  required: false,
  multiupload: false,
  widget: { Name: "MediaUpload" },
  collection: "pages",
} as unknown as Record<string, unknown>;

describe("MediaUploadInput selection marks the form dirty", () => {
  beforeEach(() => {
    resetMediaCache();
    collections.resetChanges();
    collections.activeValue = { image: "m1" };
    collections.setInitialSnapshot({ image: "m1" });
    primeMediaCacheEntry(
      "m1",
      {
        _id: "m1",
        filename: "m1.jpg",
        mimeType: "image/jpeg",
        url: "/files/original/m1.jpg",
        size: 1024,
      },
      {
        _id: "m1",
        name: "m1.jpg",
        type: "image/jpeg",
        size: 1024,
        url: "/files/original/m1.jpg",
        thumbnailUrl: "/files/original/m1.jpg",
      } as never,
    );
  });

  afterEach(() => {
    collections.resetChanges();
    resetMediaCache();
  });

  it("arms the interaction gate and clears the bound value when an asset is removed", async () => {
    const { target, cleanup } = renderComponent(MediaUploadInput, {
      field,
      value: "m1",
    } as never);
    try {
      await settle();
      await vi.waitFor(() => {
        expect(target.textContent).toContain("m1.jpg");
      });

      // Opening the entry did not mark the form dirty.
      expect(collections.interacted).toBe(false);

      const removeButton = target.querySelector<HTMLButtonElement>('button[aria-label="Remove"]');
      expect(removeButton).not.toBeNull();
      await click(removeButton);
      await settle();

      expect(collections.interacted).toBe(true);
      expect((collections.activeValue as Record<string, unknown> | undefined)?.image).toBeNull();
    } finally {
      cleanup();
    }
  });
});
