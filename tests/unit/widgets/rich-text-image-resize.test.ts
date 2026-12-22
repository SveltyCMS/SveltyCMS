/**
 * @vitest-environment jsdom
 * @file tests/unit/widgets/rich-text-image-resize.test.ts
 * @description Coverage + regression for the `ImageResize` extension's
 * attribute parsing (`w` width) and node-view DOM construction.
 *
 * ### Features:
 * - `w` attribute `parseHTML` reads `style.width` and falls back to `null`
 * - `renderHTML` emits explicit `width`/`height` only for an explicit resize and
 *   a fluid `max-width: 100%; height: auto` otherwise
 * - the node view validates dimensions (rejects CSS-injection like
 *   `expression(...)`) and fills/auto-sizes the image
 */

import { describe, expect, it } from "vitest";
import { createEditor } from "@widgets/core/rich-text/tiptap";

function mountEditor(content: string) {
  const el = document.createElement("div");
  document.body.appendChild(el);
  const editor = createEditor(el, content, "en");
  return { editor, el };
}

/** Walk the Tiptap JSON doc and return the first `image` node's attributes. */
function findImageAttrs(json: Record<string, any> | null | undefined): Record<string, any> | null {
  if (!json || typeof json !== "object") return null;
  if (json.type === "image") return (json.attrs as Record<string, any>) ?? {};
  const content = json.content;
  if (Array.isArray(content)) {
    for (const child of content) {
      const found = findImageAttrs(child as Record<string, any>);
      if (found) return found;
    }
  }
  return null;
}

/** Locate the node-view `<img>` rendered inside the editor DOM. */
function nodeViewImg(editor: { view: { dom: HTMLElement } }): HTMLImageElement {
  const img = editor.view.dom.querySelector("img");
  if (!img) throw new Error("expected the image node view to render an <img>");
  return img as HTMLImageElement;
}

describe("rich-text image resize (attribute parsing + node view)", () => {
  it("parses an explicit style width into the w attribute", () => {
    const { editor, el } = mountEditor('<img src="/files/w.png" style="width: 300px">');

    expect(findImageAttrs(editor.getJSON())?.w).toBe("300px");

    editor.destroy();
    el.remove();
  });

  it("parses a missing style width into a null w attribute", () => {
    const { editor, el } = mountEditor('<img src="/files/n.png">');

    expect(findImageAttrs(editor.getJSON())?.w).toBeNull();

    editor.destroy();
    el.remove();
  });

  it("serializes an explicit width and height (renderHTML dimensions)", () => {
    const { editor, el } = mountEditor("<p></p>");

    editor.commands.setImage({ src: "/files/r.png", alt: "r" });
    editor.commands.updateAttributes("image", { w: "300px", h: "200px" });
    const html = editor.getHTML();

    expect(html).toContain("width: 300px");
    expect(html).toContain("height: 200px");

    editor.destroy();
    el.remove();
  });

  it("serializes an explicit width without a height", () => {
    const { editor, el } = mountEditor("<p></p>");

    editor.commands.setImage({ src: "/files/r2.png", alt: "r2" });
    editor.commands.updateAttributes("image", { w: "300px" });
    const html = editor.getHTML();

    expect(html).toContain("width: 300px");
    expect(html).not.toContain("height:");

    editor.destroy();
    el.remove();
  });

  it("renders a natural-width node view fluid (auto + max-width 100%)", () => {
    const { editor, el } = mountEditor('<img src="/files/n.png" alt="natural">');

    const img = nodeViewImg(editor);
    const resizer = img.parentElement as HTMLElement;

    // Natural size: no fixed box — the image stays fluid like the public page.
    expect(resizer.style.width).toBe("auto");
    expect(resizer.style.maxWidth).toBe("100%");
    expect(resizer.style.height).toBe("auto");
    expect(img.style.width).toBe("auto");
    expect(img.style.maxWidth).toBe("100%");
    expect(img.style.height).toBe("auto");

    editor.destroy();
    el.remove();
  });

  it("renders an explicit width node view (fills resizer + image)", () => {
    const { editor, el } = mountEditor(
      '<img src="/files/w.png" alt="wide" style="width: 300px; height: 200px">',
    );

    const img = nodeViewImg(editor);
    const resizer = img.parentElement as HTMLElement;

    expect(resizer.style.width).toBe("300px");
    expect(resizer.style.height).toBe("200px");
    expect(img.style.width).toBe("100%");
    expect(img.style.height).toBe("100%");

    editor.destroy();
    el.remove();
  });

  it("rejects a non-numeric/unsafe width in the node view (falls back to auto)", () => {
    const { editor, el } = mountEditor(
      '<img src="/files/x.png" alt="x" style="width: expression(alert(1))">',
    );

    const img = nodeViewImg(editor);
    const resizer = img.parentElement as HTMLElement;

    // `expression(alert(1))` fails the `^\d+(%|px)$` whitelist → `auto`.
    expect(resizer.style.width).toBe("auto");
    expect(img.style.width).toBe("auto");

    editor.destroy();
    el.remove();
  });
});
