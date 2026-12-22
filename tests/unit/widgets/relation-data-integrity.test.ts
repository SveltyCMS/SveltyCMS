/**
 * @file tests/unit/widgets/relation-data-integrity.test.ts
 * @description Relation widget: non-array rejection and boundary chaos inputs.
 * Single/multiple/min/max/required validation contracts live in core/relation.test.ts.
 */
import { describe, expect, it, vi } from "vitest";
vi.mock("@src/paraglide/messages", async () => (await import("./test-utils")).WIDGET_MESSAGES);
import { safeParse } from "valibot";
import RelationWidget from "@widgets/core/relation";
import { getSchema, testChaos } from "./test-utils";

describe("Relation Widget — Multiple", () => {
  it("rejects non-array when multiple is true", () => {
    const f = RelationWidget({
      label: "Tags",
      relation: "tags",
      multiple: true,
    });
    const s = getSchema(f);
    expect(safeParse(s, "not-an-array").success).toBe(false);
  });
});

testChaos("Relation — chaos", RelationWidget, { relation: "posts" });
