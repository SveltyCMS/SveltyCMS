/**
 * @file tests/unit/plugins/shipping-live.test.ts
 * @description Smoke test for the shipping-live plugin package contract.
 *
 * Features:
 * - Folder/id and strict SemVer metadata
 * - `plugin.json` parity with `metadata`
 * - Every settings-part route keeps an explicit capability declaration
 */

import { describe, it } from "vitest";
import { shippingLivePlugin } from "@src/plugins/shipping-live";
import { assertPluginContract } from "./plugin-contract";

describe("shipping-live plugin", () => {
  it("satisfies the plugin package contract", () => {
    assertPluginContract(shippingLivePlugin, "shipping-live");
  });
});
