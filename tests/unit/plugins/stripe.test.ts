/**
 * @file tests/unit/plugins/stripe.test.ts
 * @description Smoke test for the stripe plugin package contract.
 *
 * Features:
 * - Folder/id and strict SemVer metadata
 * - `plugin.json` parity with `metadata`
 * - Declared route capabilities (none today, none may omit the field)
 */

import { describe, it } from "vitest";
import { stripePlugin } from "@src/plugins/stripe";
import { assertPluginContract } from "./plugin-contract";

describe("stripe plugin", () => {
  it("satisfies the plugin package contract", () => {
    assertPluginContract(stripePlugin, "stripe");
  });
});
