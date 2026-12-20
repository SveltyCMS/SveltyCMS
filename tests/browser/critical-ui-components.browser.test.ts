/**
 * @file tests/browser/critical-ui-components.browser.test.ts
 * @description Real-Chromium Vitest Browser Mode verification for SveltyCMS's highest-risk interactive Svelte 5 components.
 *
 * Features:
 * - `PluginsView` optimistic Svelte 5 reactivity, real bounding-box visibility, and server-error rollback
 * - `SveditPageRenderer` real-Chromium rendering and malformed/non-array `body` resilience
 * - Real Chromium `structuredClone()` / `window.postMessage()` Svelte 5 `$state` Proxy vs snapshot verification + editable-website protocol guards
 * - `Button` and `Modal` real-Chromium geometry, disabled click blocking, anchor rendering, ARIA dialog, focus lifecycle, Escape dismissal, and zero-leak portal cleanup
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { createRawSnippet, flushSync, mount, tick, unmount } from "svelte";
import type { Component, ComponentProps, Snippet } from "svelte";
import Button from "@components/ui/button.svelte";
import Modal from "@components/ui/modal.svelte";
import SveditPageRenderer from "@components/site/svedit/svedit-page-renderer.svelte";
import PluginsView from "@src/routes/(app)/config/extensions/plugins-view.svelte";
import { createDefaultHomeDocument } from "@src/services/site/svedit/default-home-document";
import type { SveditDocument } from "@src/services/site/svedit/types";
import {
  dispatchPreviewUpdate,
  fieldNameFromElement,
  isCmsInboundMessage,
  isCompatibleProtocolVersion,
  mergePreviewEdits,
  PREVIEW_PROTOCOL_VERSION,
  resolveFrameTargetOrigin,
} from "@plugins/editable-website/protocol";
import type { CmsUpdateMessage, PreviewUpdateEventDetail } from "@plugins/editable-website/types";
import { collections } from "@stores/collection-store.svelte.ts";
import { hydration } from "@stores/hydration.svelte";
import { toast } from "@stores/toast.svelte.ts";
import { deepClone } from "@utils/native-utils";

interface MountedHandle {
  target: HTMLDivElement;
  cleanup: () => void;
}

function mountComponent<Props extends Record<string, unknown>>(
  component: Component<Props>,
  props: Props,
): MountedHandle {
  const target = document.createElement("div");
  document.body.appendChild(target);
  const instance = mount(component, { target, props });
  hydration.markHydrated();
  flushSync();

  return {
    target,
    cleanup: () => {
      unmount(instance);
      target.remove();
    },
  };
}

async function settle(): Promise<void> {
  flushSync();
  await tick();
  flushSync();
}

function nextAnimationFrames(count = 2): Promise<void> {
  return new Promise((resolve) => {
    let remaining = count;
    const step = () => {
      remaining -= 1;
      if (remaining <= 0) {
        resolve();
        return;
      }
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
}

function createTextSnippet(text: string): Snippet {
  return createRawSnippet(() => ({
    render: () => `<span>${text}</span>`,
  }));
}

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function createDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

afterEach(() => {
  vi.restoreAllMocks();
  toast.clear();
  collections.setCollectionValue({});
});

describe("PluginsView (real Chromium reactivity & rollback)", () => {
  const samplePlugins = [
    {
      name: "redirect-manager",
      displayName: "Redirect Manager",
      description: "Manage HTTP redirects and canonical rules",
      version: "1.0.0",
      author: "SveltyCMS",
      enabled: true,
    },
    {
      name: "sitemap",
      displayName: "Sitemap Generator",
      description: "Generate XML sitemaps for search engines",
      version: "1.2.0",
      author: "SveltyCMS",
      enabled: false,
    },
  ];

  it("updates switch aria-checked immediately on 200 success and renders a visible bounding box", async () => {
    const deferred = createDeferred<Response>();
    const fetchSpy = vi.spyOn(window, "fetch").mockImplementation(() => deferred.promise);

    const { target, cleanup } = mountComponent(PluginsView, {
      data: { plugins: samplePlugins },
    });

    try {
      const toggleWrapper = target.querySelector<HTMLElement>(
        '[data-testid="plugin-toggle-redirect-manager"]',
      );
      const toggleSwitch = toggleWrapper?.querySelector<HTMLButtonElement>('button[role="switch"]');
      expect(toggleWrapper).not.toBeNull();
      expect(toggleSwitch).not.toBeNull();
      expect(toggleSwitch?.getAttribute("aria-checked")).toBe("true");
      expect(toggleSwitch?.getAttribute("aria-label")).toBe("Disable Redirect Manager");

      const rect = toggleSwitch!.getBoundingClientRect();
      expect(rect.width).toBeGreaterThan(0);
      expect(rect.height).toBeGreaterThan(0);

      // Click triggers immediate optimistic flip from enabled (true) -> disabled (false)
      toggleSwitch!.click();
      await settle();
      expect(toggleSwitch?.getAttribute("aria-checked")).toBe("false");
      expect(toggleSwitch?.getAttribute("aria-label")).toBe("Enable Redirect Manager");

      // Resolve server 200 { success: true }
      deferred.resolve(jsonResponse({ success: true }, 200));
      await deferred.promise;
      await settle();

      expect(toggleSwitch?.getAttribute("aria-checked")).toBe("false");
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [url, init] = fetchSpy.mock.calls[0];
      expect(url).toBe("/api/plugins/toggle");
      expect(init?.method).toBe("POST");
      expect(JSON.parse(String(init?.body))).toEqual({
        pluginId: "redirect-manager",
        enabled: false,
      });
    } finally {
      cleanup();
    }
  });

  it("rolls back optimistic toggle cleanly when POST /api/plugins/toggle returns 500", async () => {
    const deferred = createDeferred<Response>();
    vi.spyOn(window, "fetch").mockImplementation(() => deferred.promise);

    const { target, cleanup } = mountComponent(PluginsView, {
      data: { plugins: samplePlugins },
    });

    try {
      const sitemapWrapper = target.querySelector<HTMLElement>(
        '[data-testid="plugin-toggle-sitemap"]',
      );
      const sitemapSwitch =
        sitemapWrapper?.querySelector<HTMLButtonElement>('button[role="switch"]');
      expect(sitemapWrapper).not.toBeNull();
      expect(sitemapSwitch).not.toBeNull();
      expect(sitemapSwitch?.getAttribute("aria-checked")).toBe("false");

      // Optimistic flip before server responds
      sitemapSwitch!.click();
      await settle();
      expect(sitemapSwitch?.getAttribute("aria-checked")).toBe("true");

      // Server returns 500 -> must roll back cleanly to false
      deferred.resolve(jsonResponse({ success: false, message: "Server error" }, 500));
      await deferred.promise;
      await new Promise((resolve) => setTimeout(resolve, 10));
      await settle();

      expect(sitemapSwitch?.getAttribute("aria-checked")).toBe("false");
      expect(toast.toasts.some((item) => item.type === "error")).toBe(true);
    } finally {
      cleanup();
    }
  });
});

describe("SveditPageRenderer (real Chromium resilience)", () => {
  it("renders a valid Svedit document in editable mode with zero uncaught runtime errors", async () => {
    const uncaught: string[] = [];
    const onError = (event: ErrorEvent) => uncaught.push(event.message);
    const onRejection = (event: PromiseRejectionEvent) => uncaught.push(String(event.reason));
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onRejection);

    const validDoc = createDefaultHomeDocument("ChromiumSite");
    const { target, cleanup } = mountComponent(SveditPageRenderer, {
      document: validDoc,
      editable: true,
    });

    try {
      await settle();

      const toolbar = target.querySelector<HTMLElement>(
        '[role="toolbar"][aria-label="Page blocks"]',
      );
      const article = target.querySelector<HTMLElement>('[data-svelty-field="content"]');
      expect(toolbar).not.toBeNull();
      expect(article).not.toBeNull();
      expect(toolbar!.getBoundingClientRect().width).toBeGreaterThan(0);
      expect(article!.textContent).toContain("Welcome to ChromiumSite");
      expect(uncaught).toEqual([]);
    } finally {
      cleanup();
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onRejection);
    }
  });

  it("renders cleanly with zero uncaught errors when body is malformed or non-array", async () => {
    const uncaught: string[] = [];
    const onError = (event: ErrorEvent) => uncaught.push(event.message);
    const onRejection = (event: PromiseRejectionEvent) => uncaught.push(String(event.reason));
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onRejection);

    // Omitted `body` -> fill_document_defaults supplies `{ nodes: [], marks: [], annotations: [] }`,
    // a non-Array object that previously caused `TypeError: raw.map is not a function` in SSR/client.
    const missingBodyDoc: SveditDocument = {
      document_id: "page_missing_body",
      nodes: {
        page_missing_body: {
          id: "page_missing_body",
          type: "page",
        },
      },
    };

    const nonArrayBodyDoc: SveditDocument = {
      document_id: "page_non_array_body",
      nodes: {
        page_non_array_body: {
          id: "page_non_array_body",
          type: "page",
          body: { nodes: [], marks: [], annotations: [] },
        },
      },
    };

    const first = mountComponent(SveditPageRenderer, {
      document: missingBodyDoc,
      editable: true,
    });
    const second = mountComponent(SveditPageRenderer, {
      document: nonArrayBodyDoc,
      editable: true,
    });

    try {
      await settle();

      const firstArticle = first.target.querySelector<HTMLElement>('[data-svelty-field="content"]');
      const modeToggle = first.target.querySelector<HTMLButtonElement>("button[aria-pressed]");
      expect(firstArticle).not.toBeNull();
      expect(modeToggle?.textContent?.trim()).toBe("Editing — tap to preview");
      expect(first.target.querySelector('[aria-label="Block order"]')).toBeNull();

      // Toggling preview mode hides the editing toolbar cleanly in real Chromium
      modeToggle!.click();
      await settle();
      expect(modeToggle?.textContent?.trim()).toBe("Preview — hold to edit");
      expect(first.target.querySelector('[role="toolbar"]')).toBeNull();

      expect(second.target.querySelector('[data-svelty-field="content"]')).not.toBeNull();
      expect(second.target.querySelector('[aria-label="Block order"]')).toBeNull();
      expect(uncaught).toEqual([]);
    } finally {
      first.cleanup();
      second.cleanup();
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onRejection);
    }
  });
});

describe("Editable Website postMessage & Svelte 5 structured-clone contract", () => {
  it("validates protocol origins, inbound message guards, version checks, edits, and custom events", () => {
    expect(resolveFrameTargetOrigin("https://site.example.com/blog/hello")).toBe(
      "https://site.example.com",
    );
    expect(resolveFrameTargetOrigin("/preview/home?lang=en", "http://localhost:5173")).toBe(
      "http://localhost:5173",
    );
    expect(resolveFrameTargetOrigin("")).toBeNull();
    expect(resolveFrameTargetOrigin("://not-a-url")).toBeNull();

    expect(isCompatibleProtocolVersion(PREVIEW_PROTOCOL_VERSION)).toBe(true);
    expect(isCompatibleProtocolVersion("1.0.0", PREVIEW_PROTOCOL_VERSION)).toBe(true);
    expect(isCompatibleProtocolVersion(undefined, PREVIEW_PROTOCOL_VERSION)).toBe(true);
    expect(isCompatibleProtocolVersion("2.0.0", PREVIEW_PROTOCOL_VERSION)).toBe(false);

    expect(isCmsInboundMessage({ type: "svelty:init", version: "1.2.0" })).toBe(true);
    expect(
      isCmsInboundMessage({
        type: "svelty:save",
        collection: "pages",
        data: { title: "Updated" },
      }),
    ).toBe(true);
    expect(
      isCmsInboundMessage({
        type: "svelty:document:update",
        collection: "pages",
        fieldName: "content",
        document: { document_id: "page_home", nodes: {} },
      }),
    ).toBe(true);
    expect(isCmsInboundMessage({ type: "svelty:update", collection: "pages", data: {} })).toBe(
      false,
    );
    expect(isCmsInboundMessage({ type: "unknown:msg" })).toBe(false);
    expect(isCmsInboundMessage(null)).toBe(false);

    const mergedSave = mergePreviewEdits(
      { slug: "home", title: "Old" },
      { type: "svelty:save", collection: "pages", data: { title: "New" }, source: "visual" },
    );
    expect(mergedSave).toEqual({ slug: "home", title: "New" });

    const mergedDoc = mergePreviewEdits(
      { slug: "home", content: null },
      {
        type: "svelty:document:update",
        collection: "pages",
        fieldName: "content",
        document: { document_id: "page_home", nodes: {} },
      },
    );
    expect(mergedDoc.content).toEqual({ document_id: "page_home", nodes: {} });

    const input = document.createElement("input");
    input.id = "hero_heading";
    expect(fieldNameFromElement(input)).toBe("hero_heading");
    const namedInput = document.createElement("input");
    namedInput.setAttribute("name", "subtitle");
    expect(fieldNameFromElement(namedInput)).toBe("subtitle");

    let receivedDetail: PreviewUpdateEventDetail | null = null;
    const onPreviewUpdate = (event: Event) => {
      receivedDetail = (event as CustomEvent<PreviewUpdateEventDetail>).detail;
    };
    document.addEventListener("svelty:preview-update", onPreviewUpdate);
    try {
      dispatchPreviewUpdate({ data: { title: "Live" }, fieldName: "title", source: "visual" });
      expect(receivedDetail).toEqual({
        data: { title: "Live" },
        fieldName: "title",
        source: "visual",
      });
    } finally {
      document.removeEventListener("svelty:preview-update", onPreviewUpdate);
    }
  });

  it("rejects raw Svelte 5 $state proxies in Chromium structuredClone/postMessage and delivers unwrapped svelty:update cleanly", async () => {
    // Populate a genuine Svelte 5 $state Proxy via the real collection store
    const expectedEntry = {
      _id: "entry_home_1",
      slug: "home",
      status: "publish",
      title: "Live Preview Headline",
      meta: { tags: ["svelte5", "chromium"], published: true },
    };
    collections.setCollectionValue(expectedEntry);

    const reactiveProxy = collections.activeValue;
    const targetOrigin = resolveFrameTargetOrigin(window.location.href);
    expect(targetOrigin).toBe(window.location.origin);

    // Real Chromium V8 structured-clone rejects Svelte 5 $state Proxies with DataCloneError
    let cloneErrorName = "";
    try {
      structuredClone(reactiveProxy);
    } catch (error) {
      cloneErrorName = error instanceof DOMException ? error.name : String(error);
    }
    expect(cloneErrorName).toBe("DataCloneError");

    let postErrorName = "";
    try {
      window.postMessage(
        {
          type: "svelty:update",
          collection: "pages",
          data: reactiveProxy,
        },
        targetOrigin!,
      );
    } catch (error) {
      postErrorName = error instanceof DOMException ? error.name : String(error);
    }
    expect(postErrorName).toBe("DataCloneError");

    // Unwrap reactive proxy into a plain structured-cloneable snapshot (as `$state.snapshot()` produces)
    const snapshotData = deepClone(reactiveProxy);
    expect(structuredClone(snapshotData)).toEqual(expectedEntry);

    // Deliver real svelty:update across a real Chromium MessageEvent listener
    const received = new Promise<MessageEvent<CmsUpdateMessage>>((resolve) => {
      const handler = (event: MessageEvent) => {
        if (
          event.origin === targetOrigin &&
          event.data &&
          typeof event.data === "object" &&
          (event.data as { type?: string }).type === "svelty:update"
        ) {
          window.removeEventListener("message", handler);
          resolve(event as MessageEvent<CmsUpdateMessage>);
        }
      };
      window.addEventListener("message", handler);
    });

    const outbound: CmsUpdateMessage = {
      type: "svelty:update",
      collection: "pages",
      data: snapshotData,
    };
    window.postMessage(outbound, targetOrigin!);

    const event = await received;
    expect(event.origin).toBe(window.location.origin);
    expect(event.data).toEqual(outbound);
  });
});

describe("Core UI Primitives: Button & Modal (real Chromium layout, focus & keyboard)", () => {
  it("Button renders real non-zero geometry, blocks clicks when disabled, and renders an anchor for href", async () => {
    const onPrimaryClick = vi.fn();
    const primary = mountComponent(Button, {
      variant: "primary",
      onclick: onPrimaryClick,
      children: createTextSnippet("Save changes"),
    } as ComponentProps<typeof Button>);

    try {
      const btn = primary.target.querySelector<HTMLButtonElement>("button");
      expect(btn).not.toBeNull();
      const rect = btn!.getBoundingClientRect();
      expect(rect.width).toBeGreaterThan(0);
      expect(rect.height).toBeGreaterThan(0);

      btn!.click();
      await settle();
      expect(onPrimaryClick).toHaveBeenCalledTimes(1);
    } finally {
      primary.cleanup();
    }

    const onDisabledClick = vi.fn();
    const disabledBtn = mountComponent(Button, {
      variant: "surface",
      disabled: true,
      onclick: onDisabledClick,
      children: createTextSnippet("Disabled action"),
    } as ComponentProps<typeof Button>);

    try {
      const btn = disabledBtn.target.querySelector<HTMLButtonElement>("button");
      expect(btn).not.toBeNull();
      expect(btn!.disabled).toBe(true);

      btn!.click();
      await settle();
      expect(onDisabledClick).not.toHaveBeenCalled();
    } finally {
      disabledBtn.cleanup();
    }

    const linkBtn = mountComponent(Button, {
      variant: "tertiary",
      href: "/config/extensions",
      children: createTextSnippet("Open extensions"),
    } as ComponentProps<typeof Button>);

    try {
      const anchor = linkBtn.target.querySelector<HTMLAnchorElement>("a");
      expect(anchor).not.toBeNull();
      expect(linkBtn.target.querySelector("button")).toBeNull();
      expect(anchor!.getAttribute("href")).toBe("/config/extensions");
      expect(anchor!.getBoundingClientRect().width).toBeGreaterThan(0);
    } finally {
      linkBtn.cleanup();
    }
  });

  it("Modal opens native ARIA dialog, manages real focus, dismisses on Escape, and leaves zero stray portal nodes on unmount", async () => {
    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.textContent = "Open modal";
    document.body.appendChild(trigger);
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    const onopen = vi.fn();
    const onclose = vi.fn();
    const modal = mountComponent(Modal, {
      open: true,
      title: "Publish settings",
      onopen,
      onclose,
      children: createRawSnippet(() => ({
        render: () => `<button type="button" data-testid="modal-inner-action">Confirm</button>`,
      })),
    } as ComponentProps<typeof Modal>);

    try {
      const dialog = document.querySelector<HTMLDialogElement>("dialog");
      expect(dialog).not.toBeNull();
      expect(dialog!.open).toBe(true);
      expect(dialog!.getAttribute("role")).toBe("dialog");
      expect(dialog!.getAttribute("aria-modal")).toBe("true");
      const labelledBy = dialog!.getAttribute("aria-labelledby");
      expect(labelledBy).toBeTruthy();
      expect(document.getElementById(labelledBy!)?.textContent?.trim()).toBe("Publish settings");
      expect(onopen).toHaveBeenCalledTimes(1);

      const rect = dialog!.getBoundingClientRect();
      expect(rect.width).toBeGreaterThan(0);
      expect(rect.height).toBeGreaterThan(0);

      // Wait for useDialog's rAF focus handoff inside the native top-layer <dialog>
      await nextAnimationFrames(2);
      expect(dialog!.contains(document.activeElement)).toBe(true);

      // Dismiss via Escape keydown -> dialog closes and restores focus to trigger
      const focusedEl = document.activeElement ?? dialog!;
      focusedEl.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await settle();

      expect(dialog!.open).toBe(false);
      expect(onclose).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(trigger);
    } finally {
      modal.cleanup();
      trigger.remove();
    }

    // Verify zero stray portal elements or dialogs remain under document.body
    expect(document.querySelectorAll("dialog")).toHaveLength(0);
    expect(document.body.children).toHaveLength(0);
  });
});
