/**
 * @file src/components/image-editor/widgets/Rotate/index.ts
 * @description Rotate and straighten tool with visual guides
 */
import type { Component } from "svelte";
import { memoizeLazyLoader } from "@utils/lazy-module";

export default {
  key: "rotate",
  title: "Rotate",
  icon: "mdi:rotate-right",
  description: "Rotate, flip, and straighten your image",
  category: "transform",
  order: 15,
  requiresImage: true,
  loadTool: /* @__PURE__ */ memoizeLazyLoader(
    () =>
      import("./tool.svelte") as unknown as Promise<{
        default: Component<Record<string, unknown>>;
      }>,
  ),
};
