/**
 * @file tests/unit/utils/entry-actions-schedule-job.test.ts
 * @description Unit tests for createScheduleJob — the status-transition scheduler bridge.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@src/paraglide/messages", () => ({
  button_cancel: () => "Cancel",
  clone_entry_error: () => "Clone error",
  clone_entry_no_selection_error: () => "No selection",
  delete_entry_error: () => "Delete error",
  delete_entry_no_selection_error: () => "No selection",
  entry_deleted_success: () => "Deleted",
}));

vi.mock("@src/stores/collection-store.svelte.ts", () => ({
  collections: { active: { _id: "posts" } },
  setCollectionValue: vi.fn(),
  setMode: vi.fn(),
}));

vi.mock("@src/stores/toast.svelte.ts", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock("@utils/modal.svelte", () => ({
  DEFAULT_THEMES: [],
  showCloneModal: vi.fn(),
  showConfirm: vi.fn(),
}));

import { createScheduleJob } from "@src/utils/entry-actions";

describe("createScheduleJob", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  function bodyOf(fetchMock: { mock: { calls: unknown[][] } }): {
    taskType: string;
    payload: Record<string, unknown>;
  } {
    return JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string);
  }

  it("returns true and posts the job when the API succeeds", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await expect(
      createScheduleJob(
        "posts",
        { _id: "e1", _scheduledAction: "draft", path: "/a" },
        1_700_000_000_000,
      ),
    ).resolves.toBe(true);

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/system-jobs",
      expect.objectContaining({ method: "POST" }),
    );
    const body = bodyOf(fetchMock);
    expect(body.taskType).toBe("status-transition");
    expect(body.payload).toMatchObject({
      collectionId: "posts",
      entryId: "e1",
      targetStatus: "draft",
      entryPath: "/a",
    });
  });

  it("defaults targetStatus to publish and omits entryPath when absent", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await createScheduleJob("posts", { _id: "e1" }, 1_700_000_000_000);

    const body = bodyOf(fetchMock);
    expect(body.payload.targetStatus).toBe("publish");
    expect(body.payload.entryPath).toBeUndefined();
  });

  it("returns false when the API responds with a non-ok status", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      json: async () => ({ error: "bad request" }),
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await expect(createScheduleJob("posts", { _id: "e1" }, 1_700_000_000_000)).resolves.toBe(false);
  });

  it("returns false when the request throws", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error("network down"));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await expect(createScheduleJob("posts", { _id: "e1" }, 1_700_000_000_000)).resolves.toBe(false);
  });
});
