/**
 * @file tests/unit/services/bulk-publish-workflow-gate.test.ts
 * @description Bulk publishing must pass the same review gate as a single update.
 *
 * WHY: `collectBulkRejections` validated required fields for publish transitions but never
 * consulted the workflow, so a gated collection could be published by sending the same
 * status change through the bulk endpoint that a single update would reject with 403.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const assertPublishAllowed = vi.hoisted(() => vi.fn());

vi.mock("@src/services/sdk/namespaces/collections/lazy-services", () => ({
  getWorkflowServiceLazy: vi.fn(async () => ({ assertPublishAllowed })),
  getPubSubLazy: vi.fn(async () => ({ publish: vi.fn() })),
}));

import {
  collectBulkRejections,
  executeBulkCreate,
  executeBulkUpdate,
} from "@src/services/sdk/namespaces/collections/bulk-operations";
import type { Schema } from "@src/content/types";
import { BULK_TENANT as TENANT, makeBulkContext } from "./helpers/bulk-operations-fixtures";

const schema = { _id: "Posts", name: "Posts", fields: [] } as unknown as Schema;
const hot = { _hasRequiredFields: false, _hasConditionallyRequiredFields: false };
const ctx = {} as never;

function execCtx(overrides: Record<string, unknown> = {}) {
  return {
    user: { _id: "u1", role: "editor" },
    system: false,
    tenantId: TENANT,
    options: {},
    ...overrides,
  } as never;
}

describe("bulk publish workflow gate", () => {
  beforeEach(() => assertPublishAllowed.mockReset());

  it("rejects a publish transition when the workflow gate refuses", async () => {
    assertPublishAllowed.mockRejectedValueOnce(new Error("WORKFLOW_PUBLISH_GATE: review required"));
    const out: Array<{ id: string; message: string }> = [];

    await collectBulkRejections(
      ctx,
      schema,
      hot as never,
      [{ id: "e1", data: { status: "published" } }] as never,
      execCtx(),
      out,
    );

    expect(assertPublishAllowed).toHaveBeenCalledWith("Posts", TENANT, expect.anything(), "e1");
    expect(out).toHaveLength(1);
    expect(out[0]!.id).toBe("e1");
    expect(out[0]!.message).toContain("WORKFLOW_PUBLISH_GATE");
  });

  it("accepts the same transition when the gate allows it", async () => {
    const out: Array<{ id: string; message: string }> = [];

    await collectBulkRejections(
      ctx,
      schema,
      hot as never,
      [{ id: "e1", data: { status: "published" } }] as never,
      execCtx(),
      out,
    );

    expect(out).toHaveLength(0);
  });

  it("gates publish rows on bulk CREATE before anything is written", async () => {
    assertPublishAllowed.mockRejectedValueOnce(new Error("WORKFLOW_PUBLISH_GATE: review required"));
    const { ctx: bulkCtx, calls } = makeBulkContext([], schema);

    await expect(
      executeBulkCreate(bulkCtx, "Posts", [{ title: "x", status: "published" }], {
        user: { _id: "u1", role: "editor", permissions: [] } as never,
        tenantId: TENANT,
      } as never),
    ).rejects.toThrow(/WORKFLOW_PUBLISH_GATE/);

    expect(assertPublishAllowed).toHaveBeenCalledWith("Posts", TENANT, expect.anything());
    expect(calls.bulkInsert).not.toHaveBeenCalled();
  });

  it("does not gate non-publish updates or system writes", async () => {
    const out: Array<{ id: string; message: string }> = [];

    await collectBulkRejections(
      ctx,
      schema,
      hot as never,
      [{ id: "e1", data: { title: "draft edit" } }] as never,
      execCtx(),
      out,
    );
    await collectBulkRejections(
      ctx,
      schema,
      hot as never,
      [{ id: "e2", data: { status: "published" } }] as never,
      execCtx({ system: true }),
      out,
    );

    expect(assertPublishAllowed).not.toHaveBeenCalled();
    expect(out).toHaveLength(0);
  });

  // `collectBulkRejections` is unit-tested above, but bulk UPDATE calls it from
  // inside `executeBulkUpdate`: if that call is dropped or moved after the write,
  // the per-row cases stay green while the endpoint publishes. These drive the
  // real bulk-update entry point and assert on what reached the adapter.
  it("executeBulkUpdate refuses the batch before writing when the gate refuses", async () => {
    assertPublishAllowed.mockRejectedValueOnce(new Error("WORKFLOW_PUBLISH_GATE: review required"));
    const { ctx: bulkCtx, calls } = makeBulkContext([{ _id: "e1" }], schema);

    let failure: (Error & { code?: string }) | undefined;
    try {
      await executeBulkUpdate(bulkCtx, "Posts", [{ id: "e1", data: { status: "published" } }], {
        user: { _id: "u1", role: "editor", permissions: [] } as never,
        tenantId: TENANT,
      } as never);
    } catch (err) {
      failure = err as Error & { code?: string };
    }

    expect(assertPublishAllowed).toHaveBeenCalledWith("Posts", TENANT, expect.anything(), "e1");
    expect(failure).toBeInstanceOf(Error);
    expect(failure?.message).toContain("WORKFLOW_PUBLISH_GATE");
    // All-or-nothing: the batch must not be written partially.
    expect(failure?.message).toContain("nothing was written");
    expect(failure?.code).toBe("FIELD_VALIDATION_ERROR");
    expect(calls.updateMany).not.toHaveBeenCalled();
    expect(calls.bulkUpdate).not.toHaveBeenCalled();
  });

  it("executeBulkUpdate writes when the gate allows the publish", async () => {
    const { ctx: bulkCtx, calls } = makeBulkContext([{ _id: "e1" }], schema);

    const result = await executeBulkUpdate(
      bulkCtx,
      "Posts",
      [{ id: "e1", data: { status: "published" } }],
      {
        user: { _id: "u1", role: "editor", permissions: [] } as never,
        tenantId: TENANT,
      } as never,
    );

    expect(assertPublishAllowed).toHaveBeenCalledWith("Posts", TENANT, expect.anything(), "e1");
    expect(result.success).toBe(true);
    expect(calls.updateMany).toHaveBeenCalledTimes(1);
    expect(calls.bulkUpdate).not.toHaveBeenCalled();
  });
});
