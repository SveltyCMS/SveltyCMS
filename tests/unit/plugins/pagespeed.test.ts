/**
 * @file tests/unit/plugins/pagespeed.test.ts
 * @description Smoke test for the pagespeed plugin package contract.
 *
 * Features:
 * - Folder/id and strict SemVer metadata
 * - `plugin.json` parity with `metadata`
 * - Declared route capabilities (none today, none may omit the field)
 */

import { describe, it } from "vitest";
import { pageSpeedPlugin } from "@src/plugins/pagespeed";
import { assertPluginContract } from "./plugin-contract";

describe("pagespeed plugin", () => {
  it("satisfies the plugin package contract", () => {
    assertPluginContract(pageSpeedPlugin, "pagespeed");
  });
});
