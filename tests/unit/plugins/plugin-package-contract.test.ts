/**
 * @file tests/unit/plugins/plugin-package-contract.test.ts
 * @description Parameterized smoke tests for first-party plugin package contracts.
 *
 * Features:
 * - Folder/id and strict SemVer metadata
 * - `plugin.json` parity with `metadata`
 * - Declared route capabilities (none today, none may omit the field)
 */

import { describe, it } from "vitest";
import type { Plugin } from "@plugins/types";
import { focalPointPlugin } from "@src/plugins/focal-point";
import { pageSpeedPlugin } from "@src/plugins/pagespeed";
import { redirectManagerPlugin } from "@src/plugins/redirect-manager";
import { shippingLivePlugin } from "@src/plugins/shipping-live";
import { stripePlugin } from "@src/plugins/stripe";
import { taxjarPlugin } from "@src/plugins/taxjar";
import { assertPluginContract } from "./plugin-contract";

const PACKAGE_CONTRACTS: Array<[string, Plugin]> = [
  ["focal-point", focalPointPlugin],
  ["pagespeed", pageSpeedPlugin],
  ["redirect-manager", redirectManagerPlugin],
  ["shipping-live", shippingLivePlugin],
  ["stripe", stripePlugin],
  ["taxjar", taxjarPlugin],
];

describe("first-party plugin package contracts", () => {
  it.each(PACKAGE_CONTRACTS)("%s plugin satisfies the plugin package contract", (id, plugin) => {
    assertPluginContract(plugin, id);
  });
});
