/**
 * @file tests/unit/components/dom/f018-f007-f008-dom.test.ts
 * @description Real jsdom interaction & DOM assertions for:
 * - F-018: Zero inline `onload`/`onerror` attributes via `attachImageEvents` + working fallback handlers
 * - F-007: Upload UI hidden when lacking `media:write`, and 403 upload failures never say "Sign in again"
 * - F-008: `createEntryListHoverPreload` skips `POST /api/collections/warm-cache` when `!canWarmCache` or after 403
 */

import { SvelteSet } from "svelte/reactivity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MediaImage } from "@utils/media/media-models";
import { MediaTypeEnum } from "@utils/media/media-values";
import { click, renderComponent, renderPage, settle } from "./render";

const h = vi.hoisted(() => ({
  page: {
    url: new URL("http://localhost/mediagallery"),
    params: {},
    route: { id: "/(app)/mediagallery" },
    status: 200,
    error: null,
    data: { canWriteMedia: true, isAdmin: true } as Record<string, unknown>,
    form: null,
  },
  mockUploadMediaFilesHandle: vi.fn(),
  mockUploadRemoteUrls: vi.fn(),
  goto: vi.fn(),
}));

vi.mock("$app/state", () => ({ page: h.page }));
vi.mock("$app/navigation", () => ({ goto: h.goto }));

vi.mock("@utils/media/upload-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@utils/media/upload-client")>();
  return {
    ...actual,
    uploadMediaFilesHandle: h.mockUploadMediaFilesHandle,
  };
});

vi.mock("@src/routes/(app)/mediagallery/upload-media/remote-upload.remote", () => ({
  uploadRemoteUrls: h.mockUploadRemoteUrls,
}));

import Image from "@components/ui/image.svelte";
import DocumentPreview from "@components/media/document-preview.svelte";
import MediaLibraryModal from "@components/media-library-modal.svelte";
import MediaGrid from "@src/routes/(app)/mediagallery/media-grid.svelte";
import MediaTable from "@src/routes/(app)/mediagallery/media-table.svelte";
import UploadMediaPage from "@src/routes/(app)/mediagallery/upload-media/+page.svelte";
import LocalUpload from "@src/routes/(app)/mediagallery/upload-media/local-upload.svelte";
import HoverPreloadHarness from "./fixtures/hover-preload-harness.svelte";

function makeSampleImage(id = "img-1"): MediaImage {
  return {
    _id: id,
    filename: `${id}.png`,
    originalFilename: `${id}.png`,
    mimeType: "image/png",
    size: 1024,
    hash: "abc123",
    path: `global/${id}.png`,
    url: `/media/global/${id}.png`,
    type: MediaTypeEnum.Image,
    thumbnails: {
      thumbnail: { url: `/media/global/${id}-thumb.webp`, width: 160, height: 120 },
    },
    metadata: { width: 800, height: 600, altText: "Sample image" },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  } as unknown as MediaImage;
}

describe("F-018 DOM: CSP-safe image event attachments (no inline onload/onerror attributes)", () => {
  beforeEach(() => {
    h.page.data = { canWriteMedia: true, isAdmin: true };
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("Image renders zero onload/onerror attributes and still fires error callback", async () => {
    const onError = vi.fn();
    const { target, cleanup } = renderComponent(
      Image as never,
      {
        src: "/broken.jpg",
        alt: "Broken",
        onerror: onError,
      } as never,
    );
    try {
      await settle();
      expect(target.querySelectorAll("[onload], [onerror]")).toHaveLength(0);
      const img = target.querySelector("img");
      expect(img).not.toBeNull();
      img!.dispatchEvent(new Event("error"));
      expect(onError).toHaveBeenCalledTimes(1);
    } finally {
      cleanup();
    }
  });

  it("DocumentPreview renders zero inline handlers and shows fallback after thumbnail error", async () => {
    const { target, cleanup } = renderComponent(
      DocumentPreview as never,
      {
        fileId: "doc-1",
        filename: "report.docx",
        mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        url: "/files/report.docx",
        thumbnailUrl: "/files/report-thumb.png",
      } as never,
    );
    try {
      await settle();
      expect(target.querySelectorAll("[onload], [onerror]")).toHaveLength(0);
      const img = target.querySelector("img");
      expect(img).not.toBeNull();
      img!.dispatchEvent(new Event("error"));
      await settle();
      expect(target.querySelector("img")).toBeNull();
    } finally {
      cleanup();
    }
  });

  it("MediaGrid and MediaTable render zero inline handlers on thumbnails", async () => {
    const file = makeSampleImage();
    const grid = renderComponent(
      MediaGrid as never,
      { filteredFiles: [file], selectedFiles: new SvelteSet<string>() } as never,
    );
    const table = renderComponent(
      MediaTable as never,
      { filteredFiles: [file], selectedFiles: new SvelteSet<string>() } as never,
    );
    try {
      await settle();
      expect(grid.target.querySelectorAll("[onload], [onerror]")).toHaveLength(0);
      expect(table.target.querySelectorAll("[onload], [onerror]")).toHaveLength(0);
    } finally {
      grid.cleanup();
      table.cleanup();
    }
  });

  it("MediaLibraryModal swaps to Default_User.svg via attachImageEvents without inline onerror", async () => {
    const sample = makeSampleImage("modal-1");
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ success: true, data: [sample] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      ),
    );

    const { target, cleanup } = renderComponent(
      MediaLibraryModal as never,
      {
        standalone: true,
        onClose: vi.fn(),
        onSelect: vi.fn(),
      } as never,
    );
    try {
      const img = await vi.waitFor(() => {
        const found = target.querySelector<HTMLImageElement>("main img");
        expect(found).not.toBeNull();
        return found!;
      });
      expect(target.querySelectorAll("[onload], [onerror]")).toHaveLength(0);
      img.dispatchEvent(new Event("error"));
      expect(img.src).toContain("/static/Default_User.svg");
    } finally {
      cleanup();
    }
  });
});

describe("F-007 DOM: media:write gating & 403 upload error copy", () => {
  beforeEach(() => {
    h.mockUploadMediaFilesHandle.mockReset();
    h.page.data = { canWriteMedia: true, isAdmin: true };
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("UploadMediaPage renders forbidden notice instead of tabs when canWriteMedia is false", async () => {
    const denied = renderPage(UploadMediaPage as never, {
      folderId: null,
      folderName: null,
      folderPath: null,
      canWriteMedia: false,
    });
    try {
      await settle();
      expect(denied.target.querySelector('[data-testid="upload-media-forbidden"]')).not.toBeNull();
      expect(denied.target.querySelector('[data-testid="upload-media-tabs"]')).toBeNull();
    } finally {
      denied.cleanup();
    }

    const allowed = renderPage(UploadMediaPage as never, {
      folderId: null,
      folderName: null,
      folderPath: null,
      canWriteMedia: true,
    });
    try {
      await settle();
      expect(allowed.target.querySelector('[data-testid="upload-media-forbidden"]')).toBeNull();
      expect(allowed.target.querySelector('[data-testid="upload-tab-local"]')).not.toBeNull();
    } finally {
      allowed.cleanup();
    }
  });

  it("MediaGrid hides empty-state upload controls when canUpload is false", async () => {
    const { target, cleanup } = renderComponent(
      MediaGrid as never,
      {
        filteredFiles: [],
        selectedFiles: new SvelteSet<string>(),
        canUpload: false,
      } as never,
    );
    try {
      await settle();
      expect(target.querySelector('input[type="file"]')).toBeNull();
      expect(target.textContent).not.toContain("Upload First File");
    } finally {
      cleanup();
    }
  });

  it("MediaLibraryModal hides Local Upload and Remote Upload tabs when canWriteMedia is false", async () => {
    h.page.data = { canWriteMedia: false, isAdmin: false, user: { role: "reviewer" } };
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ success: true, data: { files: [] } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      ),
    );

    const { target, cleanup } = renderComponent(
      MediaLibraryModal as never,
      {
        standalone: true,
        onClose: vi.fn(),
        onSelect: vi.fn(),
      } as never,
    );
    try {
      await settle();
      expect(target.textContent).toContain("Library");
      expect(target.textContent).not.toContain("Local Upload");
      expect(target.textContent).not.toContain("Remote Upload");
    } finally {
      cleanup();
    }
  });

  it("LocalUpload does not tell a 403 user to sign in again", async () => {
    // jsdom has no object-URL implementation, and Vitest's compat shim throws on a
    // File/Blob preview ("cannot read the bytes of a jsdom Blob"). The upload path
    // only needs a deterministic preview URL, matching the sibling LocalUpload tests.
    vi.stubGlobal("URL", {
      ...URL,
      createObjectURL: vi.fn(() => "blob:preview-403"),
      revokeObjectURL: vi.fn(),
    });

    h.mockUploadMediaFilesHandle.mockReturnValue({
      promise: Promise.resolve({
        success: false,
        message: "You do not have permission to upload media (403)",
      }),
      abort: vi.fn(),
    });

    const { target, cleanup } = renderComponent(
      LocalUpload as never,
      { folder: "global", onUploadComplete: vi.fn() } as never,
    );
    try {
      await settle();
      const optimizeCheckbox = target.querySelector<HTMLInputElement>('input[type="checkbox"]');
      if (optimizeCheckbox?.checked) {
        await click(optimizeCheckbox);
      }

      const fileInput = target.querySelector<HTMLInputElement>('input[type="file"]');
      const file = new File(["bytes"], "sample.png", { type: "image/png" });
      Object.defineProperty(fileInput, "files", { configurable: true, value: [file] });
      fileInput?.dispatchEvent(new Event("change", { bubbles: true }));
      await settle();

      const submitBtn = target.querySelector<HTMLButtonElement>(
        '[data-testid="media-upload-submit"]',
      );
      await click(submitBtn);

      const alertBox = await vi.waitFor(() => {
        const el = target.querySelector<HTMLElement>('[data-testid="local-upload-errors"]');
        expect(el).not.toBeNull();
        return el!;
      });
      expect(alertBox.textContent).toMatch(/permission|administrator/i);
      expect(alertBox.textContent).not.toMatch(/sign in again/i);
    } finally {
      cleanup();
    }
  });
});

describe("F-008 DOM: warm-cache guard stops 403 background traffic", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("never calls POST /api/collections/warm-cache when getCanWarmCache returns false", async () => {
    vi.useFakeTimers();
    const fetchSpy = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);

    const { cleanup } = renderComponent(HoverPreloadHarness, {
      initialTableData: [{ _id: "entry-1" }],
      canWarmCache: false,
    });
    try {
      await vi.advanceTimersByTimeAsync(3000);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      cleanup();
    }
  });

  it("latches warmCacheBlocked when /api/collections/warm-cache responds 403", async () => {
    vi.useFakeTimers();
    const fetchSpy = vi.fn(async () => new Response(null, { status: 403 }));
    vi.stubGlobal("fetch", fetchSpy);

    const { target, cleanup } = renderComponent(HoverPreloadHarness, {
      initialTableData: [{ _id: "entry-1" }],
      canWarmCache: true,
    });
    try {
      await vi.advanceTimersByTimeAsync(2500);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      target.querySelector<HTMLButtonElement>('[data-testid="refresh-rows"]')?.click();
      await vi.advanceTimersByTimeAsync(2500);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      cleanup();
    }
  });
});
