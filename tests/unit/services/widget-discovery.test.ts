/**
 * @file tests/unit/services/widget-discovery.test.ts
 * @description Pure discovered-vs-registered diff for the widget discovery banner.
 *
 * The registry probe itself needs the scanner and a database; the rule that
 * decides which discovered widgets need registering is pure and is what this
 * suite pins.
 */

import { describe, expect, it } from "vitest";
import { diffWidgetNames } from "@src/services/core/widget-discovery.server";

describe("diffWidgetNames", () => {
  it("returns discovered widgets missing from the registry", () => {
    expect(diffWidgetNames(["price", "checkbox", "repeater"], ["price"])).toEqual([
      "checkbox",
      "repeater",
    ]);
  });

  it("preserves discovery order", () => {
    expect(diffWidgetNames(["b", "a", "c"], [])).toEqual(["b", "a", "c"]);
  });

  it("returns nothing when the registry already covers the scanner", () => {
    expect(diffWidgetNames(["a", "b"], ["b", "a", "legacy"])).toEqual([]);
  });

  it("returns nothing for an empty scanner set", () => {
    expect(diffWidgetNames([], ["a"])).toEqual([]);
  });

  it("ignores duplicate registered names", () => {
    expect(diffWidgetNames(["a", "b"], ["a", "a"])).toEqual(["b"]);
  });
});
