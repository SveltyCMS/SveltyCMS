/**
 * @file src/utils/runes/use-selection.svelte.ts
 * @description Reactive multi-select state with Shift-click range selection.
 *
 * Features:
 * - Zero-dep, SSR-safe Svelte 5 rune state (`$state.raw`, `$derived`)
 * - Single toggle with anchor tracking
 * - Shift-click contiguous range selection via `selectRange`
 * - Bulk `selectAll` and `clear` helpers
 */

export interface ToggleSelectionOptions<T> {
  /** Extend selection from the last toggled anchor to this item. */
  shiftKey?: boolean;
  /** Ordered item list override used to resolve contiguous ranges. */
  items?: readonly T[];
}

export interface SelectionState<T> {
  readonly selected: ReadonlySet<T>;
  readonly count: number;
  has(id: T): boolean;
  toggle(id: T, options?: ToggleSelectionOptions<T>): void;
  selectRange(from: T, to: T, items?: readonly T[]): void;
  selectAll(items?: readonly T[]): void;
  clear(): void;
}

/**
 * Creates reactive multi-select state for tables and lists.
 * Pass `getItems` so Shift-click range selection and `selectAll()` stay synced
 * with the currently visible (filtered/sorted) order.
 */
export function useSelection<T = string>(getItems?: () => readonly T[]): SelectionState<T> {
  let selected = $state.raw<ReadonlySet<T>>(new Set());
  let anchor: T | null = null;
  const count = $derived(selected.size);

  function selectRange(from: T, to: T, items?: readonly T[]): void {
    const list = items ?? getItems?.() ?? [];
    const startIdx = list.indexOf(from);
    const endIdx = list.indexOf(to);
    const next = new Set(selected);

    if (startIdx === -1 || endIdx === -1) {
      next.add(to);
    } else {
      const lo = Math.min(startIdx, endIdx);
      const hi = Math.max(startIdx, endIdx);
      for (let i = lo; i <= hi; i++) {
        next.add(list[i]!);
      }
    }

    selected = next;
    anchor = to;
  }

  function toggle(id: T, options?: ToggleSelectionOptions<T>): void {
    if (options?.shiftKey && anchor !== null) {
      selectRange(anchor, id, options.items);
      return;
    }

    const next = new Set(selected);
    if (next.has(id)) {
      next.delete(id);
    } else {
      next.add(id);
    }
    selected = next;
    anchor = id;
  }

  function selectAll(items?: readonly T[]): void {
    selected = new Set(items ?? getItems?.() ?? []);
    anchor = null;
  }

  function clear(): void {
    if (selected.size === 0 && anchor === null) return;
    selected = new Set();
    anchor = null;
  }

  return {
    get selected() {
      return selected;
    },
    get count() {
      return count;
    },
    has(id: T): boolean {
      return selected.has(id);
    },
    toggle,
    selectRange,
    selectAll,
    clear,
  };
}
