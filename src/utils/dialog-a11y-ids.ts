/**
 * @file src/utils/dialog-a11y-ids.ts
 * @description Stable element ids shared between the confirm dialog and its host (dialog-manager). A plain module on purpose: Svelte components may only export `default`, so constants cannot live in a `.svelte` file, and this module is imported by both sides without creating an import cycle with utils/modal.svelte.ts.
 * @description Used for payload #20632 parity — hosts can point aria-describedby / role="alertdialog" at the confirm body instead of duplicating markup per destructive action (delete/archive/status-change).
 */

/** id on the <h3> title rendered by components/system/confirm-dialog.svelte. */
export const CONFIRM_DIALOG_TITLE_ID = "confirm-dialog-title";

/** id on the <p> body rendered by components/system/confirm-dialog.svelte; dialog-manager points aria-describedby at it when role="alertdialog". */
export const CONFIRM_DIALOG_DESC_ID = "confirm-dialog-desc";
