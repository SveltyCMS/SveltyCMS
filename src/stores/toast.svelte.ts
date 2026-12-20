/** @file src/stores/toast.svelte.ts
 * @description Enterprise toast notification system with responsive positioning
 *
 * Features:
 * - responsive positioning
 * - flash messages
 * - pause-on-hover
 * - promise loading
 */

import { logger } from "@utils/logger";
import { generateUUID } from "@utils/native-utils";
import { SvelteSet } from "svelte/reactivity";
/** `$app/env` is virtual: non-SvelteKit loaders (db-init, workers, scripts) cannot resolve it. */
const browser = typeof window !== "undefined" && typeof window.addEventListener === "function";
import { screen, ScreenSize } from "@stores/screen-size-store.svelte.ts";

// Test-friendly runtime checks.
// Important: TEST_MODE must not force browser behavior during SSR/API requests.
const isTest =
  typeof globalThis !== "undefined" &&
  ((globalThis as { process?: { env?: { TEST_MODE?: string; NODE_ENV?: string } } }).process?.env
    ?.TEST_MODE === "true" ||
    (globalThis as { process?: { env?: { TEST_MODE?: string; NODE_ENV?: string } } }).process?.env
      ?.NODE_ENV === "test");

const isBrowser = browser || typeof window !== "undefined";

export type ToastType = "success" | "error" | "warning" | "info" | "loading";

// Responsive position that adapts to screen size
export type ToastPosition =
  | "top-left"
  | "top-right"
  | "top-center"
  | "bottom-left"
  | "bottom-right"
  | "bottom-center"
  | "responsive";

const INFINITE_SENTINEL = "Infinity";

export interface ToastAction {
  label: string;
  onClick: () => void;
  /** Keep the toast open after the click (the handler closes it itself). */
  keepOpen?: boolean;
}

export interface ToastOptions {
  type: ToastType;
  message: string;
  description?: string;
  title?: string;
  duration?: number | typeof Infinity;
  action?: ToastAction;
  secondaryAction?: ToastAction;
  persistent?: boolean;
  position?: ToastPosition;
  onDismiss?: (toast: Toast) => void;
  onAutoClose?: (toast: Toast) => void;
}

export interface Toast extends ToastOptions {
  id: string;
  duration: number | typeof Infinity;
  position?: ToastPosition;
  remainingTime: number;
  createdAt: number;
  onDismiss?: (toast: Toast) => void;
  onAutoClose?: (toast: Toast) => void;
}

export interface ToastPromiseOptions<T> {
  loading: string;
  success: string | ((data: T) => string);
  error: string | ((error: unknown) => string);
}

// Responsive position configuration
export interface ResponsiveConfig {
  mobile: Exclude<ToastPosition, "responsive">;
  tablet: Exclude<ToastPosition, "responsive">;
  desktop: Exclude<ToastPosition, "responsive">;
}

const STORAGE_KEY = "toast_queue_v2";
const FLASH_KEY = "toast_flash";

// Default responsive positions
const DEFAULT_RESPONSIVE: ResponsiveConfig = {
  mobile: "bottom-center", // Centered on small screens (thumb reach)
  tablet: "bottom-right", // Standard position on tablets
  desktop: "bottom-right", // Standard position on desktop
};

class ToastStore {
  toasts = $state<Toast[]>([]);
  position = $state<ToastPosition>("responsive"); // Global default

  private timers = new Map<string, number>();
  private paused = new SvelteSet<string>();
  private navigationInProgress = false;
  private maxToasts = 5;
  private responsiveConfig: ResponsiveConfig = DEFAULT_RESPONSIVE;
  private handlersInitialized = false;

  private priority: Record<ToastType, number> = {
    error: 4,
    warning: 3,
    success: 2,
    info: 1,
    loading: 0,
  };

  get pausedIds(): ReadonlySet<string> {
    return this.paused;
  }

  sortedToasts = $derived<Toast[]>(
    [...this.toasts].sort((a, b) => this.priority[b.type] - this.priority[a.type]),
  );

  constructor() {
    if (isBrowser) {
      this.hydrate();
    }
  }

  /** Initialize navigation handlers (must be called from onMount) */
  public init(): void {
    if (!isBrowser || this.handlersInitialized) return;
    this.handlersInitialized = true;
    // Navigation handlers are now set up in +layout.svelte to avoid lifecycle errors
  }

  private get safeSessionStorage(): Storage | null {
    try {
      return typeof sessionStorage !== "undefined" ? sessionStorage : null;
    } catch {
      return null;
    }
  }

  // ==========================================
  // RESPONSIVE POSITION LOGIC
  // ==========================================

  /** Get effective position based on screen size */
  getEffectivePosition(requested?: ToastPosition): Exclude<ToastPosition, "responsive"> {
    const pos = requested ?? this.position;

    if (pos !== "responsive") return pos;

    // Use screen store from your system
    const size = screen.size;

    if (size === ScreenSize.XS || size === ScreenSize.SM) {
      return this.responsiveConfig.mobile;
    }
    if (size === ScreenSize.MD) {
      return this.responsiveConfig.tablet;
    }
    return this.responsiveConfig.desktop;
  }

  /** Update responsive configuration */
  setResponsiveConfig(config: Partial<ResponsiveConfig>): void {
    this.responsiveConfig = { ...this.responsiveConfig, ...config };
  }

  /** Set global default position */
  setDefaultPosition(pos: ToastPosition): void {
    this.position = pos;
  }

  // ==========================================
  // PUBLIC API
  // ==========================================

  show(options: ToastOptions): string {
    const id = this.generateId();
    const toast = this.createToast(id, options);

    this.addToast(toast);
    return id;
  }

  private _handleLegacy(
    type: ToastType,
    msgOrOpts: string | Partial<ToastOptions & { description?: string }>,
    opts?: Partial<ToastOptions>,
  ): string {
    if (typeof msgOrOpts === "string") {
      return this.show({ type, message: msgOrOpts, ...opts });
    }
    return this.show({
      type,
      message: msgOrOpts.message || msgOrOpts.description || "",
      ...msgOrOpts,
      ...opts,
    });
  }

  success(msgOrOpts: string | Partial<ToastOptions>, opts?: Partial<ToastOptions>): string {
    return this._handleLegacy("success", msgOrOpts, opts);
  }

  error(msgOrOpts: string | Partial<ToastOptions>, opts?: Partial<ToastOptions>): string {
    return this._handleLegacy("error", msgOrOpts, {
      duration: opts?.duration ?? 6000,
      ...opts,
    });
  }

  warning(msgOrOpts: string | Partial<ToastOptions>, opts?: Partial<ToastOptions>): string {
    return this._handleLegacy("warning", msgOrOpts, opts);
  }

  info(msgOrOpts: string | Partial<ToastOptions>, opts?: Partial<ToastOptions>): string {
    return this._handleLegacy("info", msgOrOpts, opts);
  }

  async promise<T>(promise: Promise<T>, options: ToastPromiseOptions<T>): Promise<T> {
    const id = this.show({
      type: "loading",
      message: options.loading,
      duration: Infinity,
    });

    try {
      const result = await promise;

      this.update(id, {
        type: "success",
        message: typeof options.success === "function" ? options.success(result) : options.success,
        duration: 3000,
      });

      return result;
    } catch (err) {
      const errorMessage = (err as { message?: string }).message;

      this.update(id, {
        type: "error",
        message:
          typeof options.error === "function" ? options.error(err) : options.error || errorMessage,
        duration: 5000,
      });

      throw err;
    }
  }

  flash(options: Omit<ToastOptions, "createdAt" | "remainingTime">): void {
    if (!isBrowser) return;
    const storage = this.safeSessionStorage;
    if (!storage) return;

    const flashData = {
      ...options,
      timestamp: Date.now(),
    };

    try {
      storage.setItem(FLASH_KEY, JSON.stringify(flashData));
    } catch (e) {
      logger.warn("[ToastStore] Flash persist failed:", e);
    }
  }

  checkFlash(): void {
    if (!isBrowser) return;
    const storage = this.safeSessionStorage;
    if (!storage) return;

    try {
      const raw = storage.getItem(FLASH_KEY);
      if (!raw) return;

      storage.removeItem(FLASH_KEY);

      const flash = JSON.parse(raw);
      if (Date.now() - flash.timestamp < 10000) {
        this.show({
          type: flash.type,
          message: flash.message,
          title: flash.title,
          duration: flash.duration ?? 4000,
          action: flash.action,
          position: flash.position,
        });
      }
    } catch (e) {
      logger.error("[ToastStore] Invalid flash message:", e);
    }
  }

  update(id: string, updates: Partial<Toast>): void {
    const index = this.toasts.findIndex((t) => t.id === id);
    if (index === -1) return;

    this.toasts[index] = { ...this.toasts[index], ...updates };
    this.persist();

    if (updates.duration !== undefined || updates.type !== undefined) {
      this.resetTimer(id);
    }
  }

  close(id: string): void {
    const toast = this.toasts.find((t) => t.id === id);
    this.clearTimer(id);
    this.paused.delete(id);
    this.toasts = this.toasts.filter((t) => t.id !== id);
    this.persist();
    // Fire onDismiss for manual closes (not timer-based)
    toast?.onDismiss?.(toast);
  }

  /** Focus the first toast for keyboard navigation. Call from hotkey handler. */
  focusFirst(): void {
    if (!isBrowser) return;
    const region = document.querySelector<HTMLElement>("[data-toast-region]");
    region?.focus();
  }

  pause(id: string): void {
    if (this.paused.has(id)) return;

    const toast = this.toasts.find((t) => t.id === id);
    if (!toast) return;

    this.paused.add(id);
    const elapsed = Date.now() - toast.createdAt;
    toast.remainingTime = Math.max(0, toast.remainingTime - elapsed);

    this.clearTimer(id);
  }

  resume(id: string): void {
    if (!this.paused.has(id)) return;

    this.paused.delete(id);
    const toast = this.toasts.find((t) => t.id === id);
    if (!toast || toast.remainingTime <= 0) {
      this.close(id);
      return;
    }

    toast.createdAt = Date.now();
    this.setTimer(id, toast.remainingTime);
  }

  /** Check if a toast is currently paused */
  isPaused(id: string): boolean {
    return this.paused.has(id);
  }

  clear(): void {
    this.timers.forEach((timer) => clearTimeout(timer));
    this.timers.clear();
    this.paused.clear();
    this.toasts = [];
    this.persist();
  }

  // Error boundary handling for enterprise robustness
  setupErrorBoundary(): void {
    if (!isBrowser) return;

    window.addEventListener("error", (e) => {
      this.error(e.message, {
        title: "Unexpected Error",
        duration: 10000,
        action: {
          label: "Dismiss",
          onClick: () => {},
        },
      });
    });

    window.addEventListener("unhandledrejection", (e) => {
      this.error(e.reason?.message || "Promise rejected", {
        title: "Async Error",
        duration: 8000,
      });
    });
  }

  // Batch multiple toasts
  batch(items: Array<{ message: string; type: ToastType }>, opts?: { stagger?: number }): void {
    items.forEach((item, i) => {
      setTimeout(
        () => {
          this.show({ ...item, duration: 5000 });
        },
        i * (opts?.stagger ?? 200),
      );
    });
  }

  // ==========================================
  // PRIVATE METHODS
  // ==========================================

  private createToast(id: string, options: ToastOptions): Toast {
    const duration = options.duration ?? 4000;

    return {
      id,
      type: options.type,
      message: options.message,
      title: options.title,
      duration,
      remainingTime: duration,
      createdAt: Date.now(),
      action: options.action,
      secondaryAction: options.secondaryAction,
      persistent: options.persistent ?? false,
      position: options.position,
      onDismiss: options.onDismiss,
      onAutoClose: options.onAutoClose,
    };
  }

  private addToast(toast: Toast): void {
    // Check for duplicate message within last 5 seconds to prevent spam
    const duplicate = this.toasts.find(
      (t) =>
        t.message === toast.message && t.type === toast.type && Date.now() - t.createdAt < 5000,
    );

    if (duplicate) {
      this.update(duplicate.id, {
        title: toast.title,
        duration: toast.duration, // trigger timer reset
      });
      return;
    }

    if (this.toasts.length >= this.maxToasts) {
      const removable = this.toasts.find((t) => !t.persistent);
      if (removable) this.close(removable.id);
    }

    this.toasts = [...this.toasts, toast];
    this.persist();

    if (!this.navigationInProgress && toast.duration !== Infinity) {
      this.setTimer(toast.id, toast.duration);
    }
  }

  private setTimer(id: string, ms: number): void {
    this.clearTimer(id);
    // Skip auto-removal in TEST_MODE/SSR for stable tests and API requests
    if (isTest || !isBrowser || typeof window === "undefined") {
      return;
    }

    const timer = window.setTimeout(() => {
      const toast = this.toasts.find((t) => t.id === id);
      toast?.onAutoClose?.(toast!);
      this.close(id);
    }, ms);

    this.timers.set(id, timer);
  }

  private clearTimer(id: string): void {
    const timer = this.timers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(id);
    }
  }

  private resetTimer(id: string): void {
    const toast = this.toasts.find((t) => t.id === id);
    if (!toast || toast.duration === Infinity) return;

    toast.createdAt = Date.now();
    toast.remainingTime = toast.duration;
    this.setTimer(id, toast.duration);
  }

  private generateId(): string {
    return generateUUID();
  }

  private persist(): void {
    if (!isBrowser) return;
    const storage = this.safeSessionStorage;
    if (!storage) return;

    const savable = this.toasts
      // Toasts carrying callbacks cannot survive a reload (functions don't serialize);
      // their owner re-creates them on load instead.
      .filter((t) => !t.action && !t.secondaryAction && (t.persistent || t.remainingTime > 1000))
      .map((t) => ({
        id: t.id,
        type: t.type,
        message: t.message,
        title: t.title,
        // JSON.stringify(Infinity) === "null"; use an explicit sentinel instead.
        duration: t.duration === Infinity ? INFINITE_SENTINEL : t.duration,
        remainingTime: t.remainingTime === Infinity ? INFINITE_SENTINEL : t.remainingTime,
        createdAt: t.createdAt,
        persistent: t.persistent,
        position: t.position,
      }));

    try {
      storage.setItem(STORAGE_KEY, JSON.stringify(savable));
    } catch (e) {
      logger.warn("[ToastStore] Failed to persist:", e);
    }
  }

  private hydrate(): void {
    const storage = this.safeSessionStorage;
    if (!storage) return;

    try {
      const raw = storage.getItem(STORAGE_KEY);
      if (!raw) return;

      const parsed = JSON.parse(raw) as Array<
        Omit<Toast, "duration" | "remainingTime"> & {
          duration: number | string | null;
          remainingTime: number | string | null;
        }
      >;
      const now = Date.now();
      const valid: Toast[] = [];

      for (const t of parsed) {
        const infinite = t.duration === INFINITE_SENTINEL || t.duration === null;
        if (infinite) {
          valid.push({ ...t, duration: Infinity, remainingTime: Infinity, createdAt: now });
          continue;
        }
        const elapsed = now - t.createdAt;
        const remaining = Number(t.remainingTime) - elapsed;

        if (remaining > 0) {
          valid.push({
            ...t,
            duration: Number(t.duration),
            remainingTime: remaining,
            createdAt: now,
          });
        }
      }

      this.toasts = valid;

      setTimeout(() => {
        valid.forEach((t) => {
          if (t.duration !== Infinity) {
            this.setTimer(t.id, t.remainingTime);
          }
        });
      }, 0);
    } catch (e) {
      logger.error("[ToastStore] Hydration failed:", e);
      try {
        storage.removeItem(STORAGE_KEY);
      } catch (error) {
        logger.debug("[toast.svelte] suppressed error", error);
      }
    }
  }

  public handleBeforeNavigate(): void {
    this.navigationInProgress = true;

    const now = Date.now();
    this.toasts = this.toasts.map((t) => {
      if (t.duration === Infinity) return t;

      const elapsed = now - t.createdAt;
      return {
        ...t,
        remainingTime: Math.max(0, t.remainingTime - elapsed),
        createdAt: now,
      };
    });

    this.timers.forEach((timer) => clearTimeout(timer));
    this.timers.clear();

    this.persist();
  }

  public handleAfterNavigate(): void {
    this.navigationInProgress = false;

    this.toasts.forEach((t) => {
      if (t.duration !== Infinity && t.remainingTime > 0) {
        this.setTimer(t.id, t.remainingTime);
      }
    });

    this.persist();
  }
}

export const toast = new ToastStore();
