/**
 * @file src/utils/hmr-dispose.ts
 * @description HMR dispose helpers for module-scoped timers and singletons.
 *
 * Features:
 * - Registers a cleanup callback on Vite's `import.meta.hot` when present
 * - Clears a global timer slot only while it still owns the slot
 * - Safe no-op outside HMR (production and unit tests)
 */

export interface HotModuleLike {
  dispose(callback: () => void): void;
}

/**
 * Bind a module-scoped interval timer to HMR disposal. On hot reload the stale
 * timer is cleared and its global slot removed, provided no newer module
 * evaluation has already replaced it.
 */
export function bindHotTimerDispose(
  hot: HotModuleLike | undefined | null,
  timer: ReturnType<typeof setInterval>,
  globalScope: Record<string, unknown>,
  key: string,
): void {
  hot?.dispose(() => {
    clearInterval(timer);
    if (globalScope[key] === timer) {
      delete globalScope[key];
    }
  });
}
