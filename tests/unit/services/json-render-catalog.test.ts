/**
 * @file tests/unit/services/json-render-catalog.test.ts
 * @description Unit tests for the Valibot AI layout spec validation exported by
 * `@src/services/json-render/catalog`.
 *
 * Features:
 * - Accepts a well-formed `{ root, elements }` layout spec
 * - Fails closed (returns null) for malformed or incomplete specs
 */

import { describe, expect, it } from "vitest";
import { validateSpec } from "@src/services/json-render/catalog";

describe("json-render catalog validateSpec (Valibot)", () => {
  it("validates a well-formed AI layout spec", () => {
    const valid = {
      root: "main",
      elements: {
        main: {
          type: "VerticalLayout",
          children: ["heading"],
        },
        heading: {
          type: "Text",
          props: { label: "System Status", content: "Healthy" },
        },
      },
    };
    expect(validateSpec(valid)).toEqual(valid);
  });

  it("returns null for malformed specs", () => {
    expect(validateSpec(null)).toBeNull();
    expect(validateSpec({ root: 123, elements: {} })).toBeNull();
    expect(validateSpec({ root: "main" })).toBeNull();
  });
});
