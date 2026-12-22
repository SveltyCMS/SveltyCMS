/**
 * @file tests/unit/routes/webhooks-page-server.test.ts
 * @description Admin gate for webhooks list and logs loaders.
 */

import { describe, it, vi, beforeEach } from "vitest";
import { expectAdminGate } from "../utils/page-server-gate";

import { load as loadWebhooks } from "../../../src/routes/(app)/config/webhooks/+page.server";
import { load as loadLogs } from "../../../src/routes/(app)/config/webhooks/logs/+page.server";

describe("webhooks +page.server", () => {
  beforeEach(() => vi.clearAllMocks());

  it("allows admin and throws 403 for non-admin", async () => {
    await expectAdminGate(loadWebhooks, {
      adminLocals: { user: { _id: "u1" } },
      nonAdminLocals: { user: { _id: "u2" } },
      expectAdmin: { isAdmin: true },
    });
  });
});

describe("webhook logs +page.server", () => {
  it("allows admin / rejects non-admin", async () => {
    await expectAdminGate(loadLogs, {
      adminLocals: { user: { _id: "u1" } },
      nonAdminLocals: { user: { _id: "u2" } },
      expectAdmin: { isAdmin: true },
    });
  });
});
