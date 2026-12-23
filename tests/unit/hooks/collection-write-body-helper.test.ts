/**
 * @file tests/unit/hooks/collection-write-body-helper.test.ts
 * @description Shared `readCollectionWriteBody` helper used by the extended
 * collection handlers: returns the warm-lane cached parsed body, parses cached
 * raw text once, and falls back to `request.json()` for the cold pipeline with
 * one consistent 400 BAD_REQUEST mapping for invalid JSON.
 *
 * Features:
 * - Prefers `locals.__parsedJsonBody` without touching the request stream
 * - Parses `locals.__collectionWriteBodyText` once and caches the parsed value
 * - Falls back to `request.json()` when no lane cache exists
 * - Invalid cached text and rejected cold JSON both raise 400 BAD_REQUEST
 */

import { describe, expect, it, vi } from "vitest";
import { readCollectionWriteBody } from "@src/routes/api/[...path]/handlers/collections";
import { createMockRequestEvent } from "../utils/mock-event";

describe("readCollectionWriteBody", () => {
  it("returns the warm-lane parsed body without reading the request", async () => {
    const event = createMockRequestEvent({ method: "POST", path: "collections/posts/bulk" });
    const parsed = [{ title: "Safe" }];
    (event.locals as unknown as Record<string, unknown>).__parsedJsonBody = parsed;

    await expect(readCollectionWriteBody(event)).resolves.toBe(parsed);
    expect(vi.mocked(event.request.json)).not.toHaveBeenCalled();
  });

  it("parses cached raw text once and caches the parsed body", async () => {
    const event = createMockRequestEvent({ method: "POST", path: "collections/posts/bulk" });
    const parsed = [{ title: "Safe" }];
    const locals = event.locals as unknown as Record<string, unknown>;
    locals.__collectionWriteBodyText = JSON.stringify(parsed);

    await expect(readCollectionWriteBody(event)).resolves.toEqual(parsed);
    expect(locals.__parsedJsonBody).toEqual(parsed);
    expect(vi.mocked(event.request.json)).not.toHaveBeenCalled();
    await expect(readCollectionWriteBody(event)).resolves.toEqual(parsed);
  });

  it("falls back to request.json() for the cold pipeline", async () => {
    const body = [{ title: "Cold" }];
    const event = createMockRequestEvent({
      method: "POST",
      path: "collections/posts/bulk",
      body,
    });

    await expect(readCollectionWriteBody(event)).resolves.toEqual(body);
    expect(vi.mocked(event.request.json)).toHaveBeenCalledTimes(1);
  });

  it("maps invalid cached text to the shared 400 BAD_REQUEST error", async () => {
    const event = createMockRequestEvent({ method: "POST", path: "collections/posts/bulk" });
    (event.locals as unknown as Record<string, unknown>).__collectionWriteBodyText = "{broken";

    await expect(readCollectionWriteBody(event)).rejects.toMatchObject({
      status: 400,
      code: "BAD_REQUEST",
      message: "Invalid JSON body in request",
    });
  });

  it("maps a rejected cold request.json() to the shared 400 BAD_REQUEST error", async () => {
    const event = createMockRequestEvent({ method: "POST", path: "collections/posts/bulk" });
    vi.mocked(event.request.json).mockRejectedValueOnce(new SyntaxError("Unexpected token"));

    await expect(readCollectionWriteBody(event)).rejects.toMatchObject({
      status: 400,
      code: "BAD_REQUEST",
      message: "Invalid JSON body in request",
    });
  });
});
