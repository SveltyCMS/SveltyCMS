/**
 * @file src/utils/modal.svelte.ts
 * @description Centralized modal state and utility system for SveltyCMS.
 *
 * ### Hardening (audit 2026-07):
 * - XSS protection: escapeHtml utility wraps all user-provided strings in HTML interpolation
 * - Promise-based API: all utility methods return Promise<boolean> or typed result
 * - Orphaned promise prevention: trigger() and clear() fire existing response(false) before replacement
 * - close() always fires response (was gated on value !== undefined, dropping falsy signals)
 * - Re-entrancy: trigger()/close()/clear() detach the active modal BEFORE firing its
 *   response. Firing the response while the modal was still `active` let a handler that
 *   opens another dialog cancel itself again, forever — `RangeError: Maximum call stack
 *   size exceeded` (Delete in the entry editor, BUG M3).
 * - Follow-up dialogs are opened on the next tick, never from onCancel/onConfirm.
 *
 * Features:
 * - Unified Svelte 5 state management ($state).
 * - Standardized modal templates (Confirm, Delete, Archive, Schedule).
 * - Theme-aware styling and localization.
 * - Destructive confirms route through components/system/confirm-dialog.svelte; its title/body carry stable element ids (`CONFIRM_DIALOG_TITLE_ID` / `_DESC_ID` from @src/utils/dialog-a11y-ids.ts) so hosts can wire `role="alertdialog"` + `aria-describedby` (payload #20632 parity).
 * - Async-friendly trigger/response patterns.
 */

import type { Component } from "svelte";
import { toast } from "@src/stores/toast.svelte.ts";
import {
  button_cancel,
  button_confirm,
  entries_archived,
  entries_deleted,
  entries_published,
  entries_unpublished,
  entry_archived,
  entry_cloned_success,
  entry_deleted_success,
  entry_saved,
  entry_scheduled,
} from "@src/paraglide/messages";
import { englishPlural } from "@utils/string";
import ConfirmDialog from "@components/system/confirm-dialog.svelte";
import ScheduleModal from "@components/collection-display/schedule-modal.svelte";

// --- Security ---

/** Lightweight HTML escaper to prevent XSS in dynamically constructed modal strings */
const escapeHtml = (str: string) =>
  String(str).replace(
    /[&<>'"]/g,
    (tag) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        "'": "&#39;",
        '"': "&quot;",
      })[tag] || tag,
  );

// --- Types ---

export interface ModalStateItem {
  component: Component<Record<string, unknown>>;
  props?: Record<string, unknown>;
  response?: ModalResponse;
}

/**
 * Fires with whatever the modal resolves. `never` keeps typed handlers
 * (e.g. `(selected: string[]) => void`) assignable; invocations use
 * `invokeModalResponse`.
 */
type ModalResponse = (result: never) => void;

function invokeModalResponse(response: ModalResponse | undefined, value: unknown): void {
  response?.(value as never);
}

export interface ModalTheme {
  color: "primary" | "secondary" | "tertiary" | "success" | "warning" | "error" | "surface";
  variant: "filled" | "ghost" | "soft" | "glass";
}

export interface ConfirmModalOptions {
  title: string;
  body: string;
  confirmText?: string;
  cancelText?: string;
  theme?: ModalTheme;
  onConfirm?: () => void | Promise<void>;
  onCancel?: () => void | Promise<void>;
}

// --- Constants ---

export const DEFAULT_THEMES: Record<string, ModalTheme> = {
  delete: { variant: "filled", color: "error" },
  archive: { variant: "filled", color: "warning" },
  publish: { variant: "filled", color: "success" },
  unpublish: { variant: "filled", color: "warning" },
  clone: { variant: "filled", color: "primary" },
  schedule: { variant: "filled", color: "tertiary" },
  default: { variant: "filled", color: "primary" },
};

// --- Modal State Management ---

class ModalManager {
  active = $state<ModalStateItem | null>(null);

  get isOpen() {
    return this.active !== null;
  }

  set isOpen(value: boolean) {
    if (!value) this.close(false);
  }

  /**
   * Triggers a generic component-based modal.
   * Resolves/cancels any currently open modal to prevent orphaned promises.
   *
   * ⚠️ The slot is replaced BEFORE the previous response fires. Firing it while it was
   * still `this.active` meant a response handler that opens another modal (a confirm
   * chained from `onCancel`) cancelled itself again, recursively, until the stack blew
   * (BUG M3). Callers that need a follow-up dialog must open it on the next tick — never
   * from inside `onCancel`/`onConfirm` of the dialog that is closing.
   */
  trigger<C extends Component<never>>(
    component: C,
    props: Record<string, unknown> = {},
    response?: ModalResponse,
  ) {
    const previous = this.active;
    // `Component<never>` accepts every component shape (props are contravariant); the
    // stored slot is typed permissively so the host can spread arbitrary props.
    this.active = {
      component: component as unknown as Component<Record<string, unknown>>,
      props,
      response,
    };
    if (previous?.response) {
      invokeModalResponse(previous.response, false); // Gracefully cancel the previous modal
    }
  }

  /**
   * Closes the active modal and fires its response handler.
   *
   * The modal is detached first so a handler that opens the next dialog does not
   * re-enter (and re-fire) the response it is currently running (BUG M3).
   */
  close(value?: unknown) {
    const current = this.active;
    this.active = null;
    invokeModalResponse(current?.response, value);
  }

  clear() {
    const current = this.active;
    this.active = null;
    invokeModalResponse(current?.response, false);
  }

  // --- Utility Helpers ---

  /**
   * Show a standardized confirmation dialog.
   * @returns Promise<boolean> resolves to true if confirmed, false if cancelled.
   */
  async showConfirm(options: ConfirmModalOptions): Promise<boolean> {
    const theme = options.theme || DEFAULT_THEMES.default;

    return new Promise<boolean>((resolve) => {
      this.trigger(
        ConfirmDialog,
        {
          htmlTitle: options.title,
          body: options.body,
          buttonTextConfirm: options.confirmText || button_confirm() || "Confirm",
          buttonTextCancel: options.cancelText || button_cancel() || "Cancel",
          modalClasses: `!bg-${theme.color}-500/10 !border-${theme.color}-500/20`,
          meta: {
            buttonConfirmClasses: `preset-${theme.variant === "filled" ? "filled" : "tonal"}-${theme.color}-500`,
            buttonCancelClasses: "preset-outlined-surface-500",
          },
        },
        async (confirmed: boolean) => {
          if (confirmed) {
            await options.onConfirm?.();
            resolve(true);
          } else {
            await options.onCancel?.();
            resolve(false);
          }
        },
      );
    });
  }

  /**
   * Show a deletion confirmation with enhanced warnings.
   */
  showDeleteConfirm(options: {
    itemType: string;
    itemName: string | string[];
    onConfirm: () => void | Promise<void>;
    isAdmin?: boolean;
    isArchive?: boolean;
    /**
     * The delete only moves the rows to the Trash (soft delete) — restorable.
     * Such a dialog must not say "Delete 2 entries": the entries stay in the database
     * and come back from Config → Trash. Title, body and confirm button say
     * "move … to the Trash" when set.
     */
    restorable?: boolean;
    /** Optional second line, e.g. "restorable from Config → Trash". Escaped. */
    description?: string;
  }): Promise<boolean> {
    const {
      itemType,
      itemName,
      onConfirm,
      isAdmin = false,
      isArchive = false,
      restorable = false,
      description,
    } = options;

    const isBatch = Array.isArray(itemName);
    const count = isBatch ? itemName.length : 1;
    const action = isArchive ? "Archive" : "Delete";
    const theme = isArchive ? DEFAULT_THEMES.archive : DEFAULT_THEMES.delete;

    // Singular/plural of the counted noun through the shared pluraliser
    // (@utils/string englishPlural): the old title template rendered "Archive 2 item"
    // (no plural) and "Archive  item" (double space) — BUG M5 — and a plain
    // `${itemType}s` would render "Move 2 entrys to the Trash".
    const noun = count === 1 ? itemType : englishPlural(itemType, count);
    const subject = count > 1 ? `${count} ${noun}` : noun;

    // 🛡️ XSS Protection: Escape user-provided item names before injecting into HTML
    const safeTarget = isBatch
      ? `<span class="text-tertiary-500 dark:text-primary-500 font-bold">${count} ${escapeHtml(noun)}</span>`
      : `<span class="text-tertiary-500 dark:text-primary-500 font-bold">${escapeHtml(String(itemName))}</span>`;

    const note = description
      ? `<br /><span class="text-sm text-surface-600 dark:text-surface-50">${escapeHtml(description)}</span>`
      : "";

    const verb = restorable ? "move" : action.toLowerCase();
    const destination = restorable ? " to the Trash" : "";
    const body = `Are you sure you want to ${verb} ${safeTarget}${destination}?${note}`;

    // "This action is irreversible" is only true for a real DELETE.
    const adminWarning =
      isAdmin && !isArchive && !restorable
        ? `<div class="alert preset-filled-warning-500 mt-4">
          <iconify-icon icon="mdi:alert" width="24"></iconify-icon>
          <div class="alert-message"><strong>Important:</strong> This action is irreversible.</div>
         </div>`
        : "";

    return this.showConfirm({
      title: restorable ? `Move ${subject} to the Trash` : `${action} ${subject}`,
      body: body + adminWarning,
      confirmText: restorable ? "Move to Trash" : action,
      theme,
      onConfirm,
    });
  }

  /**
   * Show status change confirmation.
   */
  showStatusChange(options: {
    status: string;
    count?: number;
    onConfirm: () => void | Promise<void>;
  }): Promise<boolean> {
    const { status, count = 1, onConfirm } = options;
    const safeStatus = escapeHtml(status);

    return this.showConfirm({
      title: "Confirm Status Change",
      body: `Change <span class="text-tertiary-500 dark:text-primary-500 font-bold">${count} ${englishPlural("item", count)}</span> to <span class="text-tertiary-500 dark:text-primary-500 font-bold">${safeStatus}</span>?`,
      confirmText: "Change Status",
      theme: DEFAULT_THEMES[status] || DEFAULT_THEMES.default,
      onConfirm,
    });
  }

  /**
   * Show scheduling modal.
   */
  async showSchedule(options: {
    initialAction?: string;
    onSchedule: (date: Date, action: string) => void | Promise<void>;
  }): Promise<{ date: Date; action: string } | null> {
    return new Promise((resolve) => {
      this.trigger(
        ScheduleModal,
        { initialAction: options.initialAction },
        async (result: { confirmed?: boolean; date?: Date; action?: string }) => {
          if (result?.confirmed && result.date) {
            const action = result.action || options.initialAction || "publish";
            await options.onSchedule(result.date, action);
            resolve({ date: result.date, action });
          } else {
            resolve(null);
          }
        },
      );
    });
  }

  /**
   * Show clone confirmation.
   */
  showClone(options: { count?: number; onConfirm: () => void }): Promise<boolean> {
    const { count = 1, onConfirm } = options;
    return this.showConfirm({
      title: "Clone Items",
      body: `Clone <span class="text-tertiary-500 dark:text-primary-500 font-bold">${count} ${englishPlural("item", count)}</span>?`,
      confirmText: "Clone",
      theme: DEFAULT_THEMES.clone,
      onConfirm,
    });
  }

  /**
   * Unified toast helper for modal actions.
   */
  showActionToast(action: string, itemType: string, count = 1, success = true) {
    if (!success) {
      toast.error(`Failed to ${action} ${itemType}`);
      return;
    }

    const mapping: Record<string, string> = {
      delete: count > 1 ? "entries_deleted" : "entry_deleted_success",
      archive: count > 1 ? "entries_archived" : "entry_archived",
      publish: count > 1 ? "entries_published" : "entry_saved",
      unpublish: "entries_unpublished",
      schedule: "entry_scheduled",
      clone: "entry_cloned_success",
    };

    const key = mapping[action] || "entry_saved";
    const fn = (
      {
        entries_deleted,
        entry_deleted_success,
        entries_archived,
        entry_archived,
        entries_published,
        entries_unpublished,
        entry_saved,
        entry_scheduled,
        entry_cloned_success,
      } as Record<string, unknown>
    )[key];
    const message =
      typeof fn === "function"
        ? (fn as (inputs: Record<string, unknown>) => string)({ count, type: itemType })
        : `${count > 1 ? count : ""} ${itemType} ${action}ed successfully.`;

    toast.success(message);
  }
}

export const modalState = new ModalManager();

// --- Backward Compatibility Wrappers ---

export const showModal = (settings: {
  component?: unknown;
  props?: object;
  meta?: object;
  response?: ModalResponse;
}) => {
  const component = settings.component as (Component & { ref?: Component }) | undefined;
  return modalState.trigger(
    component?.ref || component!,
    (settings.props || settings.meta || {}) as Record<string, unknown>,
    settings.response,
  );
};

export const showConfirm = (options: ConfirmModalOptions) => modalState.showConfirm(options);

export const showDeleteConfirm = (options: {
  itemType?: string;
  itemName?: string | string[];
  count?: number;
  onConfirm: () => void | Promise<void>;
  isArchive?: boolean;
  isAdmin?: boolean;
  restorable?: boolean;
  description?: string;
}) => {
  return modalState.showDeleteConfirm({
    itemType: options.itemType || "item",
    itemName: options.itemName || Array.from({ length: options.count || 1 }, () => "item"),
    onConfirm: options.onConfirm,
    isArchive: options.isArchive,
    isAdmin: options.isAdmin,
    restorable: options.restorable,
    description: options.description,
  });
};

export const showStatusChangeConfirm = (options: {
  status: string;
  count?: number;
  onConfirm: () => void | Promise<void>;
}) => {
  return modalState.showStatusChange({
    status: options.status,
    count: options.count,
    onConfirm: options.onConfirm,
  });
};

export const showScheduleModal = (options: {
  initialAction?: string;
  onSchedule: (date: Date, action: string) => void | Promise<void>;
}) => {
  return modalState.showSchedule({
    initialAction: options.initialAction,
    onSchedule: options.onSchedule,
  });
};

export const showCloneModal = (options: { count?: number; onConfirm: () => void }) => {
  return modalState.showClone({
    count: options.count,
    onConfirm: options.onConfirm,
  });
};

export function createUnsavedLeaveHandler(opts: {
  isDirty: () => boolean;
  title?: string;
  body: string;
  onDiscard?: () => void;
  navigate: (href: string, toUrl: URL) => void | Promise<void>;
  /** Skip prompt when only search/hash changes on the same pathname (default true). */
  ignoreSamePathname?: boolean;
}) {
  let allow = false;
  let confirming = false;
  return (nav: {
    cancel: () => void;
    from?: { url: URL } | null;
    to?: { url: URL } | null;
    willUnload?: boolean;
  }) => {
    if (allow) {
      allow = false;
      return;
    }
    if (!opts.isDirty()) return;
    if (nav.from && nav.to) {
      if (nav.to.url.href === nav.from.url.href) return;
      if ((opts.ignoreSamePathname ?? true) && nav.to.url.pathname === nav.from.url.pathname)
        return;
    }
    // A full-page unload cannot be resumed by `goto`; cancelling here silently
    // swallows the navigation (the browser then auto-dismisses its own prompt).
    // The page registers a `beforeunload` listener while dirty, so let the
    // native prompt decide instead.
    if (nav.willUnload) return;
    nav.cancel();
    if (!nav.to?.url || confirming) return;
    const url = nav.to.url;
    confirming = true;
    void Promise.resolve(
      modalState.showConfirm({
        title: opts.title ?? "Unsaved Changes",
        body: opts.body,
      }),
    )
      .then(async (confirmed) => {
        if (!confirmed) return;
        opts.onDiscard?.();
        allow = true;
        try {
          await opts.navigate(url.href, url);
        } finally {
          allow = false;
        }
      })
      .finally(() => {
        confirming = false;
      });
  };
}
