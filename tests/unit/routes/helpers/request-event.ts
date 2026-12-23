/**
 * @file tests/unit/routes/helpers/request-event.ts
 * @description Minimal RequestEvent builder shared by route-handler unit tests.
 *
 * Features:
 * - JSON request bodies without a full SvelteKit server harness
 * - Admin/editor locals presets with tenant optionality
 * - URL override for handlers that read the request origin/path
 */

import type { RequestEvent } from "@sveltejs/kit";

export interface RouteEventOptions {
  method?: string;
  path: string;
  body?: unknown;
  user?: Record<string, unknown> | null;
  isAdmin?: boolean;
  tenantId?: string | null;
  roles?: Array<Record<string, unknown>>;
  locals?: Record<string, unknown>;
  url?: string;
}

export function makeRouteEvent(options: RouteEventOptions): RequestEvent {
  const url = new URL(options.url ?? `http://localhost/api/${options.path.replace(/^\/+/, "")}`);
  return {
    request: {
      method: (options.method ?? "GET").toUpperCase(),
      headers: new Headers(),
      json: async () => options.body,
    } as unknown as Request,
    url,
    locals: {
      user: options.user === undefined ? { _id: "u1", role: "admin" } : options.user,
      isAdmin: options.isAdmin ?? true,
      ...(options.tenantId === undefined ? {} : { tenantId: options.tenantId }),
      ...(options.roles === undefined ? {} : { roles: options.roles }),
      ...options.locals,
    },
  } as unknown as RequestEvent;
}
