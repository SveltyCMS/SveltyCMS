/**
 * @file tests/unit/components/dom/seasons-new-year.test.ts
 * @description New Year decoration on the login chooser: greeting, year, fireworks
 * and the midnight refresh. Guards the regression where only the bare year was
 * visible and the confetti had been removed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { login_new_year } from "@src/paraglide/messages";
import { renderComponent, settle, type RenderedComponent } from "./render";

const env = vi.hoisted(() => ({
  publicEnv: { SEASONS: false, SEASON_REGION: "Western_Europe" },
}));

vi.mock("@src/stores/global-settings.svelte", () => ({ publicEnv: env.publicEnv }));

const { default: Seasons } = await import("@src/components/system/icons/seasons.svelte");

let rendered: RenderedComponent | null = null;

function mountSeasons(props: { seasonPreview?: string | null } = {}): HTMLElement {
  rendered = renderComponent(Seasons, props);
  return rendered.target;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  rendered?.cleanup();
  rendered = null;
  vi.useRealTimers();
  env.publicEnv.SEASONS = false;
  env.publicEnv.SEASON_REGION = "Western_Europe";
});

describe("seasons New Year", () => {
  it("shows greeting, year and fireworks on January 1st with seasons disabled", () => {
    vi.setSystemTime(new Date(2027, 0, 1, 12, 0, 0));

    const target = mountSeasons();

    expect(target.querySelector(".confetti-holder")).not.toBeNull();
    expect(target.textContent).toContain(login_new_year());
    expect(target.textContent).toContain("2027");
  });

  it("renders no decoration on a regular day with seasons disabled", () => {
    vi.setSystemTime(new Date(2027, 6, 15, 12, 0, 0));

    const target = mountSeasons();

    expect(target.querySelector(".confetti-holder")).toBeNull();
    expect(target.textContent?.trim()).toBe("");
  });

  it("previews New Year through the seasonPreview prop on a regular day", () => {
    vi.setSystemTime(new Date(2027, 6, 15, 12, 0, 0));

    const target = mountSeasons({ seasonPreview: "newyear" });

    expect(target.querySelector(".confetti-holder")).not.toBeNull();
    expect(target.textContent).toContain("2027");
  });

  it("falls back to today for an unknown seasonPreview key", () => {
    vi.setSystemTime(new Date(2027, 6, 15, 12, 0, 0));

    const target = mountSeasons({ seasonPreview: "not-a-festival" });

    expect(target.querySelector(".confetti-holder")).toBeNull();
  });

  it("switches to the New Year decoration when midnight passes", async () => {
    vi.setSystemTime(new Date(2026, 11, 31, 23, 59, 30));

    const target = mountSeasons();
    expect(target.querySelector(".confetti-holder")).toBeNull();

    await vi.advanceTimersByTimeAsync(60_000);
    vi.useRealTimers();
    await settle();

    expect(target.querySelector(".confetti-holder")).not.toBeNull();
    expect(target.textContent).toContain("2027");
  });

  it("keeps festival decorations gated by the SEASONS setting", () => {
    vi.setSystemTime(new Date(2027, 11, 25, 12, 0, 0));

    const disabled = mountSeasons();
    expect(disabled.querySelector('img[alt="Santa hat"]')).toBeNull();
    rendered?.cleanup();

    env.publicEnv.SEASONS = true;
    const enabled = mountSeasons();
    expect(enabled.querySelector('img[alt="Santa hat"]')).not.toBeNull();
  });
});
