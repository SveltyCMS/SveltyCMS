/**
 * @vitest-environment jsdom
 * @file tests/unit/components/dom/live-preview-permissions.test.ts
 * @description Real DOM tests for Live Preview field-write permission enforcement.
 *
 * Features:
 * - denied document updates never reach the form, autosave or toast feedback
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { User } from "@auth/types";
import type { CollectionEntry, Schema } from "@src/content/types";

const h = vi.hoisted(() => ({
  pageData: { fieldWriteDenied: ["title"] as string[] },
  fetchLicense: vi.fn(),
  saveEntry: vi.fn(),
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
  },
}));

vi.mock("$app/state", () => ({
  page: { data: h.pageData, url: new URL("http://localhost/pages/entry-1") },
}));

vi.mock("@src/stores/toast.svelte.ts", () => ({ toast: h.toast }));
vi.mock("@utils/entry-actions", () => ({ saveEntry: h.saveEntry }));

vi.mock("@src/plugins/editable-website/license-gate", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@src/plugins/editable-website/license-gate")>();
  return { ...actual, fetchEditableWebsiteLicense: h.fetchLicense };
});

vi.mock("@src/stores/global-settings.svelte", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@src/stores/global-settings.svelte")>();
  return {
    ...actual,
    publicEnv: {
      ...actual.publicEnv,
      HOST_DEV: "http://localhost:5173",
      HOST_PROD: "http://localhost:5173",
    },
  };
});

import LivePreview from "@src/plugins/editable-website/live-preview.svelte";
import { renderComponent, settle } from "./render";

const collection = {
  _id: "collection-pages",
  livePreview: "http://localhost:5173/{slug}?lang={lang}",
} as Schema;
const entry = { _id: "entry-1", title: "Old", slug: "home" } as CollectionEntry;

function mountLivePreview() {
  return renderComponent(LivePreview, {
    collection,
    contentLanguage: "en",
    currentCollectionValue: entry,
    tenantId: "tenant-1",
    user: {} as User,
  });
}

function sendPreviewMessage(data: Record<string, unknown>): void {
  window.dispatchEvent(new MessageEvent("message", { origin: "http://localhost:5173", data }));
}

describe("Live Preview field-write permissions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.pageData.fieldWriteDenied = ["title"];
    localStorage.removeItem("svelty:preview:autosave");
    h.fetchLicense.mockResolvedValue({ active: false, daysRemaining: null });
    h.saveEntry.mockResolvedValue(true);
  });

  it("ignores denied document updates and applies writable fields", async () => {
    const instance = mountLivePreview();
    const onPreviewUpdate = vi.fn();
    document.addEventListener("svelty:preview-update", onPreviewUpdate);
    await settle();

    try {
      sendPreviewMessage({
        type: "svelty:document:update",
        collection: "pages",
        fieldName: "title",
        document: "New",
      });
      await settle();

      expect(onPreviewUpdate).not.toHaveBeenCalled();
      expect(h.toast.info).not.toHaveBeenCalled();

      sendPreviewMessage({
        type: "svelty:document:update",
        collection: "pages",
        fieldName: "slug",
        document: "new-home",
      });
      await settle();

      expect(onPreviewUpdate).toHaveBeenCalledTimes(1);
      const update = onPreviewUpdate.mock.calls[0]?.[0] as CustomEvent<{
        data: Record<string, unknown>;
      }>;
      expect(update.detail.data).toEqual({ ...entry, slug: "new-home" });
      expect(h.toast.info).toHaveBeenCalledTimes(1);
    } finally {
      document.removeEventListener("svelty:preview-update", onPreviewUpdate);
      instance.cleanup();
    }
  });

  it("only focuses fields the actor may write", async () => {
    const instance = mountLivePreview();
    const focusedFields: string[] = [];
    const onFocusField = (event: Event) => {
      const customEvent = event as CustomEvent<{ fieldName: string }>;
      focusedFields.push(customEvent.detail.fieldName);
    };
    document.addEventListener("svelty:focus-field", onFocusField);
    await settle();

    try {
      sendPreviewMessage({
        type: "svelty:field:click",
        collection: "pages",
        fieldName: "title",
      });
      sendPreviewMessage({
        type: "svelty:field:click",
        collection: "pages",
        fieldName: "slug",
      });
      await settle();

      expect(focusedFields).toEqual(["slug"]);
    } finally {
      document.removeEventListener("svelty:focus-field", onFocusField);
      instance.cleanup();
    }
  });

  it("skips preview saves when every submitted field is denied", async () => {
    localStorage.setItem("svelty:preview:autosave", "1");
    const instance = mountLivePreview();
    const onPreviewUpdate = vi.fn();
    document.addEventListener("svelty:preview-update", onPreviewUpdate);
    await settle();

    try {
      vi.useFakeTimers();
      sendPreviewMessage({
        type: "svelty:save",
        collection: "pages",
        data: { title: "New" },
      });

      expect(onPreviewUpdate).not.toHaveBeenCalled();
      expect(h.toast.info).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(900);
      expect(h.saveEntry).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("svelty:preview-update", onPreviewUpdate);
      instance.cleanup();
      vi.useRealTimers();
    }
  });

  it("applies only writable top-level fields from preview saves", async () => {
    localStorage.setItem("svelty:preview:autosave", "1");
    const instance = mountLivePreview();
    const previewUpdates: CustomEvent<{ data: Record<string, unknown> }>[] = [];
    const onPreviewUpdate = (event: Event) => {
      previewUpdates.push(event as CustomEvent<{ data: Record<string, unknown> }>);
    };
    document.addEventListener("svelty:preview-update", onPreviewUpdate);
    await settle();

    try {
      vi.useFakeTimers();
      sendPreviewMessage({
        type: "svelty:save",
        collection: "pages",
        data: { title: "New", slug: "new-home" },
      });

      const expectedUpdate = { ...entry, title: "Old", slug: "new-home" };
      expect(previewUpdates).toHaveLength(1);
      expect(previewUpdates[0]?.detail.data).toEqual(expectedUpdate);
      expect(h.toast.info).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(900);
      expect(h.saveEntry).toHaveBeenCalledWith(expectedUpdate, false, { silent: true });
    } finally {
      document.removeEventListener("svelty:preview-update", onPreviewUpdate);
      instance.cleanup();
      vi.useRealTimers();
    }
  });
});
