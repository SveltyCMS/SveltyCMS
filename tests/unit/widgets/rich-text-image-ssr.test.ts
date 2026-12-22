/**
 * @file tests/unit/widgets/rich-text-image-ssr.test.ts
 * @description Server-render (SSR) regression for the RichText widget with `<img>`
 * content. Guards the admin entry editor against a server-side 500: both the
 * display and input pillars must render on the server without throwing when the
 * stored rich-text value contains an image (a freshly inserted `<img>` or imported
 * WordPress `<figure>`/`<figcaption>`/link HTML).
 *
 * ### Features:
 * - display pillar SSR-renders an `<img>` value without throwing
 * - input pillar SSR-renders an `<img>` value without throwing
 * - imported WordPress figure/link/caption HTML SSR-renders without throwing
 */

import { describe, expect, it } from "vitest";
import { render } from "svelte/server";
import RichTextInput from "@widgets/core/rich-text/input.svelte";
import RichTextDisplay from "@widgets/core/rich-text/display.svelte";

const imageHtml = '<p>Hello</p><img src="/files/a.png" alt="a" />';

const wordpressHtml =
  '<figure class="wp-block-image"><a href="https://example.com"><img src="/files/a.png" alt="a" class="wp-image-1"/></a><figcaption>Caption</figcaption></figure>';

const field = {
  label: "Content",
  db_fieldName: "content",
  translated: false,
  required: false,
  aiEnabled: false,
  widget: { Name: "RichText" },
  collection: "posts",
} as any;

describe("RichText widget (SSR) with image HTML", () => {
  it("renders the display pillar for an inserted <img> without throwing", () => {
    expect(() =>
      render(RichTextDisplay, { props: { value: { title: "", content: imageHtml } } }),
    ).not.toThrow();
  });

  it("renders the display pillar for imported WordPress figure/link HTML without throwing", () => {
    expect(() =>
      render(RichTextDisplay, { props: { value: { title: "", content: wordpressHtml } } }),
    ).not.toThrow();
  });

  it("renders the input pillar for an inserted <img> without throwing", () => {
    expect(() =>
      render(RichTextInput, {
        props: { field, value: { title: "", content: imageHtml } },
      }),
    ).not.toThrow();
  });

  it("renders the input pillar for imported WordPress figure/link HTML without throwing", () => {
    expect(() =>
      render(RichTextInput, {
        props: { field, value: { title: "", content: wordpressHtml } },
      }),
    ).not.toThrow();
  });
});
