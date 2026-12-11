/**
 * @file tests/unit/services/webhook-lifecycle-events.test.ts
 * @description Pins the webhook/outbox lifecycle events the write lane emits:
 * publish/unpublish on status transitions, soft-delete marking, and restore.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const { enqueueBuffered, outboxDisabled } = vi.hoisted(() => ({
  enqueueBuffered: vi.fn(),
  outboxDisabled: { value: false },
}));

vi.mock("@src/services/sdk/namespaces/collections/lazy-services", () => ({
  getOutboxLazy: vi.fn().mockResolvedValue({
    isOutboxDisabled: () => outboxDisabled.value,
    outboxService: { enqueueBuffered },
  }),
  getResponseCacheLazy: vi.fn().mockResolvedValue({
    invalidateCollection: vi.fn(),
    invalidateAll: vi.fn(),
    invalidateLocal: vi.fn(),
  }),
  getPubSubLazy: vi.fn(),
  getWorkflowServiceLazy: vi.fn(),
}));

vi.mock("@src/databases/cache/cache-service", () => ({
  cacheService: {
    clearByTags: vi.fn().mockResolvedValue(undefined),
    clearByPattern: vi.fn().mockResolvedValue(undefined),
    bumpCollectionEpoch: vi.fn(),
  },
}));

import {
  scheduleEntryRestoreEvent,
  schedulePostWrite,
} from "@src/services/sdk/namespaces/collections/post-write";
import type { Schema } from "@src/content/types";

const schema = { _id: "posts", name: "Posts" } as unknown as Schema;
const TENANT = "tenant-a";

function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function write(
  action: "create" | "update" | "delete",
  id: string,
  data: unknown,
  options: Record<string, unknown> = {},
): void {
  schedulePostWrite(
    {} as never,
    action,
    schema,
    "posts",
    TENANT as never,
    id,
    data,
    { _id: "u1" },
    options as never,
  );
}

function eventsFor(id: string): Array<{ event: string; payload: Record<string, unknown> }> {
  return enqueueBuffered.mock.calls
    .filter((call) => call[2] === id)
    .map((call) => ({ event: call[0] as string, payload: call[3] as Record<string, unknown> }));
}

describe("entry lifecycle webhook events", () => {
  beforeEach(() => {
    enqueueBuffered.mockClear();
    outboxDisabled.value = false;
  });

  it("emits entry:publish on a draft→published update", async () => {
    write("create", "post-1", { _id: "post-1", status: "draft" });
    await settle();
    expect(eventsFor("post-1").map((e) => e.event)).not.toContain("entry:publish");

    write("update", "post-1", { _id: "post-1", status: "published" });
    await settle();

    expect(eventsFor("post-1").map((e) => e.event)).toContain("entry:publish");
  });

  it("emits entry:publish for a published create", async () => {
    write("create", "post-2", { _id: "post-2", status: "published" });
    await settle();

    const events = eventsFor("post-2").map((e) => e.event);
    expect(events).toContain("entry:publish");
  });

  it("emits entry:unpublish when a published entry returns to draft", async () => {
    write("create", "post-3", { _id: "post-3", status: "published" });
    await settle();
    write("update", "post-3", { _id: "post-3", status: "draft" });
    await settle();

    expect(eventsFor("post-3").map((e) => e.event)).toContain("entry:unpublish");
  });

  it("does not re-emit publish for an unrelated edit of a published entry", async () => {
    write("update", "post-4", { _id: "post-4", status: "published" }); // seeds the status cache
    await settle();
    enqueueBuffered.mockClear();

    write("update", "post-4", { _id: "post-4", status: "published", title: "Edited" });
    await settle();

    expect(eventsFor("post-4").map((e) => e.event)).not.toContain("entry:publish");
  });

  it("marks a soft delete in the payload and a hard delete as permanent", async () => {
    write("delete", "post-soft", null, { permanent: false });
    write("delete", "post-hard", null, { permanent: true });
    await settle();

    const soft = eventsFor("post-soft")[0];
    expect(soft.event).toBe("entry:delete");
    expect(soft.payload).toMatchObject({ softDelete: true, isDeleted: true, permanent: false });

    const hard = eventsFor("post-hard")[0];
    expect(hard.payload).toMatchObject({ softDelete: false, isDeleted: false, permanent: true });
  });

  it("emits entry:restore from the shared restore helper", async () => {
    scheduleEntryRestoreEvent(
      schema,
      "posts",
      TENANT as never,
      "post-restored",
      { _id: "post-restored" },
      { _id: "u1" },
    );
    await settle();

    const restore = eventsFor("post-restored")[0];
    expect(restore.event).toBe("entry:restore");
    expect(restore.payload).toMatchObject({ restored: true, softDelete: false });
  });
});
