/**
 * @file tests/e2e/helpers/confirm-modal.ts
 * @description Click the app showConfirm primary/cancel action (no soft-skip).
 *
 * Prefer data-testid + app dialog scoping so we never hit:
 * - table row "Delete" buttons (accessible name often just "Delete")
 * - GDPR cookie "Accept All" / privacy dialogs
 */

import { expect, type Page } from "@playwright/test";

const ACTION_TIMEOUT = 20_000;

/** Confirm destructive/modal actions from `@utils/modal.svelte` showConfirm. */
export async function confirmModal(page: Page, timeout = ACTION_TIMEOUT) {
  // 1) Preferred: stable testid on ConfirmDialog (added 2026-08)
  const byTestId = page.getByTestId("modal-confirm");
  if (
    await byTestId
      .first()
      .isVisible({ timeout: Math.min(2_000, timeout) })
      .catch(() => false)
  ) {
    await byTestId.first().click({ timeout });
    return;
  }

  // 2) App confirm dialog only (ConfirmDialog renders role="alertdialog") — exclude cookie / privacy banners
  const appDialog = page
    .getByRole("alertdialog")
    .filter({ hasNotText: /we value your privacy|cookie|privacy policy/i })
    .filter({ hasText: /delete|confirm|are you sure|cannot be undone/i });

  await expect(appDialog.first()).toBeVisible({ timeout });

  // Prefer primary action inside the confirm dialog only (never page table Delete)
  const confirmInDialog = appDialog
    .first()
    .getByTestId("modal-confirm")
    .or(
      appDialog
        .first()
        .getByRole("button", { name: /^(confirm|delete|yes|ok|restore|move to trash)$/i }),
    );

  await expect(confirmInDialog.first()).toBeVisible({ timeout });
  await confirmInDialog.first().click({ timeout });
}

export interface ConfirmUnsavedLeaveOptions {
  /** Click the confirm/discard action (`true`) or the cancel/keep-editing one (`false`). */
  accept?: boolean;
  /** How long to wait for the prompt before treating its absence as "form is clean". */
  timeout?: number;
}

const UNSAVED_CONFIRM = /^(confirm|discard( changes)?|leave( without saving)?|yes|ok)$/i;
const UNSAVED_CANCEL = /^(cancel|keep editing|stay( on (this )?page)?|dismiss|no)$/i;

/**
 * Clear the shared "Unsaved Changes" prompt raised by
 * `createUnsavedLeaveHandler` when a spec leaves a form for another route.
 *
 * Resolves `false` and does nothing when no prompt appears within `timeout`,
 * so it is safe to call unconditionally in specs that are usually clean.
 *
 * Page-level role queries on purpose (AGENTS pitfall #9): the confirm dialog is
 * portaled, so a dialog-scoped locator can resolve before its wrapper exists.
 */
export async function confirmUnsavedLeave(
  page: Page,
  { accept = true, timeout = 1_500 }: ConfirmUnsavedLeaveOptions = {},
): Promise<boolean> {
  // Gate on the dedicated unsaved prompt: an unrelated dialog (a migration plan,
  // a delete confirmation) must not be clicked by this helper. showConfirm
  // renders ConfirmDialog with role="alertdialog".
  const prompt = page
    .getByRole("alertdialog")
    .filter({ hasText: /unsaved changes/i })
    .first();
  const appeared = await prompt
    .waitFor({ state: "visible", timeout })
    .then(() => true)
    .catch(() => false);
  if (!appeared) return false;

  const control = page
    .getByRole("button", { name: accept ? UNSAVED_CONFIRM : UNSAVED_CANCEL })
    .filter({ visible: true })
    .first();
  await expect(control).toBeVisible({ timeout: ACTION_TIMEOUT });
  await control.click({ timeout: ACTION_TIMEOUT });
  return true;
}
