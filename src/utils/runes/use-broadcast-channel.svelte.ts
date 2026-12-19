/**
 * @file src/utils/runes/use-broadcast-channel.svelte.ts
 * @description SSR-safe cross-tab BroadcastChannel sync rune with graceful fallback.
 *
 * Features:
 * - Zero-dep, SSR-safe (`BroadcastChannel` feature-detected; no-op when unsupported)
 * - Reactive `lastMessage` state via `$state.raw`
 * - Works in both component scopes (auto-closes via `$effect`) and module stores
 * - Defensive `post()` and `close()` guards against closed channels
 */

export interface BroadcastChannelHandle<T> {
  readonly supported: boolean;
  readonly lastMessage: T | null;
  post(data: T): void;
  close(): void;
}

/**
 * Opens a typed `BroadcastChannel` for cross-tab state sync, or returns a silent
 * no-op handle during SSR and in environments without `BroadcastChannel`.
 */
export function useBroadcastChannel<T>(
  name: string,
  onMessage?: (data: T) => void,
): BroadcastChannelHandle<T> {
  let lastMessage = $state.raw<T | null>(null);
  const supported = typeof BroadcastChannel === "function";
  let channel: BroadcastChannel | null = null;
  let closed = false;

  if (supported) {
    channel = new BroadcastChannel(name);
    channel.onmessage = (event: MessageEvent<T>) => {
      lastMessage = event.data;
      onMessage?.(event.data);
    };
  }

  function post(data: T): void {
    if (!channel || closed) return;
    try {
      channel.postMessage(data);
    } catch {
      // catch-allow: channel may be closed by tab teardown or structured-clone rejection
    }
  }

  function close(): void {
    if (!channel || closed) return;
    closed = true;
    channel.onmessage = null;
    channel.close();
    channel = null;
  }

  if (channel) {
    try {
      $effect(() => () => close());
    } catch {
      // catch-allow: module-level stores live for the tab lifetime and call close() manually if needed
    }
  }

  return {
    get supported() {
      return supported;
    },
    get lastMessage() {
      return lastMessage;
    },
    post,
    close,
  };
}
