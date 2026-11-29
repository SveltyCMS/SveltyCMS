/**
 * @file src/routes/(app)/image-editor/widgets/Crop/index.ts
 * @description Crop tool for Konva
 *
 * Features:
 * - Crop
 * - Namespacing events to avoid conflicts with other tools
 */
import type { Component } from "svelte";
import { memoizeLazyLoader } from "@utils/lazy-module";

export default {
  key: "crop",
  title: "Crop",
  icon: "mdi:crop",
  loadTool: /* @__PURE__ */ memoizeLazyLoader(
    () =>
      import("./tool.svelte") as unknown as Promise<{
        default: Component<Record<string, unknown>>;
      }>,
  ),
};
