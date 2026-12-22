/**
 * @vitest-environment jsdom
 * @file tests/unit/utils/site-preview-bridge.test.ts
 * @description Outbound postMessage targeting for the site preview bridge:
 * explicit target origins, the detected parent origin, and the frame's own
 * origin fallback, including the Chromium `ancestorOrigins` hint.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  postDocumentUpdate,
  postFieldClick,
  postPreviewSave,
} from "@src/utils/site-preview-bridge";

const parentDescriptor = Object.getOwnPropertyDescriptor(window, "parent");
const locationObject = window.location as Location & { ancestorOrigins?: ArrayLike<string> };
const ancestorDescriptor = Object.getOwnPropertyDescriptor(locationObject, "ancestorOrigins");

function useParent(parent: Record<string, unknown>): void {
  Object.defineProperty(window, "parent", { value: parent, configurable: true });
}

afterEach(() => {
  if (parentDescriptor) Object.defineProperty(window, "parent", parentDescriptor);
  if (ancestorDescriptor) {
    Object.defineProperty(locationObject, "ancestorOrigins", ancestorDescriptor);
  } else {
    delete (locationObject as { ancestorOrigins?: unknown }).ancestorOrigins;
  }
  vi.restoreAllMocks();
});

describe("site preview bridge outbound messages", () => {
  it("posts document updates, field clicks, and saves to an explicit target origin", () => {
    const postMessage = vi.fn();
    useParent({ postMessage });

    postDocumentUpdate("title", { text: "Hello" }, "pages", "https://cms.example");
    postFieldClick("title", "https://cms.example");
    postPreviewSave("pages", { title: "Hello" }, "https://cms.example");

    expect(postMessage).toHaveBeenNthCalledWith(
      1,
      {
        type: "svelty:document:update",
        collection: "pages",
        fieldName: "title",
        document: { text: "Hello" },
      },
      "https://cms.example",
    );
    expect(postMessage).toHaveBeenNthCalledWith(
      2,
      { type: "svelty:field:click", fieldName: "title" },
      "https://cms.example",
    );
    expect(postMessage).toHaveBeenNthCalledWith(
      3,
      {
        type: "svelty:save",
        collection: "pages",
        data: { title: "Hello" },
        source: "visual",
      },
      "https://cms.example",
    );
  });

  it("targets the parent frame's origin when no target is passed", () => {
    const postMessage = vi.fn();
    useParent({ postMessage, location: { origin: "https://parent.example" } });

    postFieldClick("body");

    expect(postMessage).toHaveBeenCalledWith(
      { type: "svelty:field:click", fieldName: "body" },
      "https://parent.example",
    );
  });

  it("falls back to the frame's own origin when the parent origin is unreadable", () => {
    const postMessage = vi.fn();
    useParent({ postMessage });
    Object.defineProperty(locationObject, "ancestorOrigins", {
      value: [],
      configurable: true,
    });

    postPreviewSave("pages", { title: "Frame" });

    expect(postMessage).toHaveBeenCalledWith(
      {
        type: "svelty:save",
        collection: "pages",
        data: { title: "Frame" },
        source: "visual",
      },
      window.location.origin,
    );
  });

  it("uses the browser's ancestorOrigins hint for a cross-origin parent", () => {
    const postMessage = vi.fn();
    useParent({ postMessage });
    Object.defineProperty(locationObject, "ancestorOrigins", {
      value: ["https://ancestor.example"],
      configurable: true,
    });

    postDocumentUpdate("body", { text: "Hi" });

    expect(postMessage).toHaveBeenCalledWith(
      {
        type: "svelty:document:update",
        collection: "pages",
        fieldName: "body",
        document: { text: "Hi" },
      },
      "https://ancestor.example",
    );
  });
});
