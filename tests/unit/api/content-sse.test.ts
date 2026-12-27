/**
 * @file tests/unit/api/content-sse.test.ts
 * @description Tests for SSE event payload normalization, tenant filtering, wire
 * frames, the debounced flush scheduler, per-event SSE authorization, and the
 * collection-scoped Yjs collaboration ACL.
 *
 * Features:
 * - Payload normalization and tenant-scoped event delivery
 * - Wire frame round-trip and debounced flush scheduling
 * - Yjs document/collection event authorization, decision cache, and collaboration access
 * - Yjs entry docId validation and collection read/write ACL enforcement
 */

import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import type { RequestEvent } from "@sveltejs/kit";
import type { DatabaseId, ISODateString } from "@src/content/types";
import { redactSecretsDeep } from "@utils/security/stream-redaction";
import { SseFrameBuffer, parseSseData } from "@utils/sse-client";
import { eventBus } from "@utils/event-bus";
import {
  handleContentEventsStream,
  normalizeSseEventPayload,
} from "../../../src/routes/api/[...path]/handlers/content";
import {
  createSseAuthorizer,
  isSseEventAllowed,
  sseAccessCacheKey,
} from "@api/[...path]/handlers/sse-authorization";
import { hasCollaborationAccess } from "@src/services/collaboration/access";
import { invalidatePermissionCache, registerPermission } from "@src/databases/auth/permissions";
import type { Permission, Role, User } from "@src/databases/auth/types";
import { PermissionAction, PermissionType } from "@src/databases/auth/permission-constants";
import {
  parseEntryDocId,
  assertCollaborationAccess,
} from "@src/routes/api/collaboration/yjs/yjs-access";
import { AppError } from "@utils/error-handling";

describe("normalizeSseEventPayload", () => {
  it("maps content:update to content_update type", () => {
    const result = normalizeSseEventPayload({
      event: "content:update",
      data: { version: 42, tenantId: "all" },
    });

    expect(result).toMatchObject({
      type: "content_update",
      event: "content:update",
      version: 42,
      tenantId: "all",
    });
    expect(result?.timestamp).toBeTypeOf("number");
  });

  it("filters events for a different tenant", () => {
    const result = normalizeSseEventPayload(
      {
        event: "content:update",
        data: { version: 1, tenantId: "tenant-a" },
      },
      "tenant-b",
    );

    expect(result).toBeNull();
  });

  it("allows broadcast events with tenantId all", () => {
    const result = normalizeSseEventPayload(
      {
        event: "content:update",
        data: { version: 1, tenantId: "all" },
      },
      "tenant-b",
    );

    expect(result?.type).toBe("content_update");
  });

  it("delivers tenant-scoped events only to matching subscribers", () => {
    const match = normalizeSseEventPayload(
      { event: "content:update", data: { version: 2, tenantId: "global" } },
      "global",
    );
    const mismatch = normalizeSseEventPayload(
      { event: "content:update", data: { version: 2, tenantId: "global" } },
      "tenant-other",
    );

    expect(match?.type).toBe("content_update");
    expect(mismatch).toBeNull();
  });

  it("does not treat null tenantId as cross-tenant wildcard", () => {
    const forTenantB = normalizeSseEventPayload(
      { event: "content:update", data: { version: 3, tenantId: null } },
      "tenant-b",
    );

    expect(forTenantB?.tenantId).toBeNull();
    expect(forTenantB?.type).toBe("content_update");
  });
});

describe("content SSE wire frame", () => {
  it("emits a frame the client can parse: timestamp stays numeric, frame is terminated", () => {
    const payload = normalizeSseEventPayload({ event: "content:update", data: { version: 7 } });
    const frame = `data: ${JSON.stringify(redactSecretsDeep(payload))}\n\n`;

    expect(frame.endsWith("\n\n")).toBe(true);
    const parsed = JSON.parse(frame.slice("data: ".length, -2));
    // Regression: the serialized payload used to be redacted as TEXT, so the 13-digit
    // epoch-ms became `"timestamp":[REDACTED]` and the client answered
    // `Unexpected token 'R', ... is not valid JSON`.
    expect(parsed.timestamp).toBeTypeOf("number");
    expect(parsed.version).toBe(7);
  });

  it("round-trips server frame -> client parser", () => {
    const payload = normalizeSseEventPayload({ event: "content:update", data: { version: 9 } });
    const frames = new SseFrameBuffer().push(
      `data: ${JSON.stringify(redactSecretsDeep(payload))}\n\n`,
    );

    expect(frames).toHaveLength(1);
    const parsed = parseSseData(frames[0].data);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value).toMatchObject({ version: 9, type: "content_update" });
  });
});

// ─── Debounced flush scheduling ──────────────────────────────────────────────

type SseEventPayload = { event?: string; data?: Record<string, unknown> };
type SseListener = (payload: SseEventPayload) => void;

interface SseChunk {
  done: boolean;
  value?: string;
}

interface SseHarness {
  emit: (payload: SseEventPayload) => void;
  abort: () => void;
  read: () => Promise<SseChunk>;
}

const TEST_TENANT = "tenant-sse" as DatabaseId;
/** Authenticated subscriber: `/api/events` already requires `collection:read`. */
const TEST_USER = {
  _id: "sse-admin",
  email: "sse@example.com",
  role: "admin",
  isAdmin: true,
  permissions: [],
} as unknown as NonNullable<App.Locals["user"]>;

/**
 * Connects the real stream handler and exposes its wildcard listener plus the
 * response body reader, so tests can drive events and observe batched chunks.
 */
async function connectSse(tenantId: DatabaseId = TEST_TENANT): Promise<SseHarness> {
  let listener: SseListener | undefined;

  vi.spyOn(eventBus, "on").mockImplementation((eventName, wildcardListener) => {
    if (eventName === "*") listener = wildcardListener as unknown as SseListener;
    return eventBus;
  });
  // Call through: the handler removes only its own listener on cleanup.
  vi.spyOn(eventBus, "off");

  const abortController = new AbortController();
  const event = {
    request: {
      method: "GET",
      headers: new Headers(),
      signal: abortController.signal,
    },
    locals: { user: TEST_USER, roles: [] },
    url: new URL("http://localhost/api/events"),
  } as unknown as RequestEvent;

  const response = await handleContentEventsStream(event, tenantId);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();

  return {
    emit: (payload) => {
      const target = listener;
      if (!target) throw new Error("SSE wildcard listener was not registered");
      target(payload);
    },
    abort: () => abortController.abort(),
    read: async () => {
      const { done, value } = await reader.read();
      return done ? { done: true } : { done: false, value: decoder.decode(value) };
    },
  };
}

/** Consumes the two startup frames so later reads only observe event batches. */
async function readConnectedFrames(harness: SseHarness) {
  const first = await harness.read();
  const second = await harness.read();

  expect(first.done).toBe(false);
  expect(first.value).toContain("event: connected");
  expect(second.done).toBe(false);
  expect(second.value).toContain(": connected");
}

/**
 * Drains the authorization chain for events emitted in the current tick. Real
 * timers are faked in these tests, so `advanceTimersByTimeAsync(0)` is the
 * deterministic way to flush chained microtasks without firing the 32ms flush.
 */
async function flushAuthorization(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

describe("content SSE debounced flush", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("owns only the 30s keep-alive timer while idle", async () => {
    vi.useFakeTimers();
    const harness = await connectSse();

    // A continuous 32ms flush interval would make this 2 (or more) per connection.
    expect(vi.getTimerCount()).toBe(1);

    vi.advanceTimersByTime(30_000);
    // The keep-alive re-arms; no flush timer appears without an event.
    expect(vi.getTimerCount()).toBe(1);

    harness.abort();
  });

  it("schedules exactly one flush for a single event after the 32ms window", async () => {
    vi.useFakeTimers();
    const harness = await connectSse();
    await readConnectedFrames(harness);

    harness.emit({ event: "content:update", data: { version: 42, collection: "*" } });
    // The first event for a subject is authorized asynchronously (microtasks).
    await flushAuthorization();
    expect(vi.getTimerCount()).toBe(2); // keep-alive + one flush timer

    let resolved = false;
    const pendingRead = harness.read().then((chunk) => {
      resolved = true;
      return chunk;
    });
    await Promise.resolve();
    expect(resolved).toBe(false);

    vi.advanceTimersByTime(31);
    await Promise.resolve();
    expect(resolved).toBe(false); // nothing enqueued before the 32ms window elapses
    expect(vi.getTimerCount()).toBe(2);

    vi.advanceTimersByTime(1);
    const chunk = await pendingRead;

    expect(resolved).toBe(true);
    expect(chunk.done).toBe(false);
    expect(chunk.value).toContain('"version":42');
    expect(vi.getTimerCount()).toBe(1); // flush timer cleared after firing

    harness.abort();
  });

  it("coalesces events inside one window into a single ordered batch", async () => {
    vi.useFakeTimers();
    const harness = await connectSse();
    await readConnectedFrames(harness);

    harness.emit({ event: "content:update", data: { version: 1, collection: "*" } });
    harness.emit({ event: "content:update", data: { version: 2, collection: "*" } });
    await flushAuthorization();
    expect(vi.getTimerCount()).toBe(2); // second event reuses the pending timer

    vi.advanceTimersByTime(32);
    const chunk = await harness.read();

    expect(chunk.done).toBe(false);
    const frames = (chunk.value ?? "").split("\n\n").filter((frame) => frame.length > 0);
    expect(frames).toHaveLength(2);
    const versions = frames.map((frame) => {
      expect(frame.startsWith("data: ")).toBe(true);
      return (JSON.parse(frame.slice("data: ".length)) as { version: number }).version;
    });
    expect(versions).toEqual([1, 2]);

    harness.abort();
  });

  it("cancels a pending flush when the client aborts before the window elapses", async () => {
    vi.useFakeTimers();
    const harness = await connectSse();
    await readConnectedFrames(harness);

    harness.emit({ event: "content:update", data: { version: 9, collection: "*" } });
    await flushAuthorization();
    expect(vi.getTimerCount()).toBe(2);

    harness.abort();

    expect(vi.getTimerCount()).toBe(0); // keep-alive and pending flush both cancelled
    expect(eventBus.off).toHaveBeenCalledWith("*", expect.any(Function));

    vi.advanceTimersByTime(32);
    expect(await harness.read()).toEqual({ done: true });
  });

  it("drops events the subscriber is not authorized to see", async () => {
    vi.useFakeTimers();
    const harness = await connectSse();
    await readConnectedFrames(harness);

    // Unknown doc channel, a Yjs channel with a broadcast tenant, and an event
    // shape with no collection subject: all fail closed and never buffer.
    harness.emit({
      event: "yjs:sync",
      data: {
        docId: "not-an-entry-doc",
        updateBase64: "AAAA",
        origin: "server",
        tenantId: TEST_TENANT,
      },
    });
    harness.emit({
      event: "yjs:awareness",
      data: {
        docId: "entry:posts:entry-1",
        updateBase64: "AAAA",
        origin: "server",
        tenantId: "all",
      },
    });
    harness.emit({
      event: "chat:message",
      data: { text: "secret", tenantId: TEST_TENANT },
    });
    await flushAuthorization();

    // Only the keep-alive timer exists — no flush was scheduled for a dropped event.
    expect(vi.getTimerCount()).toBe(1);

    harness.abort();
  });

  it("cancelling the response body releases the wildcard listener and timers", async () => {
    vi.useFakeTimers();
    const listenersBefore = eventBus.listenerCount("*");
    const abortController = new AbortController();
    const removeAbortSpy = vi.spyOn(abortController.signal, "removeEventListener");
    const event = {
      request: {
        method: "GET",
        headers: new Headers(),
        signal: abortController.signal,
      },
      locals: { user: TEST_USER, roles: [] },
      url: new URL("http://localhost/api/events"),
    } as unknown as RequestEvent;

    const response = await handleContentEventsStream(event, TEST_TENANT);
    expect(eventBus.listenerCount("*")).toBe(listenersBefore + 1);

    const reader = response.body!.getReader();
    // Consume the startup frames so the next read only observes buffered events.
    await reader.read();
    await reader.read();

    const wildcard = eventBus.listeners("*").at(-1) as (payload: SseEventPayload) => void;
    wildcard({
      event: "content:update",
      data: { version: 77, collection: "*", tenantId: TEST_TENANT },
    });
    await flushAuthorization();
    // Keep-alive + pending 32ms flush timer.
    expect(vi.getTimerCount()).toBe(2);

    await reader.cancel("client disconnected");

    expect(eventBus.listenerCount("*")).toBe(listenersBefore);
    expect(vi.getTimerCount()).toBe(0);
    expect(removeAbortSpy).toHaveBeenCalledWith("abort", expect.any(Function));

    abortController.abort();
    expect(eventBus.listenerCount("*")).toBe(listenersBefore);
  });
});

describe("sse-authorization", () => {
  const NOW = "2026-01-01T00:00:00Z" as ISODateString;
  const TENANT = "tenant-a";

  const roles: Role[] = [
    {
      _id: "admin" as DatabaseId,
      name: "Admin",
      description: "Administrator",
      permissions: [],
      isAdmin: true,
    },
    {
      _id: "viewer" as DatabaseId,
      name: "Viewer",
      description: "Can read every collection",
      permissions: ["collection:read"],
      isAdmin: false,
    },
    {
      _id: "reporter" as DatabaseId,
      name: "Reporter",
      description: "Can read posts only",
      permissions: ["collection:read:posts"],
      isAdmin: false,
    },
    {
      _id: "guest" as DatabaseId,
      name: "Guest",
      description: "No collection permissions",
      permissions: [],
      isAdmin: false,
    },
  ];

  function user(role: string, isAdmin = false): User {
    return {
      _id: `${role}-user` as DatabaseId,
      email: `${role}@example.com`,
      role,
      isAdmin,
      permissions: [],
      createdAt: NOW,
      updatedAt: NOW,
    };
  }

  function yjsPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      docId: "entry:posts:entry-1",
      updateBase64: "AAAA",
      origin: "server",
      tenantId: TENANT,
      ...overrides,
    };
  }

  describe("SSE event authorization", () => {
    beforeEach(() => {
      invalidatePermissionCache();
      const permissions: Permission[] = [
        {
          _id: "collection:read" as DatabaseId,
          name: "Read Content",
          action: PermissionAction.READ,
          type: PermissionType.COLLECTION,
        },
        {
          _id: "collection:read:posts" as DatabaseId,
          name: "Read Posts",
          action: PermissionAction.READ,
          type: PermissionType.COLLECTION,
          contextId: "posts",
        },
      ];
      for (const permission of permissions) registerPermission(permission);
    });

    describe("Yjs document channels", () => {
      it("allows an admin subscriber in the same tenant", () => {
        expect(
          isSseEventAllowed({
            event: "yjs:sync",
            payload: yjsPayload(),
            user: user("admin", true),
            tenantId: TENANT,
          }),
        ).toBe(true);
      });

      it("allows a subscriber with the global collection:read grant", () => {
        expect(
          isSseEventAllowed({
            event: "yjs:awareness",
            payload: yjsPayload(),
            user: user("viewer"),
            roles,
            tenantId: TENANT,
          }),
        ).toBe(true);
      });

      it("allows a collection-scoped read grant only for that collection", () => {
        const reporter = user("reporter");

        expect(
          isSseEventAllowed({
            event: "yjs:sync",
            payload: yjsPayload(),
            user: reporter,
            roles,
            tenantId: TENANT,
          }),
        ).toBe(true);
        expect(
          isSseEventAllowed({
            event: "yjs:sync",
            payload: yjsPayload({ docId: "entry:secrets:entry-1" }),
            user: reporter,
            roles,
            tenantId: TENANT,
          }),
        ).toBe(false);
      });

      it("denies a subscriber without any collection grant", () => {
        expect(
          isSseEventAllowed({
            event: "yjs:sync",
            payload: yjsPayload(),
            user: user("guest"),
            roles,
            tenantId: TENANT,
          }),
        ).toBe(false);
      });

      it("denies a tenant mismatch even for an admin", () => {
        expect(
          isSseEventAllowed({
            event: "yjs:sync",
            payload: yjsPayload({ tenantId: "tenant-b" }),
            user: user("admin", true),
            tenantId: TENANT,
          }),
        ).toBe(false);
        // A Yjs document may not use the broadcast wildcard.
        expect(
          isSseEventAllowed({
            event: "yjs:sync",
            payload: yjsPayload({ tenantId: "all" }),
            user: user("admin", true),
            tenantId: TENANT,
          }),
        ).toBe(false);
      });

      it("denies a malformed docId, a missing update payload and anonymous callers", () => {
        const admin = user("admin", true);

        expect(
          isSseEventAllowed({
            event: "yjs:sync",
            payload: yjsPayload({ docId: "posts:1" }),
            user: admin,
            tenantId: TENANT,
          }),
        ).toBe(false);
        expect(
          isSseEventAllowed({
            event: "yjs:sync",
            payload: yjsPayload({ docId: undefined }),
            user: admin,
            tenantId: TENANT,
          }),
        ).toBe(false);
        expect(
          isSseEventAllowed({
            event: "yjs:sync",
            payload: yjsPayload({ updateBase64: undefined }),
            user: admin,
            tenantId: TENANT,
          }),
        ).toBe(false);
        expect(
          isSseEventAllowed({
            event: "yjs:sync",
            payload: yjsPayload(),
            user: null,
            tenantId: TENANT,
          }),
        ).toBe(false);
      });
    });

    describe("collection events", () => {
      it("allows a collection event the subscriber may read", () => {
        expect(
          isSseEventAllowed({
            event: "form:submit",
            payload: { collection: "posts", tenantId: TENANT },
            user: user("reporter"),
            roles,
            tenantId: TENANT,
          }),
        ).toBe(true);
      });

      it("denies a collection the subscriber may not read", () => {
        expect(
          isSseEventAllowed({
            event: "form:submit",
            payload: { collection: "secrets", tenantId: TENANT },
            user: user("reporter"),
            roles,
            tenantId: TENANT,
          }),
        ).toBe(false);
      });

      it("requires the global grant for the tenant-wide collection wildcard", () => {
        expect(
          isSseEventAllowed({
            event: "content:update",
            payload: { collection: "*", tenantId: TENANT },
            user: user("viewer"),
            roles,
            tenantId: TENANT,
          }),
        ).toBe(true);
        expect(
          isSseEventAllowed({
            event: "content:update",
            payload: { collection: "*", tenantId: TENANT },
            user: user("reporter"),
            roles,
            tenantId: TENANT,
          }),
        ).toBe(false);
      });

      it("denies a collection event from another tenant", () => {
        expect(
          isSseEventAllowed({
            event: "content:update",
            payload: { collection: "*", tenantId: "tenant-b" },
            user: user("viewer"),
            roles,
            tenantId: TENANT,
          }),
        ).toBe(false);
      });

      it("denies missing or empty collection ids", () => {
        for (const collection of [undefined, "", null]) {
          expect(
            isSseEventAllowed({
              event: "form:submit",
              payload: { collection, tenantId: TENANT },
              user: user("admin", true),
              tenantId: TENANT,
            }),
          ).toBe(false);
        }
      });
    });

    describe("ai:response events", () => {
      const aiUser = (id: string, permissions: string[] = ["ai:use"]) => ({
        _id: id,
        tenantId: TENANT,
        permissions,
        roles: [],
      });

      it("allows the owning user with matching tenant and ai:use permission (flat and nested data)", () => {
        expect(
          isSseEventAllowed({
            event: "ai:response",
            payload: {
              conversationId: "conv-1",
              ownerId: "alice",
              tenantId: TENANT,
            },
            user: aiUser("alice") as never,
            tenantId: TENANT,
          }),
        ).toBe(true);
        expect(
          isSseEventAllowed({
            event: "ai:response",
            payload: {
              data: { text: "hi", done: true, conversationId: "conv-2", ownerId: "alice" },
              tenantId: TENANT,
            },
            user: aiUser("alice") as never,
            tenantId: TENANT,
          }),
        ).toBe(true);
      });

      it("denies other users, missing conversationId, cross-tenant, and users without ai permission", () => {
        const base = { conversationId: "conv-1", ownerId: "alice", tenantId: TENANT };
        expect(
          isSseEventAllowed({
            event: "ai:response",
            payload: base,
            user: aiUser("bob") as never,
            tenantId: TENANT,
          }),
        ).toBe(false);
        expect(
          isSseEventAllowed({
            event: "ai:response",
            payload: { ...base, conversationId: undefined },
            user: aiUser("alice") as never,
            tenantId: TENANT,
          }),
        ).toBe(false);
        expect(
          isSseEventAllowed({
            event: "ai:response",
            payload: { ...base, tenantId: "tenant-b" },
            user: aiUser("alice") as never,
            tenantId: TENANT,
          }),
        ).toBe(false);
        expect(
          isSseEventAllowed({
            event: "ai:response",
            payload: base,
            user: aiUser("alice", []) as never,
            tenantId: TENANT,
          }),
        ).toBe(false);
      });
    });

    describe("unknown event shapes", () => {
      it("drops non-Yjs events without a collection subject", () => {
        expect(
          isSseEventAllowed({
            event: "chat:message",
            payload: { user: "alice", data: { text: "secret" }, tenantId: TENANT },
            user: user("admin", true),
            tenantId: TENANT,
          }),
        ).toBe(false);
      });

      it("allows private room-less chat:message only for the owner with ai permission and matching tenant", () => {
        const alice = { _id: "alice", tenantId: TENANT, permissions: ["ai:use"], roles: [] };
        const bob = { _id: "bob", tenantId: TENANT, permissions: ["ai:use"], roles: [] };
        const noAi = { _id: "alice", tenantId: TENANT, permissions: [], roles: [] };
        const payload = {
          user: { id: "alice", username: "Alice" },
          data: { text: "hi", room: null, conversationId: "conv-1", ownerId: "alice" },
          tenantId: TENANT,
        };
        expect(
          isSseEventAllowed({
            event: "chat:message",
            payload,
            user: alice as never,
            tenantId: TENANT,
          }),
        ).toBe(true);
        expect(
          isSseEventAllowed({
            event: "chat:message",
            payload,
            user: bob as never,
            tenantId: TENANT,
          }),
        ).toBe(false);
        invalidatePermissionCache();
        expect(
          isSseEventAllowed({
            event: "chat:message",
            payload,
            user: noAi as never,
            tenantId: TENANT,
          }),
        ).toBe(false);
        invalidatePermissionCache();
        expect(
          isSseEventAllowed({
            event: "chat:message",
            payload: { ...payload, tenantId: "other-tenant" },
            user: alice as never,
            tenantId: TENANT,
          }),
        ).toBe(false);
        expect(
          isSseEventAllowed({
            event: "chat:message",
            payload: { ...payload, data: { ...payload.data, room: "team-room" } },
            user: alice as never,
            tenantId: TENANT,
          }),
        ).toBe(false);
        expect(sseAccessCacheKey("chat:message", payload)).toBe("chat:message:alice:conv-1");
        expect(
          sseAccessCacheKey("chat:message", {
            ...payload,
            data: { ...payload.data, room: "team-room" },
          }),
        ).toBeUndefined();
      });

      it("drops an event with no name", () => {
        expect(
          isSseEventAllowed({
            event: undefined,
            payload: { collection: "posts", tenantId: TENANT },
            user: user("admin", true),
            tenantId: TENANT,
          }),
        ).toBe(false);
      });
    });

    describe("per-connection decision cache", () => {
      it("resolves a cached subject without re-evaluating it", async () => {
        const authorizer = createSseAuthorizer({
          user: user("viewer"),
          roles,
          tenantId: TENANT,
        });
        const payload = yjsPayload();

        expect(authorizer.peek("yjs:sync", payload)).toBeUndefined();
        await expect(authorizer.authorize("yjs:sync", payload)).resolves.toBe(true);
        expect(authorizer.peek("yjs:sync", payload)).toBe(true);

        const collectionPayload = { collection: "posts", tenantId: TENANT };
        expect(authorizer.peek("form:submit", collectionPayload)).toBeUndefined();
        await expect(authorizer.authorize("form:submit", collectionPayload)).resolves.toBe(true);
        expect(authorizer.peek("form:submit", collectionPayload)).toBe(true);
      });

      it("caches denials per document so the subscriber is never forwarded", async () => {
        const authorizer = createSseAuthorizer({
          user: user("guest"),
          roles,
          tenantId: TENANT,
        });
        const payload = yjsPayload();

        await expect(authorizer.authorize("yjs:sync", payload)).resolves.toBe(false);
        expect(authorizer.peek("yjs:sync", payload)).toBe(false);
      });

      it("builds stable keys per doc and per collection, none for unknown shapes", () => {
        expect(sseAccessCacheKey("yjs:sync", yjsPayload())).toBe("yjs:entry:posts:entry-1");
        expect(sseAccessCacheKey("form:submit", { collection: "posts" })).toBe("collection:posts");
        expect(sseAccessCacheKey("chat:message", { tenantId: TENANT })).toBeUndefined();
      });
    });
  });

  describe("hasCollaborationAccess", () => {
    beforeEach(() => {
      invalidatePermissionCache();
      registerPermission({
        _id: "collection:read" as DatabaseId,
        name: "Read Content",
        action: PermissionAction.READ,
        type: PermissionType.COLLECTION,
      });
    });

    it("matches the write endpoint rule: scoped or global, admin bypass", () => {
      expect(hasCollaborationAccess(user("admin", true), roles, "write", "posts")).toBe(true);
      expect(hasCollaborationAccess(user("viewer"), roles, "read", "posts")).toBe(true);
      expect(hasCollaborationAccess(user("viewer"), roles, "write", "posts")).toBe(false);
      expect(hasCollaborationAccess(user("guest"), roles, "read", "posts")).toBe(false);
      expect(hasCollaborationAccess(null, roles, "read", "posts")).toBe(false);
    });
  });
});

describe("yjs-acl", () => {
  const NOW = "2026-01-01T00:00:00Z" as ISODateString;

  const roles: Role[] = [
    {
      _id: "admin" as DatabaseId,
      name: "Admin",
      description: "Administrator",
      permissions: [],
      isAdmin: true,
    },
    {
      _id: "editor" as DatabaseId,
      name: "Editor",
      description: "Can read and write content",
      permissions: ["collection:read", "collection:write"],
      isAdmin: false,
    },
    {
      _id: "viewer" as DatabaseId,
      name: "Viewer",
      description: "Can only view content",
      permissions: ["collection:read"],
      isAdmin: false,
    },
    {
      _id: "guest" as DatabaseId,
      name: "Guest",
      description: "No collection permissions",
      permissions: [],
      isAdmin: false,
    },
  ];

  function user(role: string, isAdmin = false): User {
    return {
      _id: `${role}-user` as DatabaseId,
      email: `${role}@example.com`,
      role,
      isAdmin,
      permissions: [],
      createdAt: NOW,
      updatedAt: NOW,
    };
  }

  describe("Yjs collaboration ACL", () => {
    beforeEach(() => {
      invalidatePermissionCache();
      registerPermission({
        _id: "collection:read" as DatabaseId,
        name: "Read Content",
        action: PermissionAction.READ,
        type: PermissionType.COLLECTION,
      });
      registerPermission({
        _id: "collection:write" as DatabaseId,
        name: "Write Content",
        action: PermissionAction.WRITE,
        type: PermissionType.COLLECTION,
      });
    });

    it("parses entry:{collectionId}:{entryId}", () => {
      expect(parseEntryDocId("entry:posts:20000000-0000-7000-8000-000000000001")).toEqual({
        collectionId: "posts",
        entryId: "20000000-0000-7000-8000-000000000001",
      });
      expect(parseEntryDocId("entry:blog-posts:abc")).toEqual({
        collectionId: "blog-posts",
        entryId: "abc",
      });
    });

    it("rejects arbitrary collaboration channels", () => {
      expect(() => parseEntryDocId("posts:1")).toThrow(AppError);
      expect(() => parseEntryDocId("entry:")).toThrow(AppError);
      expect(() => parseEntryDocId("entry:only-collection")).toThrow(AppError);
      expect(() => parseEntryDocId("")).toThrow(AppError);
    });

    it("allows admin write without collection permissions", () => {
      expect(() =>
        assertCollaborationAccess(user("admin", true), roles, "write", "posts"),
      ).not.toThrow();
    });

    it("allows editor write via global collection:write", () => {
      expect(() =>
        assertCollaborationAccess(user("editor"), roles, "write", "posts"),
      ).not.toThrow();
    });

    it("allows viewer read but rejects write", () => {
      expect(() => assertCollaborationAccess(user("viewer"), roles, "read", "posts")).not.toThrow();
      expect(() => assertCollaborationAccess(user("viewer"), roles, "write", "posts")).toThrow(
        AppError,
      );
    });

    it("rejects guest read and write", () => {
      expect(() => assertCollaborationAccess(user("guest"), roles, "read", "posts")).toThrow(
        AppError,
      );
      expect(() => assertCollaborationAccess(user("guest"), roles, "write", "posts")).toThrow(
        AppError,
      );
    });
  });
});
