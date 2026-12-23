/**
 * @file tests/unit/routes/queue-remote-admin.test.ts
 * @description Admin-gate contract and runtime delegation tests for the queue
 * remote commands (`queue.remote.ts`).
 *
 * Features:
 * - Source-level contract: every exported command calls `requireAdmin` before
 *   loading `queue-actions.server`
 * - Runtime guards: unauthenticated callers get 401, non-admins get 403
 * - Admin callers delegate each action to the real action module boundary
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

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

const remoteSrc = readFileSync(
  join(process.cwd(), "src/routes/(app)/config/queue/queue.remote.ts"),
  "utf8",
);

/** Slice one exported binding up to the next top-level export (or EOF). */
function exportedBlock(name: string): string {
  const start = remoteSrc.indexOf(`export const ${name}`);
  expect(start, `${name} must be exported`).toBeGreaterThanOrEqual(0);
  const nextExport = remoteSrc.indexOf("\nexport ", start + 1);
  return remoteSrc.slice(start, nextExport === -1 ? undefined : nextExport);
}

describe("queue.remote admin gate contract", () => {
  it("defines requireAdmin checking user + isAdmin", () => {
    expect(remoteSrc).toMatch(/function requireAdmin/);
    expect(remoteSrc).toMatch(/locals\.user/);
    expect(remoteSrc).toMatch(/locals\.isAdmin/);
    expect(remoteSrc).toMatch(/401/);
    expect(remoteSrc).toMatch(/403/);
  });

  it("every exported command calls requireAdmin before action import", () => {
    expect(remoteSrc).toMatch(
      /lazyModule\(\s*\(\)\s*=>\s*import\(["']\.\/queue-actions\.server["']\)\s*\)/,
    );
    for (const name of ["retryJob", "deleteJob", "clearCompleted", "retryFailed"]) {
      const block = exportedBlock(name);
      const adminPos = block.search(/requireAdmin\s*\(\s*\)/);
      const loadPos = block.search(/loadQueueActions\s*\(\s*\)|queue-actions\.server/);
      expect(adminPos, `${name} must call requireAdmin`).toBeGreaterThanOrEqual(0);
      expect(loadPos, `${name} must load queue-actions.server`).toBeGreaterThan(adminPos);
    }
  });
});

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
