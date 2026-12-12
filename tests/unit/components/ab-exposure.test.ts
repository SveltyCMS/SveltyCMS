/**
 * @vitest-environment jsdom
 * @file tests/unit/components/ab-exposure.test.ts
 * @description Client-side exposure beacon for the public site A/B path.
 *
 * The component is a thin `$effect` wrapper; all delivery logic lives in
 * `recordAbExposure`, which is what these tests drive with an injected fetch
 * and an isolated in-memory storage. The contract under test is the one the
 * server depends on: one POST per experiment per session, a body containing
 * nothing but the placement, and no error surfacing on any failure path.
 *
 * ### Features:
 * - one POST per experiment per session, a new experiment still posts
 * - no request when the variant target is incomplete (no `abVariant` rendered)
 * - non-2xx and network failures resolve without throwing
 * - request body is exactly `{ placement }` (no visitorId, no PII)
 * - CSRF-aware JSON headers plus `keepalive`
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  AB_EXPOSURE_STORAGE_PREFIX,
  recordAbExposure,
  type AbExposureFetch,
} from "@components/site/ab-exposure";

interface MemoryStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function createStorage(): MemoryStorage {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
  };
}

const okResponse = () => new Response(null, { status: 200 });
const createFetch = () => vi.fn<AbExposureFetch>(async () => okResponse());

describe("recordAbExposure", () => {
  let storage: MemoryStorage;

  beforeEach(() => {
    storage = createStorage();
    document.cookie = "csrf_token=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/";
  });

  it("posts once per experiment per session", async () => {
    const fetchImpl = createFetch();

    await recordAbExposure({ placement: "home", experimentId: "exp-1" }, { storage, fetchImpl });
    await recordAbExposure({ placement: "home", experimentId: "exp-1" }, { storage, fetchImpl });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(storage.getItem(`${AB_EXPOSURE_STORAGE_PREFIX}exp-1`)).not.toBeNull();
  });

  it("posts again for a different experiment in the same session", async () => {
    const fetchImpl = createFetch();

    await recordAbExposure({ placement: "home", experimentId: "exp-1" }, { storage, fetchImpl });
    await recordAbExposure({ placement: "about", experimentId: "exp-2" }, { storage, fetchImpl });

    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("sends only the placement in the request body", async () => {
    const fetchImpl = createFetch();

    await recordAbExposure(
      { placement: "home", experimentId: "exp-shape" },
      { storage, fetchImpl },
    );

    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe("/api/plugins/ab-testing/assign");
    expect(init?.method).toBe("POST");
    expect(init?.keepalive).toBe(true);
    expect(init?.credentials).toBe("same-origin");
    expect(init?.headers).toMatchObject({ "Content-Type": "application/json" });
    expect(JSON.parse(String(init?.body))).toEqual({ placement: "home" });
  });

  it("does nothing when the variant target is incomplete", async () => {
    const fetchImpl = createFetch();

    await recordAbExposure({ placement: "", experimentId: "exp-1" }, { storage, fetchImpl });
    await recordAbExposure({ placement: "home", experimentId: "" }, { storage, fetchImpl });

    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("swallows a non-2xx response", async () => {
    const fetchImpl = vi.fn<AbExposureFetch>(async () => new Response(null, { status: 503 }));

    await expect(
      recordAbExposure({ placement: "home", experimentId: "exp-503" }, { storage, fetchImpl }),
    ).resolves.toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("swallows a network failure without retrying in the session", async () => {
    const fetchImpl = vi.fn<AbExposureFetch>(async () => {
      throw new TypeError("network down");
    });

    await expect(
      recordAbExposure({ placement: "home", experimentId: "exp-net" }, { storage, fetchImpl }),
    ).resolves.toBeUndefined();
    await recordAbExposure({ placement: "home", experimentId: "exp-net" }, { storage, fetchImpl });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
