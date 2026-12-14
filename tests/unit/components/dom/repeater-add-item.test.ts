/**
 * @vitest-environment jsdom
 * @file tests/unit/components/dom/repeater-add-item.test.ts
 * @description ENTRY-08: the Repeater "Add Item" action must render a populated
 * row and propagate edits back to the bound value.
 *
 * ### Features:
 * - JSON-string sub-field definitions (Collection Builder) render inputs instead of an empty row
 * - a typed value reaches the bound array (not just local component state)
 * - a translated sub-field seeds a locale record and shows its default value
 */
import { describe, expect, it, vi } from "vitest";
import RepeaterHarness from "./mocks/repeater-harness.svelte";
import MockWidgetInput from "./mocks/mock-widget-input.svelte";
import InputWidget from "@widgets/core/input/input.svelte";
import { click, renderComponent, settle, typeText } from "./render";

vi.mock("$app/state", () => ({
  page: { data: { user: { _id: "u1", role: "admin" }, tenantId: "t1" } },
}));
vi.mock("$app/env", () => import("./mocks/app-env"));
vi.mock("@widgets/widget-loader-registry", () => ({
  getCachedWidgetInputLoader: (name: string) =>
    name === "Input"
      ? () => Promise.resolve({ default: InputWidget })
      : () => Promise.resolve({ default: MockWidgetInput }),
  prefetchWidgetLoaders: vi.fn(),
  resolveWidgetInputLoader: (name: string) =>
    name === "Input"
      ? () => Promise.resolve({ default: InputWidget })
      : () => Promise.resolve({ default: MockWidgetInput }),
}));
vi.mock("@src/stores/widget-store.svelte", () => ({
  widgets: {
    widgetFunctions: {
      Input: { Name: "Input", Icon: "mdi:form-textbox" },
      MockInput: { Name: "MockInput", Icon: "mdi:form-textbox" },
    },
    loading: false,
    isLoaded: true,
  },
}));

describe("repeater add item (ENTRY-08)", () => {
  it("renders sub-fields defined as a JSON string and propagates typed values", async () => {
    const field = {
      label: "Items",
      db_fieldName: "items",
      translated: false,
      fields: JSON.stringify([
        { label: "Title", db_fieldName: "title", widget: { Name: "MockInput" } },
      ]),
      widget: { Name: "Repeater", key: "Repeater" },
    } as any;

    const { target, cleanup } = renderComponent(RepeaterHarness, { field, initial: [] });
    try {
      await settle();
      const addBtn = target.querySelector("button");
      expect(addBtn).toBeTruthy();
      await click(addBtn!);
      await settle();

      const input = target.querySelector<HTMLInputElement>('[data-testid="input-title"]');
      expect(input).not.toBeNull();
      await typeText(input, "Hello");
      expect(target.querySelector('[data-testid="repeater-value"]')?.textContent).toContain(
        "Hello",
      );
    } finally {
      cleanup();
    }
  });

  it("seeds a translated sub-field as a locale record with its default visible", async () => {
    const field = {
      label: "Items",
      db_fieldName: "items",
      translated: false,
      fields: [
        {
          label: "Title",
          db_fieldName: "title",
          translated: true,
          default: "Hello DE",
          widget: { Name: "Input" },
        },
      ],
      widget: { Name: "Repeater", key: "Repeater" },
    } as any;

    const { target, cleanup } = renderComponent(RepeaterHarness, { field, initial: [] });
    try {
      await settle();
      await click(target.querySelector("button"));
      await settle();

      const input = target.querySelector<HTMLInputElement>('[data-testid="text-input"]');
      expect(input).not.toBeNull();
      expect(input!.value).toBe("Hello DE");
      expect(target.querySelector('[data-testid="repeater-value"]')?.textContent).toContain(
        '"title":{"en":"Hello DE"}',
      );
    } finally {
      cleanup();
    }
  });
});
