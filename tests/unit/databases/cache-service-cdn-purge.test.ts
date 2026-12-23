/**
 * @file tests/unit/databases/cache-service-cdn-purge.test.ts
 * @description Pins the CacheService → CDN invalidation handoff: shared tag
 * expansion, awaited purge completion, and the inactive-CDN short-circuit.
 *
 * Features:
 * - tags are expanded through `expandCdnPurgeTags` before the purge call
 * - `triggerCdnPurge` does not resolve until the CDN purge promise settles
 * - pattern-only invalidations purge everything
 * - an inactive CDN resolves once and never calls `purge`
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CacheService } from "@src/databases/cache/cache-service";
import { expandCdnPurgeTags } from "@src/databases/core/collection-name";

// Full settings mock — incomplete factories leak into later suite files (e.g. magic-link).
vi.mock("@src/services/core/settings-service", async () => {
  const { cacheSettingsPrivate, createSettingsServiceMock } =
    await import("./helpers/settings-service-mock");
  return createSettingsServiceMock(cacheSettingsPrivate);
});

const cdnMock = vi.hoisted(() => {
  const state = { active: true };
  const purge = vi.fn<(options: { tags?: string[]; everything?: boolean }) => Promise<void>>();
  const getInstance = vi.fn(async () => ({
    get active() {
      return state.active;
    },
    purge,
  }));
  return { state, purge, getInstance };
});

vi.mock("@src/services/cdn/cdn-service", () => ({
  CdnService: { getInstance: cdnMock.getInstance },
}));

interface CdnPurgeAccess {
  triggerCdnPurge(pattern: string | null, tags?: string[]): Promise<void>;
}

const triggerCdnPurge = (service: CacheService, pattern: string | null, tags?: string[]) =>
  (service as unknown as CdnPurgeAccess).triggerCdnPurge(pattern, tags);

describe("CacheService CDN purge handoff", () => {
  let service: CacheService;

  beforeEach(() => {
    cdnMock.state.active = true;
    cdnMock.purge.mockReset();
    cdnMock.getInstance.mockClear();
    service = new CacheService();
  });

  afterEach(async () => {
    await service.destroy();
  });

  it("expands collection/doc tags and awaits the purge before resolving", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    cdnMock.purge.mockImplementation(() => gate);

    let settled = false;
    const pending = triggerCdnPurge(service, null, ["collection:posts", "doc:posts:entry-1"]).then(
      () => {
        settled = true;
      },
    );

    await vi.waitFor(() => expect(cdnMock.purge).toHaveBeenCalledTimes(1));
    expect(cdnMock.purge).toHaveBeenCalledWith({
      tags: expandCdnPurgeTags(["collection:posts", "doc:posts:entry-1"]),
    });
    expect(settled).toBe(false);

    release();
    await pending;
    expect(settled).toBe(true);
  });

  it("purges everything when only a pattern is supplied", async () => {
    await triggerCdnPurge(service, "posts:*");

    expect(cdnMock.purge).toHaveBeenCalledWith({ everything: true });
  });

  it("resolves without purging when the CDN is inactive", async () => {
    cdnMock.state.active = false;

    await triggerCdnPurge(service, null, ["doc:posts:entry-1"]);

    expect(cdnMock.purge).not.toHaveBeenCalled();
  });
});
