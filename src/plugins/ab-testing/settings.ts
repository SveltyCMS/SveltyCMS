/**
 * @file src/plugins/ab-testing/settings.ts
 * @description Normalisation for the A/B plugin's declared settings.
 *
 * Settings are stored per tenant and read through the plugin registry. These
 * pure helpers clamp operator input to the ranges the declaration advertises and
 * fall back to safe defaults, so a malformed setting never reaches a request.
 *
 * Features:
 * - Consent cookie name (defaults to the shared cookie-consent name)
 * - Significance alpha, p95 latency tolerance and error delta with bounds
 */

import { AB_CONSENT_COOKIE } from "./consent";

export interface AbSettings {
  consentCookieName: string;
  defaultAlpha: number;
  latencyTolerance: number;
  errorDelta: number;
}

export const DEFAULT_AB_SETTINGS: AbSettings = {
  consentCookieName: AB_CONSENT_COOKIE,
  defaultAlpha: 0.05,
  latencyTolerance: 1.2,
  errorDelta: 0.02,
};

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

/** Normalise raw plugin settings into the ranges the settings declaration advertises. */
export function normalizeAbSettings(raw: unknown): AbSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ...DEFAULT_AB_SETTINGS };
  const record = raw as Record<string, unknown>;
  const cookieName =
    typeof record.consentCookieName === "string" && record.consentCookieName.trim()
      ? record.consentCookieName.trim()
      : DEFAULT_AB_SETTINGS.consentCookieName;
  return {
    consentCookieName: cookieName,
    defaultAlpha: clampNumber(record.defaultAlpha, 0.001, 0.2, DEFAULT_AB_SETTINGS.defaultAlpha),
    latencyTolerance: clampNumber(
      record.latencyTolerance,
      1,
      3,
      DEFAULT_AB_SETTINGS.latencyTolerance,
    ),
    errorDelta: clampNumber(record.errorDelta, 0, 0.2, DEFAULT_AB_SETTINGS.errorDelta),
  };
}
