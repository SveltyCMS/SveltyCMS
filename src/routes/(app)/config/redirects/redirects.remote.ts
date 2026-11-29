/**
 * @file src/routes/(app)/config/redirects/redirects.remote.ts
 * @description Redirect management remote functions for client-side actions.
 */

import { command, getRequestEvent } from "$app/server";
import { lazyModule } from "@utils/lazy-module";
import * as v from "valibot";

const loadRedirectsServer = /* @__PURE__ */ lazyModule(() => import("./redirects.server"));

const saveRedirectSchema = v.looseObject({
  id: v.optional(v.string()),
  from: v.pipe(v.string(), v.minLength(1), v.maxLength(2048)),
  to: v.pipe(v.string(), v.minLength(1), v.maxLength(2048)),
  type: v.optional(v.number(), 301),
  active: v.optional(v.boolean(), true),
  isRegex: v.optional(v.boolean(), false),
});

const redirectIdSchema = v.pipe(v.string(), v.minLength(1), v.maxLength(256));

export const saveRedirect = command(saveRedirectSchema, async (data) => {
  const { saveRedirect: fn } = await loadRedirectsServer();
  return fn(getRequestEvent().locals as App.Locals, data);
});

export const deleteRedirect = command(redirectIdSchema, async (id) => {
  const { deleteRedirect: fn } = await loadRedirectsServer();
  return fn(getRequestEvent().locals as App.Locals, id);
});
