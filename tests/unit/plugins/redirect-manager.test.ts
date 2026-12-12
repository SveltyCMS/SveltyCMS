/**
 * @file tests/unit/plugins/redirect-manager.test.ts
 * @description Smoke test for the redirect-manager plugin package contract.
 *
 * Features:
 * - Folder/id and strict SemVer metadata
 * - `plugin.json` parity with `metadata`
 * - Declared route capabilities (none today, none may omit the field)
 */

import { describe, it } from "vitest";
import { redirectManagerPlugin } from "@src/plugins/redirect-manager";
import { assertPluginContract } from "./plugin-contract";

describe("redirect-manager plugin", () => {
  it("satisfies the plugin package contract", () => {
    assertPluginContract(redirectManagerPlugin, "redirect-manager");
  });
});
