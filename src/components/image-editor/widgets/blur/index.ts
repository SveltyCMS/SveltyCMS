/**
 * @file src/components/image-editor/widgets/Blur/index.ts
 * @description Blur/Pixelate tool for selective image redaction
 */
import type { Component } from "svelte";
import { memoizeLazyLoader } from "@utils/lazy-module";

export default {
  key: "blur",
  title: "Blur",
  icon: "mdi:blur",
  description: "Blur or pixelate regions of the image",
  category: "privacy",
  order: 30,
  loadTool: /* @__PURE__ */ memoizeLazyLoader(
    () =>
      import("./tool.svelte") as unknown as Promise<{
        default: Component<Record<string, unknown>>;
      }>,
  ),
};
