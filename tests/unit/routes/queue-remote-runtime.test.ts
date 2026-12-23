/**
 * @file tests/unit/routes/queue-remote-runtime.test.ts
 * @description Runtime admin-gate and delegation tests for queue remote commands.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const event = vi.hoisted(() => ({
  locals: {} as Record<string, unknown>,
}));

vi.mock("$app/server", () => ({
  command: (a: unknown, b?: unknown) => (typeof a === "function" ? a : b),
  query: (a: unknown, b?: unknown) => (typeof a === "function" ? a : b),
  getRequestEvent: () => event,
}));

const actionMocks = vi.hoisted(() => ({
  retryJob: vi.fn().mockResolvedValue({ success: true, action: "retry" }),
  deleteJob: vi.fn().mockResolvedValue({ success: true, action: "delete" }),
  clearCompleted: vi.fn().mockResolvedValue({ success: true, action: "clear" }),
  retryFailed: vi.fn().mockResolvedValue({ success: true, action: "retry-all" }),
}));

vi.mock("@src/routes/(app)/config/queue/queue-actions.server", () => actionMocks);

import {
  retryJob,
  deleteJob,
  clearCompleted,
  retryFailed,
} from "@src/routes/(app)/config/queue/queue.remote";

describe("queue remote commands", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    event.locals = {};
  });

  it("rejects unauthenticated callers with 401", async () => {
    await expect(retryJob("job-1")).rejects.toMatchObject({ status: 401 });
    await expect(clearCompleted({})).rejects.toMatchObject({ status: 401 });
    expect(actionMocks.retryJob).not.toHaveBeenCalled();
  });

  it("rejects non-admin callers with 403", async () => {
    event.locals = { user: { _id: "u-editor", role: "editor" }, isAdmin: false };

    await expect(deleteJob("job-1")).rejects.toMatchObject({ status: 403 });
    await expect(retryFailed({})).rejects.toMatchObject({ status: 403 });
    expect(actionMocks.deleteJob).not.toHaveBeenCalled();
  });

  it("delegates all admin actions after the gate passes", async () => {
    event.locals = { user: { _id: "u-admin", role: "admin", isAdmin: true }, isAdmin: true };

    await expect(retryJob("job-1")).resolves.toEqual({ success: true, action: "retry" });
    await expect(deleteJob("job-2")).resolves.toEqual({ success: true, action: "delete" });
    await expect(clearCompleted({})).resolves.toEqual({ success: true, action: "clear" });
    await expect(retryFailed({})).resolves.toEqual({ success: true, action: "retry-all" });

    expect(actionMocks.retryJob).toHaveBeenCalledWith("job-1");
    expect(actionMocks.deleteJob).toHaveBeenCalledWith("job-2");
    expect(actionMocks.clearCompleted).toHaveBeenCalledWith();
    expect(actionMocks.retryFailed).toHaveBeenCalledWith();
  });
});
