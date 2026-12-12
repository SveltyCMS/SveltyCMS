/**
 * @file src/widgets/custom/block-builder/tests/block-builder.test.ts
 * @description Contract test for the Block Builder widget package.
 *
 * Features:
 * - Factory `Name` maps back to the `block-builder` folder
 * - `version` and `author` metadata are declared
 * - Input and display pillar component paths resolve to real files
 */

import { describe, expect, it, vi } from "vitest";
import BlockBuilderWidget from "@widgets/custom/block-builder";
import { widgetNameToFolder } from "@src/widgets/widget-naming";

vi.mock(
  "@src/paraglide/messages",
  async () => (await import("@tests/unit/widgets/test-utils")).WIDGET_MESSAGES,
);

/**
 * `node:*` is imported dynamically: this file sits under `src/`, so the
 * client-import-boundary gate treats it as client-reachable and forbids a
 * static Node built-in import even in a test.
 */
async function resolveComponentPath(path: string | undefined): Promise<string> {
  const { join } = await import("node:path");
  return join(process.cwd(), (path ?? "").replace(/^\/+/, ""));
}

describe("BlockBuilder widget", () => {
  it("uses a factory name that maps to the folder", () => {
    expect(BlockBuilderWidget.Name).toBe("BlockBuilder");
    expect(widgetNameToFolder(BlockBuilderWidget.Name)).toBe("block-builder");
  });

  it("declares version and author metadata", () => {
    expect(BlockBuilderWidget.version).toBe("1.0.0");
    expect(BlockBuilderWidget.author).toBe("SveltyCMS");
  });

  it("exports the input and display pillars", async () => {
    const { existsSync } = await import("node:fs");
    expect(BlockBuilderWidget.__inputComponentPath).toBe(
      "/src/widgets/custom/block-builder/input.svelte",
    );
    expect(BlockBuilderWidget.__displayComponentPath).toBe(
      "/src/widgets/custom/block-builder/display.svelte",
    );
    expect(existsSync(await resolveComponentPath(BlockBuilderWidget.__inputComponentPath))).toBe(
      true,
    );
    expect(existsSync(await resolveComponentPath(BlockBuilderWidget.__displayComponentPath))).toBe(
      true,
    );
  });
});
