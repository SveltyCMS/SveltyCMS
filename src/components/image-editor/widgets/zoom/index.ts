/**
 * @file src/components/image-editor/widgets/Zoom/index.ts
 * @description Zoom widget registration for the Image Editor
 *
 * Features:
 * - Zoom in/out functionality
 * - Zoom slider control
 * - Fit to screen options
 * - Reset zoom
 */
import type { Component } from "svelte";
import { memoizeLazyLoader } from "@utils/lazy-module";
import type { EditorWidget } from "../registry";

const widget: EditorWidget = {
  key: "zoom",
  title: "Zoom",
  icon: "mdi:magnify-plus-outline",
  loadTool: /* @__PURE__ */ memoizeLazyLoader(
    () =>
      import("./tool.svelte") as unknown as Promise<{
        default: Component<Record<string, unknown>>;
      }>,
  ),
};

export const editorWidget = widget;
export default editorWidget;
