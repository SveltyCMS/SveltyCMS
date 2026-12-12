/**
 * @file tests/unit/plugins/taxjar.test.ts
 * @description Smoke test for the taxjar plugin package contract.
 *
 * Features:
 * - Folder/id and strict SemVer metadata
 * - `plugin.json` parity with `metadata`
 * - Every settings-part route keeps an explicit capability declaration
 */

import { describe, it } from "vitest";
import { taxjarPlugin } from "@src/plugins/taxjar";
import { assertPluginContract } from "./plugin-contract";

describe("taxjar plugin", () => {
  it("satisfies the plugin package contract", () => {
    assertPluginContract(taxjarPlugin, "taxjar");
  });
});
