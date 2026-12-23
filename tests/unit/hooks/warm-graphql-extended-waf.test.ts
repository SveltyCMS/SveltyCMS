/**
 * @file tests/unit/hooks/warm-graphql-extended-waf.test.ts
 * @description Warm-lane body WAF parity for GraphQL POST and extended collection
 * writes (bulk create/update, batch/batch-clone, increment, status). The lane
 * skips `handleSecurity`, so it must read the body once, scan parsed JSON and
 * raw text with the shared scanners, cache the parsed body on `locals`, and
 * reject high/critical payloads with the full pipeline's 403 envelope before
 * handlers persist anything.
 *
 * Features:
 * - Warm GraphQL XSS/SQLi bodies are rejected 403 before the route handler runs
 * - Clean GraphQL POST primes `__graphqlBodyText`/`__graphqlParsedBody` with one read
 * - Invalid/array GraphQL JSON mirrors `handle-security` instead of double-consuming
 * - Extended collection writes reject malicious JSON with 403 and never dispatch
 * - Clean extended bodies are parsed once and cached for the handler
 * - Invalid extended JSON yields the shared 400 `BAD_REQUEST` (never a 500)
 * - `X-Test-Security` does not bypass the warm-lane scan
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestEvent } from "@sveltejs/kit";

const mocks = vi.hoisted(() => ({
  dbAdapter: { connected: true, crud: {} } as Record<string, unknown> | null,
  applyAdapterTenantContext: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  wafInspect: vi.fn(() => ({ blocked: false }) as { blocked: boolean; reason?: string }),
  bulkCreate: vi.fn(),
  bulkUpdate: vi.fn(),
  batchAction: vi.fn(),
  increment: vi.fn(),
  statusUpdate: vi.fn(),
  graphqlPost: vi.fn(),
  recordAuditEntry: vi.fn(),
}));

vi.mock("@src/databases/db", () => ({
  get dbAdapter() {
    return mocks.dbAdapter;
  },
}));

vi.mock("@src/databases/tenant-adapter", () => ({
  applyAdapterTenantContext: mocks.applyAdapterTenantContext,
}));

vi.mock("@src/services/sdk", () => ({
  LocalCMS: class {
    collections = { create: mocks.create, update: mocks.update };
  },
}));

vi.mock("@utils/tenant-isolation.server", () => ({
  isMultiTenantEnabled: () => false,
  resetMultiTenantCache: vi.fn(),
}));

vi.mock("@src/hooks/handle-waf-guard", () => ({
  wafGuard: {
    inspectEvent: mocks.wafInspect,
  },
}));

vi.mock("@src/hooks/handle-audit-logging", () => ({
  recordAuditEntry: mocks.recordAuditEntry,
}));

vi.mock("@src/routes/api/[...path]/handlers/collections", () => ({
  handleCollectionBulkCreate: mocks.bulkCreate,
  handleCollectionBulkUpdate: mocks.bulkUpdate,
  handleCollectionBatchAction: mocks.batchAction,
  handleCollectionIncrement: mocks.increment,
  handleCollectionStatusUpdate: mocks.statusUpdate,
}));

vi.mock("@src/routes/api/graphql/+server", () => ({
  POST: mocks.graphqlPost,
}));

vi.mock("@src/services/security/threat-scan", { spy: true });

import {
  tryCollectionWriteLane,
  tryGraphqlWriteLane,
} from "@src/hooks/handle-collection-write-lane";
import * as threatScan from "@src/services/security/threat-scan";
import {
  clearTurboAuthCache,
  getTurboAuthContext,
  setTurboAuthContext,
} from "@src/hooks/handle-turbo-get";
import { setSystemState } from "@src/stores/system/state.svelte.ts";
import { createMockEvent } from "./test-utils";

const CSRF_TOKEN = "warm-waf-csrf-token";
const ENTRY_ID = "00000000-0000-7000-8000-000000000001";
const XSS = "<script>alert(1)</script>";
const SQLI = "'; DROP TABLE collection_posts; --";

function warmAdmin(sessionId: string) {
  setTurboAuthContext(
    sessionId,
    { _id: "admin-warm-waf", email: "admin@test.local", role: "admin", isAdmin: true } as never,
    [],
    null,
  );
  return getTurboAuthContext(sessionId)!;
}

function makeWriteEvent(
  pathname: string,
  opts: {
    method?: string;
    sessionId: string;
    body?: unknown;
    rawBody?: string;
    headers?: Record<string, string>;
  },
): {
  event: RequestEvent;
  textSpy: ReturnType<typeof vi.spyOn>;
  jsonSpy: ReturnType<typeof vi.spyOn>;
  rawBody: string;
} {
  const method = opts.method ?? "POST";
  const base = createMockEvent(pathname, {
    method,
    sessionCookie: opts.sessionId,
    cookies: { csrf_token: CSRF_TOKEN },
    headers: { "x-csrf-token": CSRF_TOKEN, ...opts.headers },
  });
  const rawBody =
    opts.rawBody !== undefined
      ? opts.rawBody
      : opts.body === undefined
        ? ""
        : JSON.stringify(opts.body);
  const request = new Request(base.url, {
    method,
    headers: {
      "content-type": "application/json",
      "x-csrf-token": CSRF_TOKEN,
      ...opts.headers,
    },
    body: rawBody,
  });
  const textSpy = vi.spyOn(request, "text");
  const jsonSpy = vi.spyOn(request, "json");
  return { event: { ...base, request } as RequestEvent, textSpy, jsonSpy, rawBody };
}

beforeEach(() => {
  clearTurboAuthCache();
  vi.clearAllMocks();
  mocks.dbAdapter = { connected: true, crud: {} };
  mocks.wafInspect.mockReset().mockReturnValue({ blocked: false });
  mocks.applyAdapterTenantContext.mockReset();
  mocks.create.mockReset();
  mocks.update.mockReset();
  mocks.bulkCreate.mockReset();
  mocks.bulkUpdate.mockReset();
  mocks.batchAction.mockReset();
  mocks.increment.mockReset();
  mocks.statusUpdate.mockReset();
  mocks.graphqlPost.mockReset();
  mocks.recordAuditEntry.mockReset();
  setSystemState("READY");
});

afterEach(() => {
  clearTurboAuthCache();
  setSystemState("READY");
});

describe("warm GraphQL write lane payload scan", () => {
  it("rejects XSS in variables with 403 before the GraphQL route runs", async () => {
    const sessionId = "warm-gql-xss";
    warmAdmin(sessionId);
    const resolve = vi.fn();
    const { event } = makeWriteEvent("/api/graphql", {
      sessionId,
      body: {
        query: "mutation CreatePost($input: JSON) { createPost(input: $input) { id } }",
        variables: { input: { title: XSS } },
      },
    });

    const res = await tryGraphqlWriteLane({ event, resolve });

    expect(res.status).toBe(403);
    expect(res.headers.get("x-svelty-lane")).toBe("API_WRITE");
    expect(await res.json()).toMatchObject({
      success: false,
      code: "INTERNAL_ERROR",
      message: "Suspicious payload detected",
    });
    expect(mocks.graphqlPost).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
    expect(threatScan.scanJsonPayload).toHaveBeenCalledTimes(1);
  });

  it("rejects a SQLi GraphQL query with 403 Malicious payload detected", async () => {
    const sessionId = "warm-gql-sqli";
    warmAdmin(sessionId);
    const resolve = vi.fn();
    const { event } = makeWriteEvent("/api/graphql", {
      sessionId,
      body: {
        query: `mutation { createPost(input: "${SQLI}") { id } }`,
      },
    });

    const res = await tryGraphqlWriteLane({ event, resolve });

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      success: false,
      message: "Malicious payload detected",
    });
    expect(mocks.graphqlPost).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
  });

  it("does not let X-Test-Security bypass the warm GraphQL scan", async () => {
    const sessionId = "warm-gql-force";
    warmAdmin(sessionId);
    const resolve = vi.fn();
    const { event } = makeWriteEvent("/api/graphql", {
      sessionId,
      headers: { "X-Test-Security": "true" },
      body: { query: "mutation { createPost { id } }", variables: { title: XSS } },
    });

    const res = await tryGraphqlWriteLane({ event, resolve });

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ message: "Suspicious payload detected" });
    expect(mocks.graphqlPost).not.toHaveBeenCalled();
  });

  it("reads a clean GraphQL body once and primes the route locals", async () => {
    const sessionId = "warm-gql-clean";
    warmAdmin(sessionId);
    const resolve = vi.fn();
    const parsed = {
      query: 'mutation { createPost(input: { title: "Safe title" }) { id } }',
      variables: { id: ENTRY_ID },
    };
    const { event, textSpy, jsonSpy, rawBody } = makeWriteEvent("/api/graphql", {
      sessionId,
      body: parsed,
    });
    mocks.graphqlPost.mockImplementationOnce(async (ev: RequestEvent) => {
      const locals = ev.locals as unknown as {
        __graphqlBodyText?: string;
        __graphqlParsedBody?: Record<string, unknown>;
        __jsonPayloadThreat?: string;
      };
      expect(locals.__graphqlBodyText).toBe(rawBody);
      expect(locals.__graphqlParsedBody).toEqual(parsed);
      expect(locals.__jsonPayloadThreat).toBe("none");
      return new Response('{"data":{"createPost":{"id":"1"}}}', {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const res = await tryGraphqlWriteLane({ event, resolve });

    expect(res.status).toBe(200);
    expect(mocks.graphqlPost).toHaveBeenCalledTimes(1);
    expect(resolve).not.toHaveBeenCalled();
    expect(textSpy).toHaveBeenCalledTimes(1);
    expect(jsonSpy).not.toHaveBeenCalled();
    expect(threatScan.scanJsonPayload).toHaveBeenCalledTimes(1);
    expect(threatScan.scanPayload).toHaveBeenCalledWith(rawBody);
  });

  it("mirrors handle-security on invalid GraphQL JSON without re-reading the stream", async () => {
    const sessionId = "warm-gql-invalid-json";
    warmAdmin(sessionId);
    const resolve = vi.fn();
    const rawBody = '{"query": "mutation { broken"';
    const { event, textSpy } = makeWriteEvent("/api/graphql", { sessionId, rawBody });
    mocks.graphqlPost.mockImplementationOnce(async (ev: RequestEvent) => {
      const locals = ev.locals as unknown as {
        __graphqlBodyText?: string;
        __graphqlParsedBody?: Record<string, unknown>;
      };
      expect(locals.__graphqlBodyText).toBe(rawBody);
      expect(locals.__graphqlParsedBody).toEqual({});
      return new Response('{"errors":[{"message":"Must provide query string."}]}', {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    });

    const res = await tryGraphqlWriteLane({ event, resolve });

    expect(res.status).toBe(400);
    expect(textSpy).toHaveBeenCalledTimes(1);
    expect(mocks.graphqlPost).toHaveBeenCalledTimes(1);
  });

  it("rejects a GraphQL batch array payload with 400 before the route runs", async () => {
    const sessionId = "warm-gql-array";
    warmAdmin(sessionId);
    const resolve = vi.fn();
    const { event } = makeWriteEvent("/api/graphql", {
      sessionId,
      body: [{ query: "{ ping }" }],
    });

    const res = await tryGraphqlWriteLane({ event, resolve });

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      success: false,
      message: "Batch GraphQL array payloads are not supported",
    });
    expect(mocks.graphqlPost).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
  });
});

describe("warm extended collection write payload scan", () => {
  const maliciousCases = [
    {
      name: "bulk create",
      path: "/api/collections/posts/bulk",
      method: "POST",
      body: [{ title: XSS }],
      handler: mocks.bulkCreate,
      message: "Suspicious payload detected",
    },
    {
      name: "bulk update",
      path: "/api/collections/posts/bulk",
      method: "PATCH",
      body: [{ id: ENTRY_ID, data: { title: XSS } }],
      handler: mocks.bulkUpdate,
      message: "Suspicious payload detected",
    },
    {
      name: "batch action",
      path: "/api/collections/posts/batch",
      method: "POST",
      body: { action: "status", entryIds: [ENTRY_ID], status: "draft", note: XSS },
      handler: mocks.batchAction,
      message: "Suspicious payload detected",
    },
    {
      name: "increment",
      path: `/api/collections/posts/${ENTRY_ID}/increment`,
      method: "POST",
      body: { field: "views", amount: 1, note: SQLI },
      handler: mocks.increment,
      message: "Malicious payload detected",
    },
    {
      name: "status update",
      path: `/api/collections/posts/${ENTRY_ID}/status`,
      method: "PATCH",
      body: { status: "publish", note: XSS },
      handler: mocks.statusUpdate,
      message: "Suspicious payload detected",
    },
  ] as const;

  it.each(maliciousCases)(
    "rejects malicious $name JSON with 403 and never dispatches",
    async (c) => {
      const sessionId = `ext-bad-${c.name.replace(/\s+/g, "-")}`;
      warmAdmin(sessionId);
      const resolve = vi.fn();
      const { event } = makeWriteEvent(c.path, {
        method: c.method,
        sessionId,
        body: c.body,
      });

      const res = await tryCollectionWriteLane({ event, resolve });

      expect(res.status).toBe(403);
      expect(res.headers.get("x-svelty-lane")).toBe("API_WRITE");
      expect(await res.json()).toMatchObject({ success: false, message: c.message });
      expect(c.handler).not.toHaveBeenCalled();
      expect(resolve).not.toHaveBeenCalled();
      expect(threatScan.scanJsonPayload).toHaveBeenCalledTimes(1);
    },
  );

  it("does not let X-Test-Security bypass an extended bulk scan", async () => {
    const sessionId = "ext-bulk-force";
    warmAdmin(sessionId);
    const resolve = vi.fn();
    const { event } = makeWriteEvent("/api/collections/posts/bulk", {
      sessionId,
      headers: { "X-Test-Security": "true" },
      body: [{ title: XSS }],
    });

    const res = await tryCollectionWriteLane({ event, resolve });

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ message: "Suspicious payload detected" });
    expect(mocks.bulkCreate).not.toHaveBeenCalled();
  });

  it("rejects invalid extended JSON with the shared 400 BAD_REQUEST envelope", async () => {
    const sessionId = "ext-invalid-json";
    warmAdmin(sessionId);
    const resolve = vi.fn();
    const { event, textSpy } = makeWriteEvent("/api/collections/posts/bulk", {
      sessionId,
      rawBody: "{ not valid json",
    });

    const res = await tryCollectionWriteLane({ event, resolve });

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      success: false,
      code: "BAD_REQUEST",
      message: "Invalid JSON body in request",
    });
    expect(mocks.bulkCreate).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
    expect(textSpy).toHaveBeenCalledTimes(1);
  });

  it("rejects prototype-pollution keys in an extended write with 400", async () => {
    const sessionId = "ext-proto-pollution";
    warmAdmin(sessionId);
    const resolve = vi.fn();
    const { event } = makeWriteEvent("/api/collections/posts/bulk", {
      sessionId,
      rawBody: '[{"__proto__":{"polluted":true}}]',
    });

    const res = await tryCollectionWriteLane({ event, resolve });

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ success: false, code: "PROTOTYPE_POLLUTION" });
    expect(mocks.bulkCreate).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
  });

  const cleanCases = [
    {
      name: "bulk create",
      path: "/api/collections/posts/bulk",
      method: "POST",
      body: [{ title: "Safe title" }],
      handler: mocks.bulkCreate,
      responseStatus: 201,
    },
    {
      name: "bulk update",
      path: "/api/collections/posts/bulk",
      method: "PATCH",
      body: [{ id: ENTRY_ID, data: { title: "Safe title" } }],
      handler: mocks.bulkUpdate,
      responseStatus: 200,
    },
    {
      name: "batch action",
      path: "/api/collections/posts/batch",
      method: "POST",
      body: { action: "status", entryIds: [ENTRY_ID], status: "draft" },
      handler: mocks.batchAction,
      responseStatus: 200,
    },
    {
      name: "batch clone",
      path: "/api/collections/posts/batch-clone",
      method: "POST",
      body: { entryIds: [ENTRY_ID] },
      handler: mocks.batchAction,
      responseStatus: 200,
    },
    {
      name: "increment",
      path: `/api/collections/posts/${ENTRY_ID}/increment`,
      method: "POST",
      body: { field: "views", amount: 1 },
      handler: mocks.increment,
      responseStatus: 200,
    },
    {
      name: "status update",
      path: `/api/collections/posts/${ENTRY_ID}/status`,
      method: "PATCH",
      body: { status: "draft" },
      handler: mocks.statusUpdate,
      responseStatus: 200,
    },
  ] as const;

  it.each(cleanCases)("parses a clean $name body once and reuses the cache", async (c) => {
    const sessionId = `ext-clean-${c.name.replace(/\s+/g, "-")}`;
    warmAdmin(sessionId);
    const resolve = vi.fn();
    const { event, textSpy, jsonSpy } = makeWriteEvent(c.path, {
      method: c.method,
      sessionId,
      body: c.body,
    });
    c.handler.mockImplementationOnce(async (ev: RequestEvent) => {
      const locals = ev.locals as unknown as {
        __parsedJsonBody?: unknown;
        __jsonPayloadThreat?: string;
      };
      expect(locals.__parsedJsonBody).toEqual(c.body);
      expect(locals.__jsonPayloadThreat).toBe("none");
      return new Response('{"success":true}', {
        status: c.responseStatus,
        headers: { "content-type": "application/json" },
      });
    });

    const res = await tryCollectionWriteLane({ event, resolve });

    expect(res.status).toBe(c.responseStatus);
    expect(c.handler).toHaveBeenCalledTimes(1);
    expect(resolve).not.toHaveBeenCalled();
    expect(textSpy).toHaveBeenCalledTimes(1);
    expect(jsonSpy).not.toHaveBeenCalled();
    expect(threatScan.scanJsonPayload).toHaveBeenCalledTimes(1);
  });

  it("scans a pre-parsed extended body cached on locals (raw lane path)", async () => {
    const sessionId = "ext-preparsed";
    warmAdmin(sessionId);
    const resolve = vi.fn();
    const { event } = makeWriteEvent("/api/collections/posts/bulk", { sessionId, body: [] });
    (event.locals as unknown as Record<string, unknown>).__parsedJsonBody = [{ title: XSS }];

    const res = await tryCollectionWriteLane({ event, resolve });

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ message: "Suspicious payload detected" });
    expect(mocks.bulkCreate).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
  });

  it("memoizes the scan and body read across a repeated lane call", async () => {
    const sessionId = "ext-memo";
    warmAdmin(sessionId);
    const resolve = vi.fn();
    const body = [{ title: "Safe title" }];
    const { event, textSpy } = makeWriteEvent("/api/collections/posts/bulk", {
      sessionId,
      body,
    });
    mocks.bulkCreate.mockImplementation(
      async () =>
        new Response('{"success":true}', {
          status: 201,
          headers: { "content-type": "application/json" },
        }),
    );

    const first = await tryCollectionWriteLane({ event, resolve });
    const second = await tryCollectionWriteLane({ event, resolve });

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(textSpy).toHaveBeenCalledTimes(1);
    expect(threatScan.scanJsonPayload).toHaveBeenCalledTimes(1);
    expect(threatScan.scanPayload).toHaveBeenCalledTimes(1);
  });
});
