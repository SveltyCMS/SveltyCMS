/**
 * @file tests/unit/hooks/collection-write-lane-payload-scan.test.ts
 * @description Warm simple collection write lane payload scan: the lane skips
 * `handleSecurity`, so the parsed mutation body must be threat-scanned before
 * persistence. Verifies high/critical XSS/SQLi payloads are rejected with 403
 * (`Suspicious`/`Malicious payload detected`) without persisting, that
 * `X-Test-Security: true` does not bypass the scan, and that clean rich-text
 * mutations still create/update normally.
 *
 * Features:
 * - POST with `<script>` body is rejected 403 and `collections.create` is not called
 * - POST with SQLi body is rejected 403 (`Malicious payload detected`)
 * - `X-Test-Security: true` header does not bypass the warm-lane scan
 * - `locals.__parsedJsonBody` path is scanned too (direct `serveWarmCollectionWrite`)
 * - Clean rich-text create/update still succeeds and persists
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestEvent } from "@sveltejs/kit";

const laneMocks = vi.hoisted(() => ({
  dbAdapter: { connected: true, crud: {} } as Record<string, unknown> | null,
  applyAdapterTenantContext: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
}));

vi.mock("@src/databases/db", () => ({
  get dbAdapter() {
    return laneMocks.dbAdapter;
  },
}));
vi.mock("@src/databases/tenant-adapter", () => ({
  applyAdapterTenantContext: laneMocks.applyAdapterTenantContext,
}));
vi.mock("@src/services/sdk", () => ({
  LocalCMS: class {
    collections = { create: laneMocks.create, update: laneMocks.update };
  },
}));
vi.mock("@src/services/security/threat-scan", { spy: true });

import {
  serveWarmCollectionWrite,
  tryCollectionWriteLane,
} from "@src/hooks/handle-collection-write-lane";
import * as threatScan from "@src/services/security/threat-scan";
import {
  clearTurboAuthCache,
  getTurboAuthContext,
  setTurboAuthContext,
} from "@src/hooks/handle-turbo-get";
import { setSystemState } from "@src/stores/system/state.svelte.ts";
import { createMockEvent } from "./test-utils";

const CSRF_TOKEN = "payload-scan-csrf-token";

const XSS_BODY = {
  title: "<script>alert(1)</script>stored-title",
  content: "<script>alert(2)</script>stored-content",
  status: "draft",
};
const SQLI_BODY = {
  title: "'; DROP TABLE collection_posts; --",
  content: "benign",
  status: "draft",
};
const CLEAN_BODY = {
  title: "Safe Rich Text",
  content: "# Heading\n\n**Bold** rich text, a list:\n- item one\n- item two",
  status: "draft",
};

function makeWriteEvent(
  pathname: string,
  opts: {
    method?: string;
    sessionId: string;
    body?: unknown;
    headers?: Record<string, string>;
  },
): RequestEvent {
  const method = opts.method ?? "POST";
  const base = createMockEvent(pathname, {
    method,
    sessionCookie: opts.sessionId,
    cookies: { csrf_token: CSRF_TOKEN },
    headers: { "x-csrf-token": CSRF_TOKEN, ...opts.headers },
  });
  if (opts.body === undefined) return base;
  const request = new Request(base.url, {
    method,
    headers: {
      "content-type": "application/json",
      "x-csrf-token": CSRF_TOKEN,
      ...opts.headers,
    },
    body: JSON.stringify(opts.body),
  });
  return { ...base, request } as RequestEvent;
}

function warmAdmin(sessionId: string) {
  setTurboAuthContext(
    sessionId,
    { _id: "admin-payload", email: "admin@test.local", role: "admin", isAdmin: true } as never,
    [],
    null,
  );
  return getTurboAuthContext(sessionId)!;
}

beforeEach(() => {
  clearTurboAuthCache();
  vi.clearAllMocks();
  laneMocks.dbAdapter = { connected: true, crud: {} };
  laneMocks.applyAdapterTenantContext.mockReset();
  laneMocks.create.mockReset().mockResolvedValue({ success: true, data: { _id: "entry-1" } });
  laneMocks.update.mockReset().mockResolvedValue({ success: true, data: { _id: "entry-1" } });
  setSystemState("READY");
});

afterEach(() => {
  clearTurboAuthCache();
  setSystemState("READY");
});

describe("warm collection write lane payload scan", () => {
  it("rejects a high-threat XSS body with 403 and does not persist", async () => {
    const sessionId = "payload-scan-xss";
    warmAdmin(sessionId);
    const resolve = vi.fn();
    const event = makeWriteEvent("/api/collections/posts", { sessionId, body: XSS_BODY });

    const res = await tryCollectionWriteLane({ event, resolve });

    expect(res.status).toBe(403);
    expect(res.headers.get("x-svelty-lane")).toBe("API_WRITE");
    expect(await res.json()).toMatchObject({
      success: false,
      code: "INTERNAL_ERROR",
      message: "Suspicious payload detected",
    });
    expect(laneMocks.create).not.toHaveBeenCalled();
    expect(laneMocks.update).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
  });

  it("rejects a critical SQLi body with 403 Malicious payload detected", async () => {
    const sessionId = "payload-scan-sqli";
    warmAdmin(sessionId);
    const resolve = vi.fn();
    const event = makeWriteEvent("/api/collections/posts", { sessionId, body: SQLI_BODY });

    const res = await tryCollectionWriteLane({ event, resolve });

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      success: false,
      code: "INTERNAL_ERROR",
      message: "Malicious payload detected",
    });
    expect(laneMocks.create).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
  });

  it("rejects a malicious PATCH body without calling update", async () => {
    const sessionId = "payload-scan-patch";
    warmAdmin(sessionId);
    const resolve = vi.fn();
    const entryId = "00000000-0000-7000-8000-000000000001";
    const event = makeWriteEvent(`/api/collections/posts/${entryId}`, {
      method: "PATCH",
      sessionId,
      body: { title: "<script>alert(1)</script>" },
    });

    const res = await tryCollectionWriteLane({ event, resolve });

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      success: false,
      message: "Suspicious payload detected",
    });
    expect(laneMocks.update).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
  });

  it("does not let X-Test-Security bypass the warm-lane body scan", async () => {
    const sessionId = "payload-scan-force-header";
    warmAdmin(sessionId);
    const resolve = vi.fn();
    const event = makeWriteEvent("/api/collections/posts", {
      sessionId,
      body: XSS_BODY,
      headers: { "X-Test-Security": "true" },
    });

    const res = await tryCollectionWriteLane({ event, resolve });

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      success: false,
      message: "Suspicious payload detected",
    });
    expect(laneMocks.create).not.toHaveBeenCalled();
  });

  it("scans the parsed-body locals path used by the raw lane", async () => {
    const sessionId = "payload-scan-parsed";
    const turbo = warmAdmin(sessionId);
    const event = createMockEvent("/api/collections/posts", {
      method: "POST",
      sessionCookie: sessionId,
      cookies: { csrf_token: CSRF_TOKEN },
      headers: { "x-csrf-token": CSRF_TOKEN },
    });
    (event.locals as unknown as Record<string, unknown>).__parsedJsonBody = XSS_BODY;

    const res = await serveWarmCollectionWrite(event, turbo);

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      success: false,
      code: "INTERNAL_ERROR",
      message: "Suspicious payload detected",
    });
    expect(laneMocks.create).not.toHaveBeenCalled();
    expect(threatScan.scanJsonPayload).toHaveBeenCalledTimes(1);
  });

  it("admits a clean rich-text create and a clean update", async () => {
    const sessionId = "payload-scan-clean";
    warmAdmin(sessionId);
    const resolve = vi.fn();
    const createEvent = makeWriteEvent("/api/collections/posts", {
      sessionId,
      body: CLEAN_BODY,
    });

    const createRes = await tryCollectionWriteLane({ event: createEvent, resolve });

    expect(createRes.status).toBe(201);
    expect(laneMocks.create).toHaveBeenCalledTimes(1);
    expect(laneMocks.create.mock.calls[0]?.[0]).toBe("posts");
    expect(laneMocks.create.mock.calls[0]?.[1]).toMatchObject(CLEAN_BODY);
    expect(resolve).not.toHaveBeenCalled();

    const entryId = "00000000-0000-7000-8000-000000000001";
    const patchEvent = makeWriteEvent(`/api/collections/posts/${entryId}`, {
      method: "PATCH",
      sessionId,
      body: { title: "Updated Safe Title" },
    });

    const patchRes = await tryCollectionWriteLane({ event: patchEvent, resolve });

    expect(patchRes.status).toBe(200);
    expect(laneMocks.update).toHaveBeenCalledTimes(1);
    expect(laneMocks.update.mock.calls[0]?.[0]).toBe("posts");
    expect(laneMocks.update.mock.calls[0]?.[1]).toBe(entryId);
    expect(laneMocks.update.mock.calls[0]?.[2]).toMatchObject({ title: "Updated Safe Title" });
  });
});
