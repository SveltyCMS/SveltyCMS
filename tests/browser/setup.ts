/**
 * @file tests/browser/setup.ts
 * @description Minimal browser-mode test setup for Real-Chromium Vitest tests.
 *
 * Features:
 * - Closes any open native `<dialog>` top-layer elements between tests
 * - Resets `document.body` DOM and inline styles after every test
 */

import { afterEach } from "vitest";

afterEach(() => {
  for (const dialog of document.querySelectorAll<HTMLDialogElement>("dialog[open]")) {
    dialog.close();
  }
  document.body.innerHTML = "";
  document.body.removeAttribute("style");
});
