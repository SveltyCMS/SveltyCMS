/**
 * @vitest-environment jsdom
 * @file tests/unit/components/dom/batch-processor-failures.test.ts
 * @description Real DOM tests for the media batch processor's per-asset outcomes.
 *
 * Mounts the real `batch-processor.svelte` against a stubbed
 * `POST /api/media/batch-process` so the panel's failure contract is observed
 * through its rendered DOM, not through internal state.
 *
 * ### Features:
 * - partial failure keeps the panel open and lists filename + server error
 * - "Retry failed" re-sends only the failed ids
 * - full success closes the panel and refreshes the gallery
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { SvelteSet } from "svelte/reactivity";
import BatchProcessor from "@src/routes/(app)/mediagallery/batch-processor.svelte";
import { click, renderComponent, settle } from "./render";

const toastMock = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
  info: vi.fn(),
}));

vi.mock("@src/stores/toast.svelte.ts", () => ({ toast: toastMock }));

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function mountPanel(
  overrides: {
    imageIds?: string[];
    imageNames?: Record<string, string>;
    onClose?: () => void;
  } = {},
) {
  const onClose = overrides.onClose ?? vi.fn();
  const rendered = renderComponent(
    BatchProcessor as never,
    {
      selectedIds: new SvelteSet(["img-1", "img-2", "img-3", "doc-1"]),
      imageIds: ["img-1", "img-2", "img-3"],
      imageNames: { "img-1": "sunset.png", "img-2": "ocean.png", "img-3": "forest.png" },
      ...overrides,
      onClose,
    } as never,
  );
  return { ...rendered, onClose };
}

function requestBody(fetchMock: ReturnType<typeof vi.fn>, callIndex: number) {
  const init = fetchMock.mock.calls[callIndex]?.[1] as RequestInit | undefined;
  return JSON.parse(String(init?.body ?? "{}")) as {
    ids?: string[];
    operation?: string;
    params?: Record<string, unknown>;
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  toastMock.success.mockReset();
  toastMock.error.mockReset();
  toastMock.warning.mockReset();
  toastMock.info.mockReset();
});

describe("Batch processor — per-asset outcomes", () => {
  it("keeps the panel open and lists each failed asset by filename with its error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          success: true,
          data: {
            processed: 1,
            failed: 2,
            results: [
              { id: "img-1", success: true },
              { id: "img-2", success: false, error: "Referenced by published content" },
              { id: "img-3", success: false, error: "Unsupported image format" },
            ],
          },
        }),
      ),
    );

    const { target, cleanup, onClose } = mountPanel();
    try {
      await settle();
      await click(target.querySelector('[data-testid="batch-run"]'));

      await vi.waitFor(() => {
        expect(target.querySelector('[data-testid="batch-failures"]')).not.toBeNull();
      });

      const region = target.querySelector<HTMLElement>('[data-testid="batch-failures"]');
      expect(region).toHaveAttribute("role", "region");
      expect(region).toHaveAttribute("aria-live", "polite");
      expect(region?.textContent).toContain("ocean.png");
      expect(region?.textContent).toContain("Referenced by published content");
      expect(region?.textContent).toContain("forest.png");
      expect(region?.textContent).toContain("Unsupported image format");
      expect(region?.textContent).not.toContain("sunset.png");

      expect(target.querySelectorAll('[data-testid="batch-failure-row"]')).toHaveLength(2);
      expect(target.querySelector('[data-testid="batch-processor"]')).not.toBeNull();
      expect(onClose).not.toHaveBeenCalled();
      expect(toastMock.warning).toHaveBeenCalledWith(expect.stringContaining("2 failed"));
    } finally {
      cleanup();
    }
  });

  it("retries only the failed ids and follows the same operation", async () => {
    const responses = [
      jsonResponse({
        success: true,
        data: {
          processed: 1,
          failed: 2,
          results: [
            { id: "img-1", success: true },
            { id: "img-2", success: false, error: "Temporary read failure" },
            { id: "img-3", success: false, error: "Temporary read failure" },
          ],
        },
      }),
      jsonResponse({
        success: true,
        data: {
          processed: 2,
          failed: 0,
          results: [
            { id: "img-2", success: true },
            { id: "img-3", success: true },
          ],
        },
      }),
    ];
    const fetchMock = vi.fn(async () => responses.shift() ?? jsonResponse({}, 500));
    vi.stubGlobal("fetch", fetchMock);

    const { target, cleanup, onClose } = mountPanel();
    try {
      await settle();
      await click(target.querySelector('[data-testid="batch-run"]'));

      const retryButton = await vi.waitFor(() => {
        const button = target.querySelector<HTMLButtonElement>(
          '[data-testid="batch-retry-failed"]',
        );
        expect(button).not.toBeNull();
        return button!;
      });

      await click(retryButton);

      await vi.waitFor(() => {
        expect(fetchMock).toHaveBeenCalledTimes(2);
      });

      const first = requestBody(fetchMock, 0);
      const retry = requestBody(fetchMock, 1);
      expect(first.ids).toEqual(["img-1", "img-2", "img-3"]);
      expect(retry.ids).toEqual(["img-2", "img-3"]);
      expect(retry.operation).toBe(first.operation);
      expect(retry.params).toEqual(first.params);

      await vi.waitFor(() => {
        expect(onClose).toHaveBeenCalledTimes(1);
      });
      expect(target.querySelector('[data-testid="batch-failures"]')).toBeNull();
    } finally {
      cleanup();
    }
  });

  it("closes the panel on full success and refreshes the gallery", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          success: true,
          data: {
            processed: 3,
            failed: 0,
            results: [
              { id: "img-1", success: true },
              { id: "img-2", success: true },
              { id: "img-3", success: true },
            ],
          },
        }),
      ),
    );

    const onClose = vi.fn();
    const { target, cleanup } = mountPanel({ onClose });
    try {
      await settle();
      await click(target.querySelector('[data-testid="batch-run"]'));

      await vi.waitFor(() => {
        expect(onClose).toHaveBeenCalledTimes(1);
      });

      expect(target.querySelector('[data-testid="batch-failures"]')).toBeNull();
      expect(toastMock.success).toHaveBeenCalledWith("Processed 3 assets.");
      expect(toastMock.warning).not.toHaveBeenCalled();
      expect(toastMock.error).not.toHaveBeenCalled();
    } finally {
      cleanup();
    }
  });
});
