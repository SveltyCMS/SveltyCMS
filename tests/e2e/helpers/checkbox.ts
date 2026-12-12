/**
 * @file tests/e2e/helpers/checkbox.ts
 * @description Toggle a visually-hidden (sr-only) checkbox through its label.
 *
 * Playwright cannot click an `sr-only` input (it fails the hit-target check), so
 * every toggle goes through the visible `<label>`. The label is resolved from
 * the control's own group at click time — never from an id read earlier: panels
 * that key on `generateId()` mint a fresh id whenever they re-render, so a stale
 * `label[for="<old id>"]` selector stops matching mid-test.
 */

import { expect, type Locator } from "@playwright/test";

/**
 * Toggle the checkbox and assert the new state.
 *
 * @param input The `<input type="checkbox">` (may be `sr-only`).
 * @returns The state the checkbox was left in (`true` = checked).
 */
export async function toggleCheckbox(input: Locator): Promise<boolean> {
  const before = await input.isChecked();

  // Resolve the label from the live DOM at action time. The shared Checkbox
  // renders its input and labels as siblings inside `div[role="group"]`, so a
  // parent lookup follows the element across a re-render.
  const groupLabel = input.locator("xpath=..").locator("label").first();
  if ((await groupLabel.count()) > 0) {
    await groupLabel.click();
  } else {
    // Fallback for a plain `<input>` + `<label for>` pair.
    const id = await input.getAttribute("id");
    if (!id) throw new Error("toggleCheckbox(): no associated label and the input has no id");
    await input.page().locator(`label[for="${id}"]`).first().click();
  }

  await expect(input).toBeChecked({ checked: !before });
  return !before;
}
