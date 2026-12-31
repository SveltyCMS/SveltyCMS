/**
 * @file tests/unit/databases/widget-schema-statics.test.ts
 * @description Contract tests for the Widget model statics (schema extracted out of
 * system-entities so adapter-core can import it statically without a cycle).
 *
 * ### Features:
 * - every static returns a DatabaseResult envelope (success + failure branches)
 * - widget activation/deactivation is idempotent and reports missing widgets
 * - instance updates use atomic dot-notation writes
 */

import { describe, expect, it } from "vitest";
import { widgetSchema } from "@src/databases/mongodb/widget-schema";

type FakeQuery = { lean: () => FakeQuery; exec: () => Promise<unknown> };
type StaticFn = (this: Record<string, unknown>, ...args: unknown[]) => Promise<unknown>;

const statics = widgetSchema.statics as unknown as Record<string, StaticFn>;

function query(value: unknown): FakeQuery {
  const q: FakeQuery = {
    lean: () => q,
    exec: async () => value,
  };
  return q;
}

function modelStub(overrides: Record<string, unknown>) {
  return {
    find: () => query([]),
    findOne: () => query(null),
    updateOne: () => query({ matchedCount: 0, modifiedCount: 0 }),
    ...overrides,
  };
}

function result(value: unknown) {
  return value as {
    success: boolean;
    data?: unknown;
    message?: string;
    error?: { code?: string; message?: string };
  };
}

describe("widgetSchema statics", () => {
  it("exposes the system_widgets collection and indexes", () => {
    expect(widgetSchema.get("collection")).toBe("system_widgets");
    const indexes = widgetSchema.indexes();
    expect(indexes.some(([fields]) => fields?.isActive === 1 && fields?.name === 1)).toBe(true);
    expect(indexes.some(([fields]) => fields?.isActive === 1 && fields?.updatedAt === -1)).toBe(
      true,
    );
  });

  it("getAllWidgets returns the widgets and maps failures", async () => {
    const ok = result(
      await statics.getAllWidgets.call(
        modelStub({ find: () => query([{ name: "a" }, { name: "b" }]) }),
      ),
    );
    expect(ok.success).toBe(true);
    expect(ok.data).toHaveLength(2);

    const failed = result(
      await statics.getAllWidgets.call(
        modelStub({
          find: () => {
            throw new Error("boom");
          },
        }),
      ),
    );
    expect(failed.success).toBe(false);
    expect(failed.error?.code).toBe("WIDGET_FETCH_ERROR");
  });

  it("getActiveWidgets returns only the widget names", async () => {
    const ok = result(
      await statics.getActiveWidgets.call(
        modelStub({ find: () => query([{ name: "header" }, { name: "footer" }]) }),
      ),
    );
    expect(ok.success).toBe(true);
    expect(ok.data).toEqual(["header", "footer"]);

    const failed = result(
      await statics.getActiveWidgets.call(
        modelStub({
          find: () => {
            throw new Error("boom");
          },
        }),
      ),
    );
    expect(failed.success).toBe(false);
    expect(failed.error?.code).toBe("ACTIVE_WIDGETS_FETCH_ERROR");
  });

  it("activateWidget reports missing widgets, is idempotent and updates inactive ones", async () => {
    const missing = result(await statics.activateWidget.call(modelStub({}), "ghost"));
    expect(missing.success).toBe(false);
    expect(missing.error?.code).toBe("WIDGET_NOT_FOUND");

    const already = result(
      await statics.activateWidget.call(
        modelStub({ findOne: () => query({ isActive: true }) }),
        "header",
      ),
    );
    expect(already.success).toBe(true);

    const calls: unknown[] = [];
    const updated = result(
      await statics.activateWidget.call(
        modelStub({
          findOne: () => query({ isActive: false }),
          updateOne: (...args: unknown[]) => {
            calls.push(args);
            return query({ modifiedCount: 1 });
          },
        }),
        "header",
      ),
    );
    expect(updated.success).toBe(true);
    expect(calls).toHaveLength(1);
    expect(JSON.stringify(calls[0])).toContain('"isActive":true');

    const failed = result(
      await statics.activateWidget.call(
        modelStub({
          findOne: () => {
            throw new Error("boom");
          },
        }),
        "header",
      ),
    );
    expect(failed.success).toBe(false);
    expect(failed.error?.code).toBe("WIDGET_ACTIVATION_ERROR");
  });

  it("deactivateWidget mirrors the activation contract", async () => {
    const missing = result(await statics.deactivateWidget.call(modelStub({}), "ghost"));
    expect(missing.success).toBe(false);
    expect(missing.error?.code).toBe("WIDGET_NOT_FOUND");

    const already = result(
      await statics.deactivateWidget.call(
        modelStub({ findOne: () => query({ isActive: false }) }),
        "header",
      ),
    );
    expect(already.success).toBe(true);

    const updated = result(
      await statics.deactivateWidget.call(
        modelStub({
          findOne: () => query({ isActive: true }),
          updateOne: () => query({ modifiedCount: 1 }),
        }),
        "header",
      ),
    );
    expect(updated.success).toBe(true);

    const failed = result(
      await statics.deactivateWidget.call(
        modelStub({
          findOne: () => {
            throw new Error("boom");
          },
        }),
        "header",
      ),
    );
    expect(failed.success).toBe(false);
    expect(failed.error?.code).toBe("WIDGET_DEACTIVATION_ERROR");
  });

  it("updateWidget requires a modified document", async () => {
    const noop = result(
      await statics.updateWidget.call(
        modelStub({ updateOne: () => query({ modifiedCount: 0 }) }),
        "header",
        { isActive: true },
      ),
    );
    expect(noop.success).toBe(false);
    expect(noop.error?.code).toBe("WIDGET_NOT_FOUND");

    const ok = result(
      await statics.updateWidget.call(
        modelStub({ updateOne: () => query({ modifiedCount: 1 }) }),
        "header",
        { isActive: true },
      ),
    );
    expect(ok.success).toBe(true);

    const failed = result(
      await statics.updateWidget.call(
        modelStub({
          updateOne: () => {
            throw new Error("boom");
          },
        }),
        "header",
        {},
      ),
    );
    expect(failed.success).toBe(false);
    expect(failed.error?.code).toBe("WIDGET_UPDATE_ERROR");
  });

  it("updateWidgetInstance writes dot-notation and detects missing widgets", async () => {
    const calls: unknown[] = [];
    const ok = result(
      await statics.updateWidgetInstance.call(
        modelStub({
          updateOne: (...args: unknown[]) => {
            calls.push(args);
            return query({ matchedCount: 1 });
          },
        }),
        "dashboard",
        "header",
        { color: "blue" },
      ),
    );
    expect(ok.success).toBe(true);
    expect(JSON.stringify(calls[0])).toContain("instances.header");

    const missing = result(
      await statics.updateWidgetInstance.call(
        modelStub({ updateOne: () => query({ matchedCount: 0 }) }),
        "dashboard",
        "header",
        {},
      ),
    );
    expect(missing.success).toBe(false);
    expect(missing.error?.code).toBe("WIDGET_NOT_FOUND");

    const failed = result(
      await statics.updateWidgetInstance.call(
        modelStub({
          updateOne: () => {
            throw new Error("boom");
          },
        }),
        "dashboard",
        "header",
        {},
      ),
    );
    expect(failed.success).toBe(false);
    expect(failed.error?.code).toBe("WIDGET_INSTANCE_UPDATE_ERROR");
  });
});
