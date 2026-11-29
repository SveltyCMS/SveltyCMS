/**
 * @file src/utils/async-resource.svelte.ts
 * @description Controlled Async Svelte reactive resource primitive for dashboard widgets,
 * collection widgets, plugins, and shared UI libraries.
 *
 * Features:
 * - Reactive dependency tracking with automatic stale-response superseding via AbortController
 * - Stale-while-revalidate (`keepPreviousData`) to avoid layout flicker on refresh
 * - Zero module-level mutable state (safe for concurrent multi-tenant SSR)
 * - Parallel async coordination helper (`runParallelAsync`) to prevent sequential waterfalls
 */

export interface AsyncResourceOptions<TResult> {
  initialData?: TResult;
  keepPreviousData?: boolean;
  onError?: (error: unknown) => void;
}

export interface AsyncResource<TResult> {
  readonly data: TResult | undefined;
  readonly error: unknown;
  readonly loading: boolean;
  readonly ready: boolean;
  refresh: () => void;
  abort: () => void;
}

export function createAsyncResource<TInput, TResult>(
  getInput: () => TInput | null | undefined,
  fetcher: (input: TInput, signal: AbortSignal) => Promise<TResult>,
  options: AsyncResourceOptions<TResult> = {},
): AsyncResource<TResult> {
  const keepPreviousData = options.keepPreviousData ?? true;
  let data = $state<TResult | undefined>(options.initialData);
  let error = $state<unknown>(undefined);
  let loading = $state<boolean>(false);
  let version = $state<number>(0);
  let activeController: AbortController | null = null;
  let requestSeq = 0;

  $effect(() => {
    const input = getInput();
    void version;

    if (input === null || input === undefined) {
      activeController?.abort();
      activeController = null;
      loading = false;
      return;
    }

    activeController?.abort();
    const controller = new AbortController();
    activeController = controller;
    const seq = ++requestSeq;

    loading = true;
    error = undefined;
    if (!keepPreviousData) data = undefined;

    fetcher(input, controller.signal)
      .then((result) => {
        if (controller.signal.aborted || seq !== requestSeq) return;
        data = result;
        loading = false;
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || seq !== requestSeq) return;
        error = err;
        loading = false;
        options.onError?.(err);
      });

    return () => {
      controller.abort();
    };
  });

  return {
    get data() {
      return data;
    },
    get error() {
      return error;
    },
    get loading() {
      return loading;
    },
    get ready() {
      return data !== undefined && !loading && error === undefined;
    },
    refresh() {
      version += 1;
    },
    abort() {
      activeController?.abort();
      activeController = null;
      loading = false;
    },
  };
}

export async function runParallelAsync<T extends readonly unknown[] | []>(tasks: {
  [K in keyof T]: Promise<T[K]>;
}): Promise<T> {
  return Promise.all(tasks) as Promise<T>;
}
