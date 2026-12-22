/**
 * @vitest-environment jsdom
 * @file tests/unit/components/dom/rich-text-image-save.test.ts
 * @description Regression for MEDIA-02: `ImageResize.renderHTML()` passed the
 * image attribute map as a child spec, so `editor.getHTML()` threw
 * `Invalid array passed to renderSpec` whenever a document contained an image.
 * The editor update handler then never synced the image or any text typed after
 * it, and the text was lost on save.
 *
 * ### Features:
 * - image insertion serializes to HTML without throwing
 * - text inserted after the image survives in `getHTML()` and a reload round-trip
 * - captioned images (`figure` + `figcaption`) serialize too
 */

import { describe, expect, it } from "vitest";
import { createEditor } from "@widgets/core/rich-text/tiptap";

function mountEditor(content: string) {
  const el = document.createElement("div");
  document.body.appendChild(el);
  const editor = createEditor(el, content, "en");
  return { editor, el };
}

describe("rich-text image serialization (MEDIA-02)", () => {
  it("keeps text typed after an inserted image through getHTML and reload", () => {
    const { editor, el } = mountEditor("<p>Hello</p>");

    editor.commands.focus("end");
    editor.commands.setImage({ src: "/files/a.png", alt: "a" });

    const withImage = editor.getHTML();
    expect(withImage).toContain('src="/files/a.png"');
    expect(withImage).toContain("Hello");

    // A real click after the node view places a text cursor at the end of the
    // document (the insert command itself leaves a node selection on the image).
    editor.commands.focus("end");
    editor.commands.insertContent("after text");
    const withText = editor.getHTML();
    expect(withText).toContain("after text");
    expect(withText).toContain('src="/files/a.png"');

    editor.destroy();
    el.remove();

    // Re-open what was saved (the editor's reload path).
    const reloaded = mountEditor(withText);
    expect(reloaded.editor.getHTML()).toContain("after text");
    expect(reloaded.editor.getHTML()).toContain('src="/files/a.png"');
    reloaded.editor.destroy();
    reloaded.el.remove();
  });

  it("serializes a captioned image (figure + figcaption)", () => {
    const { editor, el } = mountEditor("<p></p>");

    editor.commands.setImage({ src: "/files/b.png", alt: "b", caption: "Caption" });
    const html = editor.getHTML();

    expect(html).toContain("<figure");
    expect(html).toContain("<figcaption");
    expect(html).toContain("Caption");
    expect(html).toContain('src="/files/b.png"');

    editor.destroy();
    el.remove();
  });

  it("serializes a fresh image at natural width instead of a fixed 200px", () => {
    const { editor, el } = mountEditor("<p></p>");

    editor.commands.setImage({ src: "/files/c.png", alt: "c" });
    const html = editor.getHTML();

    expect(html).toContain('src="/files/c.png"');
    // Natural-width images must not carry the old fixed 200px box — they render
    // fluid so the editor matches the public page (issue 2).
    expect(html).not.toContain("width: 200px");
    expect(html).toContain("max-width: 100%");
    expect(html).toContain("height: auto");

    editor.destroy();
    el.remove();
  });

  it("parses imported WordPress image HTML (figure + link + caption) without throwing", () => {
    const { editor, el } = mountEditor(
      '<figure class="wp-block-image"><a href="https://example.com"><img src="/files/a.png" alt="a" class="wp-image-1"/></a><figcaption>Caption</figcaption></figure>',
    );

    const html = editor.getHTML();
    expect(html).toContain('src="/files/a.png"');

    editor.destroy();
    el.remove();
  });
});
