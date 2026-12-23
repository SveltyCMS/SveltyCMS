/**
 * @file tests/unit/config/webhooks-utils.test.ts
 * @description Unit tests for webhook manager pure helpers.
 */

import { describe, it, expect } from "vitest";
import {
  validateWebhookName,
  validateWebhookUrl,
  validateWebhookDraft,
  filterWebhooksByQuery,
  WEBHOOK_EVENT_TYPES,
} from "../../../src/routes/(app)/config/webhooks/webhooks-utils";

describe("validateWebhookName", () => {
  it("requires name", () => {
    expect(validateWebhookName("")).toMatch(/required/i);
    expect(validateWebhookName("  ok  ")).toBeNull();
  });
});

describe("validateWebhookUrl", () => {
  const cases: Array<[url: string, expected: string | null]> = [
    ["http://localhost:3000/hook", null],
    ["http://127.0.0.1:3000/hook", null],
    ["https://hooks.example.com/x", null],
    ["http://example.com/hook", "HTTP is only allowed for localhost; use HTTPS in production"],
    ["ftp://example.com/x", "URL must use http or https"],
    ["not-a-url", "URL must be a valid absolute URL"],
    ["", "URL is required"],
  ];

  it.each(cases)("validates %s", (url, expected) => {
    expect(validateWebhookUrl(url)).toBe(expected);
  });
});

describe("validateWebhookDraft", () => {
  it("requires at least one event", () => {
    const errors = validateWebhookDraft({
      name: "A",
      url: "https://ex.com",
      active: true,
      events: [],
    });
    expect(errors.events).toBeTruthy();
  });

  it("accepts valid draft", () => {
    const errors = validateWebhookDraft({
      name: "A",
      url: "https://ex.com",
      active: true,
      events: ["entry:publish"],
    });
    expect(Object.keys(errors)).toHaveLength(0);
  });
});

describe("filterWebhooksByQuery", () => {
  const rows = [
    { name: "Slack", url: "https://hooks.slack.com/a" },
    { name: "Zapier", url: "https://hooks.zapier.com/b" },
  ];

  it("filters by name or url", () => {
    expect(filterWebhooksByQuery(rows, "slack")).toHaveLength(1);
    expect(filterWebhooksByQuery(rows, "zapier.com")).toHaveLength(1);
    expect(filterWebhooksByQuery(rows, "")).toHaveLength(2);
  });
});

describe("WEBHOOK_EVENT_TYPES catalog", () => {
  it("exposes known event types", () => {
    expect(WEBHOOK_EVENT_TYPES).toContain("entry:publish");
    expect(WEBHOOK_EVENT_TYPES).toContain("media:upload");
  });

  it("is non-empty and unique", () => {
    expect(WEBHOOK_EVENT_TYPES.length).toBeGreaterThan(0);
    expect(new Set(WEBHOOK_EVENT_TYPES).size).toBe(WEBHOOK_EVENT_TYPES.length);
  });

  it("keeps a stable order (the UI renders it as-is)", () => {
    // +page.svelte renders `{#each WEBHOOK_EVENT_TYPES}` without sorting, so the
    // entry-then-media grouping is a display contract, not just a data detail.
    expect([...WEBHOOK_EVENT_TYPES]).toEqual([
      "entry:create",
      "entry:update",
      "entry:delete",
      "entry:publish",
      "entry:unpublish",
      "entry:restore",
      "media:upload",
      "media:delete",
    ]);
  });
});
