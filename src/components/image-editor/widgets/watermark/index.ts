/**
 * @file src/components/image-editor/widgets/Watermark/index.ts
 * @description Professional watermark tool with text and image support
 */
import type { Component } from "svelte";
import { memoizeLazyLoader } from "@utils/lazy-module";

export default {
  key: "watermark",
  title: "Watermark",
  icon: "mdi:watermark",
  description: "Add text or image watermarks to protect your content",
  category: "annotate",
  order: 50,
  requiresImage: true,
  loadTool: /* @__PURE__ */ memoizeLazyLoader(
    () =>
      import("./tool.svelte") as unknown as Promise<{
        default: Component<Record<string, unknown>>;
      }>,
  ),
};
