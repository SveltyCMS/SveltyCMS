/**
 * @file src/routes/(app)/config/queue/queue.remote.ts
 * @description Queue management remote functions for client-side actions.
 *
 * ### Features:
 * - Admin-only mutations (retry / delete / clear completed)
 */

import { command, getRequestEvent } from "$app/server";
import { isAdmin } from "@src/databases/auth/constants";
import { raise } from "@utils/error-handling";
import { lazyModule } from "@utils/lazy-module";
import * as v from "valibot";

const loadQueueActions = /* @__PURE__ */ lazyModule(() => import("./queue-actions.server"));

const jobIdSchema = v.pipe(v.string(), v.minLength(1), v.maxLength(256));
const emptyInputSchema = v.optional(v.object({}), {});

function requireAdmin() {
  const event = getRequestEvent();
  if (!event.locals.user) {
    raise(401, "Unauthorized");
  }
  if (!(event.locals.isAdmin === true || isAdmin(event.locals.user))) {
    raise(403, "Admin privileges required", "FORBIDDEN");
  }
}

export const retryJob = command(jobIdSchema, async (jobId) => {
  requireAdmin();
  const { retryJob: fn } = await loadQueueActions();
  return fn(jobId);
});

export const deleteJob = command(jobIdSchema, async (jobId) => {
  requireAdmin();
  const { deleteJob: fn } = await loadQueueActions();
  return fn(jobId);
});

export const clearCompleted = command(emptyInputSchema, async () => {
  requireAdmin();
  const { clearCompleted: fn } = await loadQueueActions();
  return fn();
});

export const retryFailed = command(emptyInputSchema, async () => {
  requireAdmin();
  const { retryFailed: fn } = await loadQueueActions();
  return fn();
});
