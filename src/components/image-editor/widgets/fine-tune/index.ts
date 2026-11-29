/**
 * @file src/routes/(app)/image-editor/widgets/FineTune/index.ts
 * @description Registers the FineTune tool and its controls.
 *
 * @file src/components/image-editor/widgets/FineTune/index.ts
 * @description Professional-grade color and tone adjustments
 */
import type { Component } from "svelte";
import { memoizeLazyLoader } from "@utils/lazy-module";

export default {
  key: "finetune",
  title: "Fine-Tune",
  icon: "mdi:tune",
  description: "Adjust brightness, contrast, color, and tone",
  category: "adjust",
  order: 20,
  requiresImage: true,
  loadTool: /* @__PURE__ */ memoizeLazyLoader(
    () =>
      import("./tool.svelte") as unknown as Promise<{
        default: Component<Record<string, unknown>>;
      }>,
  ),
};
