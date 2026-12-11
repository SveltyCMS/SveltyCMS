/**
 * @file tests/unit/services/content-package-export.test.ts
 * @description Content export must query the collection by id (its display name
 * may differ), use one filter for plan and run, fill the media map for nested
 * media, and take the CMS version from the package manifest's version source.
 */

import { describe, expect, it, vi, beforeEach } from "vitest";
import pkg from "@root/package.json";

const state = vi.hoisted(() => {
  const schema = {
    _id: "pages",
    name: "Pages",
    fields: [{ db_fieldName: "title", type: "text" }],
  };
  const entries = [
    {
      _id: "p1",
      title: "One",
      blocks: [{ image: { url: "https://cdn.example/one.jpg" } }],
    },
    { _id: "p2", title: "Two" },
  ];
  const adapter = {
    type: "sqlite",
    crud: {
      count: vi.fn().mockResolvedValue({ success: true, data: entries.length }),
      findMany: vi.fn().mockResolvedValue({ success: true, data: entries }),
    },
  };
  return { schema, entries, adapter };
});

vi.mock("@src/databases/db", () => ({ dbAdapter: state.adapter }));

vi.mock("@stores/content-registry.svelte", () => ({
  contentStore: {
    getCollections: () => [state.schema],
    getCollection: () => state.schema,
  },
}));

import { contentPackageService } from "@src/services/core/content-package-service";

describe("content package export", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.adapter.crud.count.mockResolvedValue({ success: true, data: state.entries.length });
    state.adapter.crud.findMany.mockResolvedValue({ success: true, data: state.entries });
  });

  it("queries the collection by id, not its display name", async () => {
    const plan = await contentPackageService.planExport({
      collections: ["pages"],
      tenantId: "t1",
    });

    expect(plan.totalEntries).toBe(2);
    expect(state.adapter.crud.count).toHaveBeenCalledWith(
      "pages",
      expect.any(Object),
      expect.any(Object),
    );
  });

  it("uses the same filter in plan and run for the global tenant", async () => {
    await contentPackageService.planExport({ collections: ["pages"], tenantId: "global" });
    const planFilter = state.adapter.crud.count.mock.calls[0]?.[1];

    await contentPackageService.runExport({ collections: ["pages"], tenantId: "global" });
    const runFilter = state.adapter.crud.findMany.mock.calls[0]?.[1];

    expect(runFilter).toEqual(planFilter);
  });

  it("fills the media map for media nested in arrays", async () => {
    const result = await contentPackageService.runExport({
      collections: ["pages"],
      tenantId: "t1",
      includeMedia: true,
    });

    expect(result.mediaMap).toHaveProperty("https://cdn.example/one.jpg");
    expect(result.manifest.resources.pages).toBe(2);
  });

  it("takes the CMS version from the package", async () => {
    const result = await contentPackageService.runExport({
      collections: ["pages"],
      tenantId: "t1",
    });
    expect(result.manifest.cmsVersion).toBe(pkg.version);
  });
});
