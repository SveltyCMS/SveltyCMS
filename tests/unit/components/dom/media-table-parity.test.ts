/**
 * @vitest-environment jsdom
 * @file tests/unit/components/dom/media-table-parity.test.ts
 * @description Real DOM tests for Media Table / Grid parity, destructive delete locks,
 * ARIA sorting, actionable empty/error states, and upload error recovery.
 *
 * ### Features:
 * - Table per-row Download action (callback and fallback anchor download)
 * - Grid per-tile Download parity (compact link preserving 1-button/6-menuitem contract + full button)
 * - Destructive delete double-click mutation locks in both MediaTable and MediaGrid
 * - Sortable table headers (`scope="col"`, `aria-sort`, ascending/descending order, `:focus-visible`)
 * - Context-aware actionable empty state ("Reset filters" vs "Upload First File" + "Create folder")
 * - Inline `role="alert"` Retry cards on gallery fetch errors in MediaTable and MediaGrid
 * - LocalUpload & RemoteUpload double-submit prevention and plain-English inline error recovery
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SvelteSet } from "svelte/reactivity";
import MediaTable from "@src/routes/(app)/mediagallery/media-table.svelte";
import MediaGrid from "@src/routes/(app)/mediagallery/media-grid.svelte";
import LocalUpload from "@src/routes/(app)/mediagallery/upload-media/local-upload.svelte";
import RemoteUpload from "@src/routes/(app)/mediagallery/upload-media/remote-upload.svelte";
import type { MediaBase } from "@utils/media/media-models";
import type { MediaUploadResult } from "@utils/media/upload-client";
import { toast } from "@src/stores/toast.svelte.ts";
import { click, press, renderComponent, settle, typeText } from "./render";

const { mockUploadMediaFilesHandle, mockUploadRemoteUrls } = vi.hoisted(() => ({
  mockUploadMediaFilesHandle: vi.fn(),
  mockUploadRemoteUrls: vi.fn(),
}));

vi.mock("@utils/media/upload-client", () => ({
  uploadMediaFilesHandle: mockUploadMediaFilesHandle,
}));

vi.mock("@src/routes/(app)/mediagallery/upload-media/remote-upload.remote", () => ({
  uploadRemoteUrls: mockUploadRemoteUrls,
}));

interface TestFileInput {
  id: string;
  filename: string;
  size: number;
  type?: string;
  mimeType?: string;
  path?: string;
}

function makeMediaFile({
  id,
  filename,
  size,
  type = "image",
  mimeType = "image/png",
  path = `/global/${filename}`,
}: TestFileInput): MediaBase {
  return {
    _id: id,
    type,
    filename,
    originalFilename: filename,
    mimeType,
    size,
    path,
    url: `/media${path}`,
    metadata: {},
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    createdBy: "user-1",
    updatedBy: "user-1",
    user: "user-1",
  } as unknown as MediaBase;
}

function sampleFiles(): MediaBase[] {
  return [
    makeMediaFile({
      id: "file-zeta",
      filename: "zeta.png",
      size: 4096,
      type: "image",
      mimeType: "image/png",
    }),
    makeMediaFile({
      id: "file-alpha",
      filename: "alpha.pdf",
      size: 1024,
      type: "document",
      mimeType: "application/pdf",
    }),
    makeMediaFile({
      id: "file-mid",
      filename: "middle.webp",
      size: 2048,
      type: "image",
      mimeType: "image/webp",
    }),
  ];
}

function mountTable(files: MediaBase[], props: Record<string, unknown> = {}) {
  return renderComponent(
    MediaTable as never,
    {
      filteredFiles: files,
      selectedFiles: new SvelteSet<string>(),
      ...props,
    } as never,
  );
}

function mountGrid(files: MediaBase[], props: Record<string, unknown> = {}) {
  return renderComponent(
    MediaGrid as never,
    {
      filteredFiles: files,
      selectedFiles: new SvelteSet<string>(),
      ...props,
    } as never,
  );
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  mockUploadMediaFilesHandle.mockReset();
  mockUploadRemoteUrls.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("MediaTable — parity, safeguards, ARIA sorting, empty & error states", () => {
  it("exposes per-row Download action in row menu and invokes onDownloadFile", async () => {
    const files = sampleFiles();
    const onDownloadFile = vi.fn();
    const { target, cleanup } = mountTable(files, { onDownloadFile });

    try {
      await settle();

      const desktopRows = target.querySelectorAll<HTMLTableRowElement>("table tbody tr");
      expect(desktopRows).toHaveLength(3);

      const firstMenuBtn = desktopRows[0].querySelector<HTMLButtonElement>(
        'td.media-table-actions button[aria-haspopup="menu"]',
      );
      expect(firstMenuBtn).not.toBeNull();
      await click(firstMenuBtn);

      const downloadItem = document.body.querySelector<HTMLButtonElement>(
        '[role="menu"] [data-testid="media-row-download"]',
      );
      expect(downloadItem).not.toBeNull();
      await click(downloadItem);

      expect(onDownloadFile).toHaveBeenCalledTimes(1);
      expect(onDownloadFile).toHaveBeenCalledWith(expect.objectContaining({ _id: "file-zeta" }));
    } finally {
      cleanup();
    }
  });

  it("falls back to direct anchor download when onDownloadFile is not provided", async () => {
    const files = [sampleFiles()[0]];
    const anchorClickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});
    const createdAnchors: HTMLAnchorElement[] = [];
    const originalCreateElement = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation(((
      tagName: string,
      options?: ElementCreationOptions,
    ) => {
      const el = originalCreateElement(tagName, options);
      if (tagName.toLowerCase() === "a") {
        createdAnchors.push(el as HTMLAnchorElement);
      }
      return el;
    }) as typeof document.createElement);

    const { target, cleanup } = mountTable(files);
    try {
      await settle();
      const menuBtn = target.querySelector<HTMLButtonElement>(
        'table tbody tr td.media-table-actions button[aria-haspopup="menu"]',
      );
      await click(menuBtn);

      const downloadItem = document.body.querySelector<HTMLButtonElement>(
        '[role="menu"] [data-testid="media-row-download"]',
      );
      await click(downloadItem);

      expect(anchorClickSpy).toHaveBeenCalledTimes(1);
      expect(createdAnchors).toHaveLength(1);
      expect(createdAnchors[0].download).toBe("zeta.png");
      expect(createdAnchors[0].getAttribute("href")).toBeTruthy();
    } finally {
      cleanup();
    }
  });

  it("locks destructive delete while in flight so rapid clicks cannot duplicate requests", async () => {
    const files = [sampleFiles()[0]];
    const deferred = createDeferred<void>();
    const ondeleteImage = vi.fn(() => deferred.promise);

    const { target, cleanup } = mountTable(files, { ondeleteImage });
    try {
      await settle();

      const menuBtn = target.querySelector<HTMLButtonElement>(
        'table tbody tr td.media-table-actions button[aria-haspopup="menu"]',
      );
      await click(menuBtn);

      const deleteItem = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>('[role="menu"] [role="menuitem"]'),
      ).find((el) => /delete/i.test(el.textContent ?? ""));
      expect(deleteItem).toBeDefined();
      expect(deleteItem).not.toBeDisabled();

      // Trigger delete — starts async promise and closes menu.
      await click(deleteItem);
      expect(ondeleteImage).toHaveBeenCalledTimes(1);

      // Reopen menu while the first delete is still in flight: Delete must be locked.
      await click(menuBtn);
      const lockedDeleteItem = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>('[role="menu"] [role="menuitem"]'),
      ).find((el) => /delete/i.test(el.textContent ?? ""));
      expect(lockedDeleteItem).toBeDefined();
      expect(lockedDeleteItem).toBeDisabled();
      expect(lockedDeleteItem).toHaveAttribute("aria-busy", "true");

      // Attempting a second click while locked must be a no-op.
      await click(lockedDeleteItem);
      expect(ondeleteImage).toHaveBeenCalledTimes(1);

      // Resolving the in-flight promise releases the lock.
      deferred.resolve();
      await settle();
      await vi.waitFor(() => {
        expect(lockedDeleteItem).not.toBeDisabled();
      });
    } finally {
      cleanup();
    }
  });

  it("updates aria-sort, sorts rows ascending/descending, and exposes WCAG focus-visible styling", async () => {
    const files = sampleFiles();
    const onOpenFileDetails = vi.fn();
    const { target, cleanup } = mountTable(files, { onOpenFileDetails });

    try {
      await settle();

      const nameHeader = target.querySelector<HTMLTableCellElement>("thead th.media-table-name");
      const sizeHeader = target.querySelector<HTMLTableCellElement>("thead th.media-table-size");
      const typeHeader = target.querySelector<HTMLTableCellElement>("thead th.media-table-type");
      expect(nameHeader).toHaveAttribute("scope", "col");
      expect(sizeHeader).toHaveAttribute("scope", "col");
      expect(typeHeader).toHaveAttribute("scope", "col");
      expect(nameHeader).toHaveAttribute("aria-sort", "none");
      expect(sizeHeader).toHaveAttribute("aria-sort", "none");
      expect(typeHeader).toHaveAttribute("aria-sort", "none");

      const nameSortBtn = nameHeader?.querySelector<HTMLButtonElement>("button");
      expect(nameSortBtn).not.toBeNull();
      expect(nameSortBtn?.className).toContain("focus-visible:ring-2");

      // First click → ascending (alpha.pdf, middle.webp, zeta.png)
      await click(nameSortBtn);
      expect(nameHeader).toHaveAttribute("aria-sort", "ascending");
      const ascNames = Array.from(
        target.querySelectorAll<HTMLElement>("table tbody tr td.media-table-name div.truncate"),
      ).map((el) => el.textContent?.trim());
      expect(ascNames).toEqual(["alpha.pdf", "middle.webp", "zeta.png"]);

      // Second click → descending (zeta.png, middle.webp, alpha.pdf)
      await click(nameSortBtn);
      expect(nameHeader).toHaveAttribute("aria-sort", "descending");
      const descNames = Array.from(
        target.querySelectorAll<HTMLElement>("table tbody tr td.media-table-name div.truncate"),
      ).map((el) => el.textContent?.trim());
      expect(descNames).toEqual(["zeta.png", "middle.webp", "alpha.pdf"]);

      // Keyboard row activation (Enter opens details) + focus-visible ring on row
      const firstRow = target.querySelector<HTMLTableRowElement>("table tbody tr");
      expect(firstRow?.className).toContain("focus-visible:outline-2");
      await press(firstRow, "Enter");
      expect(onOpenFileDetails).toHaveBeenCalledTimes(1);
      expect(onOpenFileDetails).toHaveBeenCalledWith(expect.objectContaining({ _id: "file-zeta" }));
    } finally {
      cleanup();
    }
  });

  it("renders context-aware actionable empty state for filtered vs empty folders", async () => {
    const onClearFilters = vi.fn();
    const onUpload = vi.fn();
    const onCreateFolder = vi.fn();

    // 1. Filtered empty state → Reset filters CTA
    const filteredMount = mountTable([], {
      hasActiveFilters: true,
      onClearFilters,
      onUpload,
      onCreateFolder,
    });
    try {
      await settle();
      const resetBtn = filteredMount.target.querySelector<HTMLButtonElement>(
        '[data-testid="media-table-reset-filters"]',
      );
      expect(resetBtn).not.toBeNull();
      expect(
        filteredMount.target.querySelector('[data-testid="media-table-empty-upload"]'),
      ).toBeNull();
      await click(resetBtn);
      expect(onClearFilters).toHaveBeenCalledTimes(1);
    } finally {
      filteredMount.cleanup();
    }

    // 2. Unfiltered empty folder → Upload First File + Create folder CTAs
    const emptyFolderMount = mountTable([], {
      hasActiveFilters: false,
      onClearFilters,
      onUpload,
      onCreateFolder,
    });
    try {
      await settle();
      const uploadBtn = emptyFolderMount.target.querySelector<HTMLButtonElement>(
        '[data-testid="media-table-empty-upload"]',
      );
      const folderBtn = emptyFolderMount.target.querySelector<HTMLButtonElement>(
        '[data-testid="media-table-empty-folder"]',
      );
      expect(uploadBtn).not.toBeNull();
      expect(folderBtn).not.toBeNull();
      expect(
        emptyFolderMount.target.querySelector('[data-testid="media-table-reset-filters"]'),
      ).toBeNull();

      await click(uploadBtn);
      await click(folderBtn);
      expect(onUpload).toHaveBeenCalledTimes(1);
      expect(onCreateFolder).toHaveBeenCalledTimes(1);
    } finally {
      emptyFolderMount.cleanup();
    }
  });

  it("renders an inline role=alert Retry card when loadError is present", async () => {
    const onRetryLoad = vi.fn();
    const { target, cleanup } = mountTable([], {
      loadError: "Database connection timed out while listing media.",
      onRetryLoad,
    });

    try {
      await settle();
      const alertBox = target.querySelector<HTMLElement>(
        '[role="alert"][data-testid="media-table-error"]',
      );
      expect(alertBox).not.toBeNull();
      expect(alertBox?.textContent).toContain("Database connection timed out while listing media.");

      const retryBtn = alertBox?.querySelector<HTMLButtonElement>(
        '[data-testid="media-table-error-retry"]',
      );
      expect(retryBtn).not.toBeNull();
      await click(retryBtn);
      expect(onRetryLoad).toHaveBeenCalledTimes(1);
    } finally {
      cleanup();
    }
  });
});

describe("MediaGrid — Download parity, delete mutation lock & error Retry card", () => {
  it("provides direct download link in compact small grid while keeping 1 button and 6 menuitems", async () => {
    const files = [sampleFiles()[0]];
    const onDownloadFile = vi.fn();
    const { target, cleanup } = mountGrid(files, { gridSize: "small", onDownloadFile });

    try {
      await settle();
      const actions = target.querySelector<HTMLElement>('[data-testid="media-grid-actions"]');
      expect(actions).not.toBeNull();

      // Contract preserved for E2E: exactly 1 button in compact rail + direct download link.
      const buttons = actions?.querySelectorAll("button") ?? [];
      expect(buttons).toHaveLength(1);

      const downloadLink = actions?.querySelector<HTMLAnchorElement>(
        'a[data-testid="media-download-link"]',
      );
      expect(downloadLink).not.toBeNull();
      expect(downloadLink?.getAttribute("download")).toBe("zeta.png");
      await click(downloadLink);
      expect(onDownloadFile).toHaveBeenCalledTimes(1);

      // Menu preserves the exact 6 menuitems contract in compact grid sizes.
      await click(buttons[0]);
      const menuItems = document.body.querySelectorAll('[role="menu"] [role="menuitem"]');
      expect(menuItems).toHaveLength(6);
    } finally {
      cleanup();
    }
  });

  it("provides download button and double-click delete lock in medium grid", async () => {
    const files = [sampleFiles()[0]];
    const deferred = createDeferred<void>();
    const onDownloadFile = vi.fn();
    const ondeleteImage = vi.fn(() => deferred.promise);

    const { target, cleanup } = mountGrid(files, {
      gridSize: "medium",
      onDownloadFile,
      ondeleteImage,
    });

    try {
      await settle();
      const downloadBtn = target.querySelector<HTMLButtonElement>(
        '[data-testid="media-download-button"]',
      );
      expect(downloadBtn).not.toBeNull();
      await click(downloadBtn);
      expect(onDownloadFile).toHaveBeenCalledTimes(1);

      const deleteBtn = target.querySelector<HTMLButtonElement>(
        'button[aria-label="Delete zeta.png"]',
      );
      expect(deleteBtn).not.toBeNull();
      expect(deleteBtn).not.toBeDisabled();

      // Rapid double click triggers only one delete while in flight.
      await click(deleteBtn);
      expect(deleteBtn).toBeDisabled();
      expect(deleteBtn).toHaveAttribute("aria-busy", "true");
      await click(deleteBtn);
      expect(ondeleteImage).toHaveBeenCalledTimes(1);

      deferred.resolve();
      await settle();
      await vi.waitFor(() => {
        expect(deleteBtn).not.toBeDisabled();
      });
    } finally {
      cleanup();
    }
  });

  it("renders inline role=alert Retry card on gallery fetch error", async () => {
    const onRetryLoad = vi.fn();
    const { target, cleanup } = mountGrid([], {
      loadError: "Unable to load media folder.",
      onRetryLoad,
    });

    try {
      await settle();
      const alertBox = target.querySelector<HTMLElement>(
        '[role="alert"][data-testid="media-grid-error"]',
      );
      expect(alertBox).not.toBeNull();
      expect(alertBox?.textContent).toContain("Unable to load media folder.");

      const retryBtn = alertBox?.querySelector<HTMLButtonElement>(
        '[data-testid="media-grid-error-retry"]',
      );
      expect(retryBtn).not.toBeNull();
      await click(retryBtn);
      expect(onRetryLoad).toHaveBeenCalledTimes(1);
    } finally {
      cleanup();
    }
  });
});

describe("Upload UX — double-submit locks and plain-English inline error recovery", () => {
  it("LocalUpload surfaces inline role=alert for unsupported MIME and oversized files with dismiss", async () => {
    vi.stubGlobal("URL", {
      ...URL,
      createObjectURL: vi.fn(() => "blob:preview-local"),
      revokeObjectURL: vi.fn(),
    });

    const { target, cleanup } = renderComponent(
      LocalUpload as never,
      { folder: "global" } as never,
    );
    try {
      await settle();
      const fileInput = target.querySelector<HTMLInputElement>('input[type="file"]');
      expect(fileInput).not.toBeNull();

      const unsupportedFile = new File(["<html>bad</html>"], "script.html", { type: "text/html" });
      const oversizedFile = new File(["x"], "huge-video.mp4", { type: "video/mp4" });
      Object.defineProperty(oversizedFile, "size", { value: 60 * 1024 * 1024 });

      Object.defineProperty(fileInput, "files", {
        configurable: true,
        value: [unsupportedFile, oversizedFile],
      });
      fileInput?.dispatchEvent(new Event("change", { bubbles: true }));
      await settle();

      const alertBox = target.querySelector<HTMLElement>(
        '[role="alert"][data-testid="local-upload-errors"]',
      );
      expect(alertBox).not.toBeNull();
      expect(alertBox?.textContent).toContain("script.html");
      expect(alertBox?.textContent).toMatch(/unsupported file type/i);
      expect(alertBox?.textContent).toContain("huge-video.mp4");
      expect(alertBox?.textContent).toMatch(/50 MB size limit/i);

      const dismissBtn = alertBox?.querySelector<HTMLButtonElement>(
        '[data-testid="local-upload-dismiss"]',
      );
      await click(dismissBtn);
      expect(target.querySelector('[data-testid="local-upload-errors"]')).toBeNull();
    } finally {
      cleanup();
    }
  });

  it("LocalUpload prevents double-submit while uploading and offers plain-English Retry on server failure", async () => {
    vi.stubGlobal("URL", {
      ...URL,
      createObjectURL: vi.fn(() => "blob:preview-local"),
      revokeObjectURL: vi.fn(),
    });

    const deferred = createDeferred<MediaUploadResult>();
    mockUploadMediaFilesHandle.mockReturnValue({
      promise: deferred.promise,
      cancel: vi.fn(),
    });

    const { target, cleanup } = renderComponent(
      LocalUpload as never,
      { folder: "global" } as never,
    );
    try {
      await settle();
      const fileInput = target.querySelector<HTMLInputElement>('input[type="file"]');
      const validFile = new File(["pdf-bytes"], "brochure.pdf", { type: "application/pdf" });
      Object.defineProperty(fileInput, "files", {
        configurable: true,
        value: [validFile],
      });
      fileInput?.dispatchEvent(new Event("change", { bubbles: true }));
      await settle();

      const submitBtn = Array.from(target.querySelectorAll<HTMLButtonElement>("button")).find(
        (b) => /upload/i.test(b.textContent ?? "") && !/browse|add/i.test(b.textContent ?? ""),
      );
      expect(submitBtn).toBeDefined();

      // Click twice rapidly while upload is in flight.
      await click(submitBtn);
      expect(submitBtn).toBeDisabled();
      expect(submitBtn).toHaveAttribute("aria-busy", "true");
      await click(submitBtn);
      expect(mockUploadMediaFilesHandle).toHaveBeenCalledTimes(1);

      // Simulate server 413 failure → plain-English inline alert with Retry & Dismiss.
      deferred.resolve({
        success: false,
        message: "Upload failed (413)",
        files: [{ name: "brochure.pdf", success: false, message: "413 Payload Too Large" }],
      });
      await settle();

      const alertBox = await vi.waitFor(() => {
        const found = target.querySelector<HTMLElement>(
          '[role="alert"][data-testid="local-upload-errors"]',
        );
        expect(found).not.toBeNull();
        return found!;
      });
      expect(alertBox.textContent).toContain("brochure.pdf");
      expect(alertBox.textContent).toMatch(/50 MB size limit/i);

      const retryBtn = alertBox.querySelector<HTMLButtonElement>(
        '[data-testid="local-upload-retry"]',
      );
      expect(retryBtn).not.toBeNull();
      mockUploadMediaFilesHandle.mockReturnValueOnce({
        promise: Promise.resolve({
          success: true,
          files: [{ name: "brochure.pdf", success: true }],
        }),
        cancel: vi.fn(),
      });
      await click(retryBtn);
      expect(mockUploadMediaFilesHandle).toHaveBeenCalledTimes(2);
    } finally {
      cleanup();
    }
  });

  it("LocalUpload dismisses the optimizing toast once optimization finishes before upload completes", async () => {
    vi.stubGlobal("URL", {
      ...URL,
      createObjectURL: vi.fn(() => "blob:preview-opt"),
      revokeObjectURL: vi.fn(),
    });
    vi.stubGlobal(
      "Image",
      class {
        onload: (() => void) | null = null;
        onerror: ((ev: Event) => void) | null = null;
        set src(_value: string) {
          queueMicrotask(() => this.onerror?.(new Event("error")));
        }
      },
    );
    const infoSpy = vi.spyOn(toast, "info");
    const closeSpy = vi.spyOn(toast, "close");

    mockUploadMediaFilesHandle.mockReturnValueOnce({
      promise: Promise.resolve({
        success: true,
        files: [{ name: "photo.png", success: true }],
      }),
      cancel: vi.fn(),
    });

    const { target, cleanup } = renderComponent(
      LocalUpload as never,
      { folder: "global", onUploadComplete: vi.fn() } as never,
    );
    try {
      await settle();

      const optimizeCheckbox = target.querySelector<HTMLInputElement>('input[type="checkbox"]');
      expect(optimizeCheckbox).not.toBeNull();
      expect(optimizeCheckbox?.checked).toBe(true);

      const fileInput = target.querySelector<HTMLInputElement>('input[type="file"]');
      const imageFile = new File(["png-bytes"], "photo.png", { type: "image/png" });
      Object.defineProperty(fileInput, "files", {
        configurable: true,
        value: [imageFile],
      });
      fileInput?.dispatchEvent(new Event("change", { bubbles: true }));
      await settle();

      const submitBtn = target.querySelector<HTMLButtonElement>(
        '[data-testid="media-upload-submit"]',
      );
      await click(submitBtn);
      await vi.waitFor(() => {
        expect(mockUploadMediaFilesHandle).toHaveBeenCalledTimes(1);
      });
      await settle();

      expect(infoSpy).toHaveBeenCalledWith("Optimizing images before upload…");
      const optimizingToastId = infoSpy.mock.results.find(
        (r) => r.type === "return" && typeof r.value === "string",
      )?.value;
      expect(closeSpy).toHaveBeenCalledWith(optimizingToastId);
      expect(toast.toasts.some((item) => item.message === "Optimizing images before upload…")).toBe(
        false,
      );
    } finally {
      vi.unstubAllGlobals();
      infoSpy.mockRestore();
      closeSpy.mockRestore();
      toast.clear();
      cleanup();
    }
  });

  it("RemoteUpload prevents double-submit and shows plain-English SSRF alert with failed-URL retry", async () => {
    const deferred = createDeferred<{
      success: boolean;
      processed?: number;
      failed?: number;
      errors?: Array<{ url: string; message: string }>;
      error?: string;
    }>();
    mockUploadRemoteUrls.mockReturnValue(deferred.promise);

    const { target, cleanup } = renderComponent(
      RemoteUpload as never,
      { folder: "global" } as never,
    );
    try {
      await settle();

      const textarea = target.querySelector<HTMLTextAreaElement>("textarea");
      const submitBtn = target.querySelector<HTMLButtonElement>(
        '[data-testid="remote-upload-submit"]',
      );
      expect(textarea).not.toBeNull();
      expect(submitBtn).not.toBeNull();
      expect(submitBtn?.textContent?.trim()).toBe("Upload URLs");

      await typeText(textarea, "https://example.com/ok.png\nhttp://127.0.0.1/secret.png");

      // Double-click submit while in flight → remote called only once.
      await click(submitBtn);
      expect(submitBtn).toBeDisabled();
      expect(submitBtn).toHaveAttribute("aria-busy", "true");
      await click(submitBtn);
      expect(mockUploadRemoteUrls).toHaveBeenCalledTimes(1);

      // Resolve with partial failure (1 succeeded, 1 blocked by SSRF).
      deferred.resolve({
        success: true,
        processed: 1,
        failed: 1,
        errors: [
          {
            url: "http://127.0.0.1/secret.png",
            message: "Blocked loopback address",
          },
        ],
      });
      await settle();

      const alertBox = await vi.waitFor(() => {
        const found = target.querySelector<HTMLElement>(
          '[role="alert"][data-testid="remote-upload-errors"]',
        );
        expect(found).not.toBeNull();
        return found!;
      });
      expect(alertBox.textContent).toContain("http://127.0.0.1/secret.png");
      expect(alertBox.textContent).toMatch(/Blocked by security policy/i);
      // Only the failed URL remains in the textarea for clean retry.
      expect(textarea?.value).toBe("http://127.0.0.1/secret.png");

      const retryBtn = alertBox.querySelector<HTMLButtonElement>(
        '[data-testid="remote-upload-retry"]',
      );
      expect(retryBtn).not.toBeNull();

      const dismissBtn = alertBox.querySelector<HTMLButtonElement>(
        '[data-testid="remote-upload-dismiss"]',
      );
      await click(dismissBtn);
      expect(target.querySelector('[data-testid="remote-upload-errors"]')).toBeNull();
    } finally {
      cleanup();
    }
  });
});
