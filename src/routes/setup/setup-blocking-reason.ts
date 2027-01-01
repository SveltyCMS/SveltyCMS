/**
 * @file src/routes/setup/setup-blocking-reason.ts
 * @description Explains why the setup wizard cannot advance a step.
 *
 * The Next button is disabled while a step is incomplete. Without a visible
 * reason a disabled button is a silent dead end: the click does nothing and
 * the operator cannot tell which precondition is missing. This pure helper
 * derives the message for the current step so the footer can render it next
 * to the button and the Next handler can surface it as an error.
 */

/** Wizard state slice needed to explain a blocked step. */
export interface SetupBlockingState {
  currentStep: number;
  canProceed: boolean;
  dbTestPassed: boolean;
  useRedis: boolean;
  redisTestPassed: boolean;
  isSeeding: boolean;
  /** Validation messages per step (wizard.stepErrors). */
  stepErrors?: Record<number, string[]>;
}

/** Used when the store blocks a step without a more specific cause. */
export const SETUP_BLOCKED_FALLBACK = "Complete this step before continuing.";

function validationReason(state: SetupBlockingState): string | null {
  const messages = state.stepErrors?.[state.currentStep] ?? [];
  if (messages.length > 0) {
    return `Fix these fields first: ${messages.join(" · ")}`;
  }
  return null;
}

export function setupBlockingReason(state: SetupBlockingState): string | null {
  if (state.canProceed) return null;

  switch (state.currentStep) {
    case 0:
      if (!state.dbTestPassed) return "Test the database connection before continuing.";
      if (state.useRedis && !state.redisTestPassed) {
        return "Test the Redis connection before continuing.";
      }
      return SETUP_BLOCKED_FALLBACK;
    case 1:
    case 3:
      return validationReason(state) ?? SETUP_BLOCKED_FALLBACK;
    case 5:
      if (state.isSeeding) return "Database seeding is still running — wait until it finishes.";
      return SETUP_BLOCKED_FALLBACK;
    default:
      return SETUP_BLOCKED_FALLBACK;
  }
}
