/**
 * @vitest-environment jsdom
 * @file tests/unit/components/dom/seo-input-keystrokes.test.ts
 * @description Regression guard (ported from a competitor React fix): 60 sequential
 * keystrokes into the SEO title input must not drop characters or trigger a runaway
 * analysis loop. Guards the $effect that reads langData.* and writes analysisResults.
 * Features: sequential input simulation; character-integrity assertion; re-analysis
 * debounce guard.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SeoData } from "@widgets/custom/seo/types";
import { renderComponent, settle } from "./render";

// `input.svelte` imports `./seo-analyzer` (also reachable via the `@widgets` alias);
// the mock key and the component import resolve to the same module id
const analyzer = vi.hoisted(() => ({
  analyzeSeo: vi.fn(),
}));

vi.mock("@widgets/custom/seo/seo-analyzer", () => ({
  analyzeSeo: analyzer.analyzeSeo,
}));

// `$app/state`, the reactive stores and the paraglide messages resolve through the
// DOM config aliases (tests/unit/mocks/$app/state.ts) without extra mocks
import SeoInput from "@widgets/custom/seo/input.svelte";

/** Exactly 60 characters, matching the input's maxLength */
const TARGET = "abc123".repeat(10);

interface SeoFieldProp {
  collection: string;
  db_fieldName: string;
  defaults: { features: string[] };
  label: string;
  translated: boolean;
}

const field: SeoFieldProp = {
  collection: "posts",
  db_fieldName: "seo",
  defaults: { features: ["social", "advanced"] },
  label: "SEO",
  translated: false,
};

function createValue(): SeoData {
  return {
    title: "",
    description: "",
    focusKeyword: "",
    robotsMeta: "index, follow",
    canonicalUrl: "",
    ogTitle: "",
    ogDescription: "",
    ogImage: "",
    twitterCard: "summary_large_image",
    twitterTitle: "",
    twitterDescription: "",
    twitterImage: "",
    schemaMarkup: "",
  };
}

/** Minimal shape the collapsed analysis panel reads before the modal is opened */
function analysisResult() {
  return {
    score: { overall: 75 },
    suggestions: [],
    readability: { fleschKincaidScore: 60, wordCount: 3, readingTime: 1 },
  };
}

const titleInput = (target: HTMLElement): HTMLInputElement | null =>
  target.querySelector<HTMLInputElement>("#seo-title");

describe("SEO widget input — sequential keystrokes", () => {
  beforeEach(() => {
    analyzer.analyzeSeo.mockReset();
    analyzer.analyzeSeo.mockResolvedValue(analysisResult());

    // onMount requests the widget license status; keep it off the network and
    // return an active status so the trial banner never renders
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ active: true, daysRemaining: null, hasLicense: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("preserves all 60 characters and debounces analysis", async () => {
    expect(TARGET).toHaveLength(60);

    const { target, cleanup } = renderComponent(SeoInput, {
      field,
      value: createValue(),
    });

    try {
      const input = titleInput(target);
      expect(input).toBeInTheDocument();

      // Native setter so jsdom's value tracking mirrors real typing
      const nativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");

      // 60 sequential keystrokes, flushing effects between each one
      for (let i = 1; i <= TARGET.length; i++) {
        const next = TARGET.slice(0, i);
        nativeValue?.set?.call(input!, next);
        input!.dispatchEvent(new Event("input", { bubbles: true }));
        await settle();

        // Primary assertion: every keystroke survives the $effect round-trip
        expect(input!.value).toBe(next);
      }

      // Final stored value is the complete 60-character string, no dropped chars
      expect(input!.value).toBe(TARGET);
      expect(input!.value).toHaveLength(60);

      // Secondary assertion: 60 keystrokes must not schedule 60 analyses — the
      // $effect reads langData.* only and debounces runAnalysis by 300ms
      expect(analyzer.analyzeSeo.mock.calls.length).toBeLessThan(10);

      // The debounce still fires once after typing stops
      await vi.waitFor(() => expect(analyzer.analyzeSeo).toHaveBeenCalled(), {
        timeout: 2000,
      });
      expect(analyzer.analyzeSeo.mock.calls.length).toBeLessThan(10);
      expect(input!.value).toBe(TARGET);
    } finally {
      cleanup();
    }
  });
});
