/**
 * @file tests/unit/plugins/focal-point.test.ts
 * @description Smoke test for the focal-point plugin package contract.
 *
 * Features:
 * - Folder/id and strict SemVer metadata
 * - `plugin.json` parity with `metadata`
 * - Declared route capabilities (none today, none may omit the field)
 */

import { describe, it } from "vitest";
import { focalPointPlugin } from "@src/plugins/focal-point";
import { assertPluginContract } from "./plugin-contract";

describe("focal-point plugin", () => {
  it("satisfies the plugin package contract", () => {
    assertPluginContract(focalPointPlugin, "focal-point");
  });
});
