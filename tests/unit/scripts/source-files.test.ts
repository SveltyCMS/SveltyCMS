/**
 * @file tests/unit/scripts/source-files.test.ts
 * @description Unit tests for the shared Svelte script-block extractor
 * (`scripts/lint/lib/source-files.ts`): block boundaries, HTML-conforming
 * closing tags, multiple blocks, and line-offset remapping for AST lints.
 *
 * Features:
 * - Verifies `.ts` files are returned whole with a zero line offset
 * - Verifies multiple `<script>` blocks and `</script …>` end tags with whitespace
 * - Verifies per-block line offsets across multi-line opening tags
 */

import { describe, expect, it } from "vitest";
import { scriptBlocks, type SourceFile } from "../../../scripts/lint/lib/source-files";

const file = (path: string, source: string): SourceFile => ({ path, source });

describe("scriptBlocks", () => {
  it("returns the whole source for non-Svelte files", () => {
    const source = "export const value = 1;\n";

    expect(scriptBlocks(file("src/utils/value.ts", source))).toEqual([
      { text: source, lineOffset: 0 },
    ]);
  });

  it("returns no blocks for Svelte files without a script element", () => {
    expect(scriptBlocks(file("src/components/static.svelte", "<p>hello</p>"))).toEqual([]);
  });

  it("extracts multiple script blocks and accepts whitespace in closing tags", () => {
    const source = [
      '<script lang="ts" module>',
      "  export const ANSWER = 42;",
      "</script >",
      '<script lang="ts">',
      "  const doubled = ANSWER * 2;",
      "</script\t\n>",
    ].join("\n");

    const blocks = scriptBlocks(file("src/components/multi.svelte", source));

    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toEqual({ text: "\n  export const ANSWER = 42;\n", lineOffset: 0 });
    expect(blocks[1]).toEqual({
      text: "\n  const doubled = ANSWER * 2;\n",
      lineOffset: 3,
    });
  });

  it("remaps lines across a multi-line opening tag", () => {
    const source = [
      "<p>markup</p>",
      "<script",
      '  lang="ts"',
      ">",
      "  const answer = 42;",
      "</script>",
    ].join("\n");

    const [block] = scriptBlocks(file("src/components/multiline.svelte", source));

    expect(block).toEqual({ text: "\n  const answer = 42;\n", lineOffset: 3 });
  });
});
