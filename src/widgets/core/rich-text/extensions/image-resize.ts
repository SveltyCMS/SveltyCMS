/**
@file src/widgets/core/rich-text/extensions/image-resize.ts
@description - RichText TipTap widget image extension

Features:
- Image Resizing
- Image Float
- Image Description
*/
import { Image as ImageExtension } from "@tiptap/extension-image";

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    imageResize: {
      setImageDescription: (description: string) => ReturnType;
      setImageCaption: (caption: string) => ReturnType;
      setImageFloat: (size: "left" | "right" | "unset") => ReturnType;
      setImage: (options: {
        src: string;
        alt?: string;
        title?: string;
        id?: string;
        storage_image?: string;
        caption?: string;
      }) => ReturnType;
    };
  }
}

const DESCRIPTION_STYLE =
  "text-align: center;position: absolute; bottom: 0; left: 0; right: 0; background: rgba(0, 0, 0, .5); color: #fff; padding: 5px; font-size: 16px;";

const ImageResize = ImageExtension.extend({
  addOptions() {
    return {
      inline: false,
      HTMLAttributes: {},
      resize: false,
      ...this.parent?.(),
      id: null,
      media_image: null,
      allowBase64: true,
      sizes: ["25%", "50%", "75%", "100%"],
    };
  },

  addCommands() {
    return {
      ...this.parent?.(),
      setImageFloat:
        (side: "left" | "right" | "unset") =>
        ({ commands }: { commands: any }) =>
          commands.updateAttributes(this.name, { float: side }),
      setImageDescription:
        (description: string) =>
        ({ commands }: { commands: any }) =>
          commands.updateAttributes(this.name, { description, caption: description }),
      setImageCaption:
        (caption: string) =>
        ({ commands }: { commands: any }) =>
          commands.updateAttributes(this.name, { caption, description: caption }),
    };
  },

  addAttributes() {
    return {
      id: {
        default: null,
      },
      storage_image: {
        default: null,
        parseHTML: (element: HTMLElement) =>
          (element.querySelector("img") as HTMLElement)?.getAttribute("storage_image") ||
          element.getAttribute("storage_image"),
      },
      src: {
        default: null,
        parseHTML: (element: HTMLElement) =>
          (element.querySelector("img") as HTMLElement)?.getAttribute("src") ||
          element.getAttribute("src"),
      },
      alt: {
        default: null,
        parseHTML: (element: HTMLElement) =>
          (element.querySelector("img") as HTMLElement)?.getAttribute("alt") ||
          element.getAttribute("alt"),
      },
      float: {
        default: "unset",
        parseHTML: (element: HTMLElement) => (element as HTMLElement).style.float,
      },
      w: {
        // Natural width by default: no fixed 200px. Only an explicit user resize
        // (or a source `style="width: …"`) stores a width, so a freshly inserted
        // image renders at its natural size and stays fluid like the public page.
        default: null,
        parseHTML: (element: HTMLElement) => (element as HTMLElement).style.width || null,
      },
      h: {
        default: null,
        parseHTML: (element: HTMLElement) => (element as HTMLElement).style.height,
      },
      margin: {
        default: "unset",
        parseHTML: (element: HTMLElement) => (element as HTMLElement).style.margin,
      },
      textAlign: {
        default: "unset",
        parseHTML: (element: HTMLElement) => (element as HTMLElement).style.textAlign,
      },
      default: {
        default: false,
      },
      description: {
        default: "",
        parseHTML: (element: HTMLElement) => {
          return (
            (element.querySelector("figcaption") as HTMLElement)?.innerText ||
            (element.querySelector(".description") as HTMLElement)?.innerText ||
            ""
          );
        },
      },
      caption: {
        default: "",
        parseHTML: (element: HTMLElement) => {
          return (
            (element.querySelector("figcaption") as HTMLElement)?.innerText ||
            (element.querySelector(".description") as HTMLElement)?.innerText ||
            ""
          );
        },
      },
      style: {
        default: null,
        parseHTML: (element: HTMLElement) => {
          return element.style.cssText;
        },
      },
    };
  },

  renderHTML({ HTMLAttributes }: { HTMLAttributes: Record<string, any> }) {
    const { float, w, h, margin, textAlign, description, caption, ...rest } = HTMLAttributes;
    // ProseMirror's DOM spec is `[tagName, attrs, ...children]` — the image
    // attributes must be ONE merged map, never a third "child" argument (an
    // attribute object there threw `Invalid array passed to renderSpec`, so
    // `getHTML()` failed whenever a document contained an image and the editor
    // never synced the image or text typed after it).
    const imgSpec = ["img", { ...this.options.HTMLAttributes, ...rest }];
    const captionText = caption || description || "";
    // Responsive sizing: a natural-width image must not serialize a fixed 200px.
    // Only an explicit resize emits `width` (and `height` when set); otherwise the
    // image stays fluid (`max-width: 100%; height: auto`) so it renders at its
    // natural size — matching the public page.
    const dimensions = w
      ? `width: ${w};${h ? ` height: ${h};` : ""}`
      : "max-width: 100%; height: auto;";
    if (captionText) {
      return [
        "figure",
        {
          class: "image-figure",
          style: `text-align: ${textAlign || "center"}; float: ${float}; ${dimensions} margin: ${margin || "1em auto"}; position: relative; display: inline-block;`,
        },
        imgSpec,
        [
          "figcaption",
          {
            class: "image-caption description text-xs text-surface-500 mt-1 italic text-center",
            style: "text-align: center; margin-top: 4px; font-size: 0.875rem; color: #6b7280;",
          },
          captionText,
        ],
      ];
    }
    return [
      "div",
      {
        style: `text-align: ${textAlign};float: ${float};${dimensions} margin: ${margin}; position: relative; display: inline-block;`,
      },
      imgSpec,
    ];
  },

  parseHTML() {
    return [
      {
        tag: "figure",
        getAttrs: (node: string | Node) => {
          const el = node as HTMLElement;
          const img = el.querySelector("img");
          if (!img) return false;
          const figcaption = el.querySelector("figcaption");
          return {
            src: img.getAttribute("src"),
            alt: img.getAttribute("alt"),
            caption: figcaption ? figcaption.innerText : "",
            description: figcaption ? figcaption.innerText : "",
            float: el.style.float || "unset",
            w: el.style.width || img.style.width || null,
            h: el.style.height || img.style.height || null,
          };
        },
      },
      {
        tag: 'div[style*="float"]',
        getAttrs: (node: string | Node) => {
          if ((node as HTMLElement).querySelector("img")) {
            return {};
          }
          return false;
        },
      },
      {
        tag: "img[src]",
        getAttrs: (node: string | Node) => {
          if (
            (node as HTMLElement).closest('div[style*="float"]') ||
            (node as HTMLElement).closest("figure")
          ) {
            return false;
          }
          return {};
        },
      },
    ];
  },

  addNodeView() {
    return ({ editor, node, getPos }: { editor: any; node: any; getPos: any }) => {
      const nodeAttrs = (node as any).attrs as Record<string, unknown>;
      nodeAttrs._ = null;

      const container = document.createElement("div");
      container.style.position = "relative";
      container.style.display = "inline-block";
      // SECURITY: Whitelist allowed float values to prevent CSS injection
      const safeFloat = ["left", "right", "unset", "none"].includes(nodeAttrs.float as string)
        ? (nodeAttrs.float as string)
        : "unset";
      container.style.float = safeFloat;
      container.style.lineHeight = "0";

      const resizer = document.createElement("div");
      resizer.style.position = "relative";
      // SECURITY: Validate dimensions to prevent CSS injection
      // Only allow numeric values with px/% units. A missing width means the
      // image keeps its natural size (fluid: max-width 100%, height auto) — the
      // same behaviour as the public rendering, not a fixed 200px box.
      const hasExplicitWidth = Boolean(nodeAttrs.w && String(nodeAttrs.w).match(/^\d+(%|px)$/));
      const safeWidth = hasExplicitWidth ? String(nodeAttrs.w) : "auto";
      const safeHeight =
        nodeAttrs.h && String(nodeAttrs.h).match(/^\d+(%|px)$/) ? String(nodeAttrs.h) : "auto";
      resizer.style.width = safeWidth;
      resizer.style.maxWidth = "100%";
      resizer.style.height = safeHeight;
      resizer.style.display = "inline-block";
      resizer.style.touchAction = "none";

      const img = document.createElement("img");
      img.setAttribute("src", nodeAttrs.src as string);
      img.setAttribute("alt", nodeAttrs.alt as string);
      // Natural size when not explicitly resized; an explicit width fills the
      // resizer and the image stays capped to its container either way.
      img.style.width = hasExplicitWidth ? "100%" : "auto";
      img.style.maxWidth = "100%";
      img.style.height = hasExplicitWidth ? "100%" : "auto";
      img.style.cursor = "pointer";
      img.style.touchAction = "none";

      resizer.appendChild(img);
      container.appendChild(resizer);

      const captionVal = nodeAttrs.caption || nodeAttrs.description;
      if (captionVal) {
        const desc = document.createElement("div");
        // SECURITY: textContent auto-escapes HTML (safe)
        // Never use innerHTML here - would allow XSS via image description
        desc.textContent = captionVal as string;
        desc.style.cssText = DESCRIPTION_STYLE;
        container.appendChild(desc);
      }

      const knob1 = document.createElement("div");
      const knob2 = document.createElement("div");
      knob1.style.cssText =
        "cursor: ew-resize;width: 24px; min-height: 24px; height: 100%; touch-action: none; position: absolute; top:0;left:0;transform:translateX(-50%)";
      knob2.style.cssText =
        "cursor: ew-resize;width: 24px; min-height: 24px; height: 100%; touch-action: none; position: absolute; top:0;right:0;transform:translateX(50%)";

      resizer.appendChild(knob1);
      resizer.appendChild(knob2);

      const persistDimensions = () => {
        if (typeof getPos === "function") {
          const pos = getPos();
          if (pos !== undefined) {
            editor.view.dispatch(
              editor.view.state.tr.setNodeMarkup(pos, undefined, {
                ...nodeAttrs,
                w: resizer.style.width,
                h: resizer.style.height,
              }),
            );
          }
        }
      };

      knob1.onpointerdown = (e) =>
        knobDrag(e, knob1, "left", resizer, nodeAttrs, persistDimensions);
      knob2.onpointerdown = (e) =>
        knobDrag(e, knob2, "right", resizer, nodeAttrs, persistDimensions);

      let isDragging = false;

      const onDrag = (e: PointerEvent) => {
        if (!isDragging) {
          return;
        }
        const newWidth = Math.max(24, e.clientX - resizer.getBoundingClientRect().left);
        resizer.style.width = `${newWidth}px`;
        preserveAspectRatio(resizer, nodeAttrs, `${newWidth}px`, e.shiftKey);
      };

      const onStopDrag = () => {
        isDragging = false;
        document.removeEventListener("pointermove", onDrag);
        document.removeEventListener("pointerup", onStopDrag);
        document.removeEventListener("pointercancel", onStopDrag);
        persistDimensions();
      };

      img.onpointerdown = (e) => {
        e.preventDefault();
        isDragging = true;
        document.addEventListener("pointermove", onDrag);
        document.addEventListener("pointerup", onStopDrag);
        document.addEventListener("pointercancel", onStopDrag);
      };

      return {
        dom: container,
      };
    };
  },
});

function preserveAspectRatio(
  resizer: HTMLDivElement,
  nodeAttrs: Record<string, unknown>,
  width: string,
  preserveRatio = true,
) {
  if (!preserveRatio) {
    return;
  }

  const img = resizer.querySelector("img");
  if (!img) {
    return;
  }

  const naturalWidth = img.naturalWidth;
  const naturalHeight = img.naturalHeight;

  if (naturalWidth && naturalHeight) {
    const ratio = naturalHeight / naturalWidth;
    const numWidth = Number.parseInt(width, 10);
    const newHeight = Math.round(numWidth * ratio);

    nodeAttrs.h = resizer.style.height = `${newHeight}px`;
  }
}

function knobDrag(
  e: PointerEvent,
  knob: HTMLDivElement,
  side: "left" | "right" | "top" | "bottom",
  resizer: HTMLDivElement,
  nodeAttrs: Record<string, unknown>,
  onCommit?: () => void,
) {
  e.preventDefault();
  e.stopPropagation();

  // Check if shift key is pressed to preserve aspect ratio
  const shouldPreserveAspectRatio = e.shiftKey;
  const startX = e.clientX;
  const startY = e.clientY;
  const startRect = resizer.getBoundingClientRect();
  const startWidth = Number.parseInt(resizer.style.width, 10) || startRect.width;
  const startHeight = Number.parseInt(resizer.style.height, 10) || startRect.height;

  knob.setPointerCapture(e.pointerId);
  knob.onpointermove = (moveEvent) => {
    if (side === "left" || side === "right") {
      const deltaX = moveEvent.clientX - startX;
      const dx = side === "left" ? -deltaX : deltaX;
      const newWidth = Math.max(24, Math.round(startWidth + dx));
      resizer.style.width = `${newWidth}px`;
      nodeAttrs.w = `${newWidth}px`;
      preserveAspectRatio(resizer, nodeAttrs, `${newWidth}px`, shouldPreserveAspectRatio);
    } else {
      const deltaY = moveEvent.clientY - startY;
      const dy = side === "top" ? -deltaY : deltaY;
      const newHeight = Math.max(24, Math.round(startHeight + dy));
      resizer.style.height = `${newHeight}px`;
      nodeAttrs.h = `${newHeight}px`;
    }
  };

  const finishKnobDrag = () => {
    knob.onpointermove = null;
    knob.onpointerup = null;
    knob.onpointercancel = null;
    onCommit?.();
  };

  knob.onpointerup = finishKnobDrag;
  knob.onpointercancel = finishKnobDrag;
}

export default ImageResize;
