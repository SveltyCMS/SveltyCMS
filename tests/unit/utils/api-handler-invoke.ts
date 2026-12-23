/**
 * @file tests/unit/utils/api-handler-invoke.ts
 * @description Direct namespace-handler invoker for API unit tests.
 *
 * Runs a single catch-all namespace handler (e.g. `handleGdprRoutes`,
 * `handleAiRoutes`, `handleAuthUserRoutes`) with the same AppError → Response
 * conversion the production dispatcher applies (`apiHandler`), WITHOUT importing
 * the heavy `src/routes/api/[...path]/+server.ts` graph.
 *
 * ### Features:
 * - Builds a `RequestEvent` via `createMockRequestEvent` (same defaults as `invokeApi`)
 * - Constructs a real `LocalCMS` from `event.locals.dbAdapter` so `cms.auth.*`
 *   forwards to the mocked adapter exactly as the dispatcher does
 * - Derives path segments from `event.url.pathname` (query string stripped, `/api/`
 *   prefix removed) to match `resolveApiRoute` / `parseApiSegments`
 * - Wraps the handler with `apiHandler` so thrown `AppError`s become Responses
 * - `expectHandler` mirrors `expectApi` for status + JSON body assertions
 */

import { apiHandler } from "@utils/api-handler";
import { LocalCMS } from "@src/services/sdk";
import { expect } from "vitest";
import type { RequestEvent } from "@sveltejs/kit";
import type { DatabaseId } from "@src/content/types";
import { createMockRequestEvent, type MockEventOptions } from "./mock-event";

/** Signature shared by every catch-all namespace handler (see `+server.ts` `ApiHandler`). */
export type ApiNamespaceHandler = (
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  segments: string[],
) => Promise<Response> | Response;

/**
 * Derive path segments the same way the dispatcher does: strip the `/api/` mount
 * and split the pathname (the query string is already excluded by `url.pathname`).
 */
function segmentsFromPathname(event: RequestEvent): string[] {
  const pathname = event.url.pathname;
  const start = pathname.startsWith("/api/") ? 5 : 0;
  return pathname.slice(start).split("/").filter(Boolean);
}

/**
 * Run a namespace handler directly with dispatcher-equivalent wrapping.
 *
 * @example
 * const res = await invokeHandler(handleGdprRoutes, {
 *   method: "POST",
 *   path: "gdpr",
 *   body: { action: "export", userId: "u1" },
 *   user: adminUser,
 *   tenantId: "t1",
 *   dbAdapter,
 * });
 */
export async function invokeHandler(
  handler: ApiNamespaceHandler,
  options: MockEventOptions = {},
  segments?: string[],
): Promise<Response> {
  const event = createMockRequestEvent(options);
  const cms = new LocalCMS(event.locals.dbAdapter as never);
  // The dispatcher casts `locals.tenantId` to `DatabaseId` before dispatch; a
  // null tenant reaches handlers (e.g. `handleAiRoutes` tenant gate) as a falsy
  // string-branded value, identical to the production path.
  const tenantId = event.locals.tenantId as DatabaseId;
  const segs = segments ?? segmentsFromPathname(event);
  const wrapped = apiHandler((ev) => handler(ev, cms, tenantId, segs));
  const response = await wrapped(event);
  if (!(response instanceof Response)) {
    throw new Error(`invokeHandler: expected Response, got ${typeof response}`);
  }
  return response;
}

/**
 * invokeHandler + assert status (and optional JSON body), mirroring `expectApi`.
 */
export async function expectHandler<T = unknown>(
  handler: ApiNamespaceHandler,
  options: MockEventOptions,
  expectedStatus: number | number[],
): Promise<{ response: Response; data: T }> {
  const response = await invokeHandler(handler, options);
  const allowed = Array.isArray(expectedStatus) ? expectedStatus : [expectedStatus];
  expect(
    allowed,
    `expected status in [${allowed.join(", ")}], got ${response.status} for ${options.path ?? ""}`,
  ).toContain(response.status);

  let data = null as T;
  const ct = response.headers.get("content-type") || "";
  if (ct.includes("json")) {
    data = (await response.json()) as T;
  } else {
    const text = await response.text();
    data = (text ? text : null) as T;
  }
  return { response, data };
}
