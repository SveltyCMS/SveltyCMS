/**
 * @file tests/unit/routes/dashboard-widget-payloads.test.ts
 * @description Pins the payload normalization the dashboard widgets rely on.
 *
 * The media API returns `_id` and the logs API returns `{ logs }`; both were fed
 * straight into keyed/array-only widget code, which crashed (duplicate
 * undefined keys) or rendered the empty state over real data.
 *
 * Features:
 * - Payload normalization for media, logs, and user-avatar widgets
 * - Compile-time registry discovery and non-empty picker list
 */

import { describe, expect, it } from "vitest";
import { getInstalledDashboardWidgets } from "@src/services/core/dashboard-manifest-registry";
import { manifestsToPickerList } from "../../../src/routes/(app)/dashboard/widget-runtime";
import { toMediaFiles } from "../../../src/routes/(app)/dashboard/widgets/last5-media/media-list";
import { toLogEntries } from "../../../src/routes/(app)/dashboard/widgets/logs/log-list";
import {
  getAvatarUrl,
  getInitials,
} from "../../../src/routes/(app)/dashboard/widgets/user-online/avatar";

describe("last5-media payload", () => {
  it("uses the stored _id as a stable, unique key", () => {
    const files = toMediaFiles([
      { _id: "m1", filename: "a.png", mimeType: "image/png", size: 10 },
      { _id: "m2", filename: "b.png", mimeType: "image/png", size: 20 },
    ]);

    expect(files.map((file) => file.id)).toEqual(["m1", "m2"]);
    expect(new Set(files.map((file) => file.id)).size).toBe(2);
    expect(files[0].mimeType).toBe("image/png");
  });

  it("accepts an { items } envelope and never leaves a missing id", () => {
    const files = toMediaFiles({ items: [{ filename: "no-id.png" }] });
    expect(files).toHaveLength(1);
    expect(files[0].id).toBeTruthy();
  });
});

describe("logs payload", () => {
  it("reads the list out of the paginated envelope", () => {
    const logs = toLogEntries({
      logs: [{ timestamp: "2026-01-01T00:00:00.000Z", level: "info", message: "hello" }],
      total: 1,
    });
    expect(logs).toHaveLength(1);
    expect(logs[0].message).toBe("hello");
  });

  it("still accepts a bare array", () => {
    expect(
      toLogEntries([{ timestamp: "2026-01-01T00:00:00.000Z", level: "warn", message: "oops" }]),
    ).toHaveLength(1);
  });
});

describe("user-online avatar", () => {
  it("never builds a third-party avatar URL from the email", () => {
    expect(getAvatarUrl({ name: "Ada Lovelace", avatarUrl: null })).toBeNull();
    expect(getAvatarUrl({ name: "Grace Hopper", avatarUrl: "/media/grace.png" })).toBe(
      "/media/grace.png",
    );
  });

  it("renders initials locally when no avatar is stored", () => {
    expect(getInitials("Ada Lovelace")).toBe("AL");
    expect(getInitials("")).toBe("?");
  });
});

describe("dashboard widget registry", () => {
  it("discovers built-in widget packages", () => {
    const widgets = getInstalledDashboardWidgets();
    expect(widgets.length).toBeGreaterThan(0);
    expect(widgets.map((w) => w.id)).toContain("cpu");
  });

  it("builds a non-empty picker list", () => {
    const picker = manifestsToPickerList(getInstalledDashboardWidgets());
    expect(picker.length).toBeGreaterThan(0);
  });
});
