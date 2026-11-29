/**
 * @file src/routes/(app)/image-editor/widgets/Annotate/index.ts
 * @description Annotate tool for Konva
 *
 * Features:
 * - Text
 * - Rectangle
 * - Circle
 * - Line
 * - Arrow
 * - Text editing
 * - Namespacing events to avoid conflicts with other tools
 */
import type { Component } from "svelte";
import { memoizeLazyLoader } from "@utils/lazy-module";

export default {
  key: "annotate",
  title: "Annotate",
  icon: "mdi:draw",
  loadTool: /* @__PURE__ */ memoizeLazyLoader(
    () =>
      import("./tool.svelte") as unknown as Promise<{
        default: Component<Record<string, unknown>>;
      }>,
  ),
};
