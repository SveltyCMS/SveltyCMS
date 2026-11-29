/**
 * @file src/components/image-editor/widgets/FocalPoint/index.ts
 * @description FocalPoint widget registration
 */

import type { Component } from "svelte";
import { memoizeLazyLoader } from "@utils/lazy-module";
import type { EditorWidget } from "../registry";

export const editorWidget: EditorWidget = {
  key: "focalpoint",
  title: "Focal",
  icon: "mdi:target",
  loadTool: /* @__PURE__ */ memoizeLazyLoader(
    () =>
      import("./tool.svelte") as unknown as Promise<{
        default: Component<Record<string, unknown>>;
      }>,
  ),
  controls: null as unknown as Component<Record<string, unknown>>,
};
