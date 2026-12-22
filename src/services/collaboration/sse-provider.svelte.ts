/**
 * @file src/services/collaboration/sse-provider.svelte.ts
 * @description Enterprise-grade Yjs provider using SSE for downstream and POST for upstream.
 * Implements batching, awareness throttling, and silent-drop recovery.
 */

import { Doc as YDoc, applyUpdate, mergeUpdates } from "yjs";
import { Awareness, encodeAwarenessUpdate, applyAwarenessUpdate } from "y-protocols/awareness";
import { encodeYjsToBase64, decodeBase64ToYjs } from "@utils/tenant";
import { browser } from "$app/env";
import { logger } from "@utils/logger";

export interface SseProviderOptions {
  docId: string;
  yDoc: YDoc;
  tenantId?: string;
  awareness?: Awareness;
}

export class SseProvider {
  public docId: string;
  public doc: YDoc;
  public awareness: Awareness;
  public tenantId?: string;

  // Svelte 5 Runes for UI connectivity status
  public status = $state<"connecting" | "connected" | "disconnected" | "syncing">("connecting");
  public activeUsers = $state<number>(0);

  private eventSource: EventSource | null = null;
  private updateBuffer: Uint8Array[] = [];
  private batchTimeout: ReturnType<typeof setTimeout> | null = null;
  private awarenessThrottleTimeout: ReturnType<typeof setTimeout> | null = null;
  private destroyed = false;

  constructor({ docId, yDoc, tenantId, awareness }: SseProviderOptions) {
    this.docId = docId;
    this.doc = yDoc;
    this.awareness = awareness || new Awareness(yDoc);
    this.tenantId = tenantId;

    if (browser) {
      this.init();
    }
  }

  private async init() {
    // 1. Fetch initial state (Step 1)
    await this.fetchInitialState();
    // destroy() may have run while the fetch was in flight.
    if (this.destroyed) return;

    // 2. Setup Upstream (POST with Batching)
    this.doc.on("update", this.handleLocalUpdate);

    // 3. Setup Awareness (Throttled)
    this.awareness.on("update", this.handleAwarenessUpdate);

    // 4. Setup Downstream (SSE with Recovery)
    this.connectSSE();
  }

  private async fetchInitialState() {
    if (this.destroyed) return;
    this.status = "syncing";
    try {
      const res = await fetch(`/api/collaboration/yjs?docId=${this.docId}`);
      if (this.destroyed) return;
      const data = await res.json();
      if (this.destroyed) return;
      if (data.success && data.stateBase64) {
        applyUpdate(this.doc, decodeBase64ToYjs(data.stateBase64), "server");
        this.status = "connected";
      }
    } catch (e) {
      if (this.destroyed) return;
      logger.error("[SseProvider] Initial sync failed", e);
      this.status = "disconnected";
    }
  }

  private connectSSE() {
    if (this.destroyed) return;
    if (this.eventSource) {
      this.eventSource.close();
      this.eventSource = null;
    }

    const source = new EventSource("/api/events");
    this.eventSource = source;

    source.onopen = () => {
      if (this.destroyed) return;
      if (this.status === "disconnected") {
        void this.fetchInitialState(); // Re-sync on reconnect
      }
      this.status = "connected";
    };

    source.onerror = () => {
      if (this.destroyed) return;
      this.status = "disconnected";
    };

    // Listen specifically for Yjs sync + awareness events
    source.addEventListener("message", (event) => {
      if (this.destroyed) return;
      try {
        const data = JSON.parse(event.data);
        if (data.docId !== this.docId) return;
        if (data.event === "yjs:sync" && data.origin === "server") {
          applyUpdate(this.doc, decodeBase64ToYjs(data.updateBase64), "server");
        } else if (data.event === "yjs:awareness" && data.origin === "server") {
          // 👥 Remote presence: applying with origin "server" makes the
          // subsequent awareness "update" event carry origin "server", which
          // handleAwarenessUpdate skips — no echo loop.
          applyAwarenessUpdate(this.awareness, decodeBase64ToYjs(data.updateBase64), "server");
        }
      } catch {
        // Ignore malformed events
      }
    });
  }

  /**
   * GOTCHA #2 FIX: Batch multiple rapid updates into one POST
   */
  private handleLocalUpdate = (update: Uint8Array, origin: any) => {
    if (this.destroyed || origin === "server") return; // Don't loop back server updates

    this.updateBuffer.push(update);

    if (!this.batchTimeout) {
      this.batchTimeout = setTimeout(() => {
        this.batchTimeout = null;
        void this.sendBatchedUpdates();
      }, 50); // 50ms batch window
    }
  };

  private async sendBatchedUpdates() {
    if (this.destroyed || this.updateBuffer.length === 0) return;

    const batched = mergeUpdates(this.updateBuffer);
    this.updateBuffer = [];
    this.batchTimeout = null;

    try {
      await fetch("/api/collaboration/yjs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          docId: this.docId,
          updateBase64: encodeYjsToBase64(batched),
        }),
      });
    } catch (e) {
      logger.error("[SseProvider] Update delivery failed", e);
    }
  }

  /**
   * GOTCHA #1 FIX: Aggressively throttle Awareness (Cursors)
   * Local state changes are POSTed to the server, which broadcasts them to
   * the other editors of the same document over SSE. Remote applications
   * arrive with origin "server" and are never re-sent (no echo loop).
   */
  private handleAwarenessUpdate = (event: any) => {
    if (this.destroyed || event?.origin === "server") return; // echo of a remote broadcast

    this.activeUsers = this.awareness.getStates().size;

    if (this.awarenessThrottleTimeout) return;

    this.awarenessThrottleTimeout = setTimeout(() => {
      this.awarenessThrottleTimeout = null;
      if (this.destroyed) return;
      this.sendAwareness();
    }, 100); // Max 10 updates per second
  };

  private sendAwareness() {
    try {
      // Encode every known client state — the local client is the only one
      // mutating here, so this is effectively a single-client delta.
      const update = encodeAwarenessUpdate(
        this.awareness,
        Array.from(this.awareness.getStates().keys()),
      );
      void fetch("/api/collaboration/yjs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          docId: this.docId,
          updateBase64: encodeYjsToBase64(update),
          awareness: true,
        }),
      }).catch((e) => {
        logger.debug("[SseProvider] Awareness delivery failed", e);
      });
    } catch (e) {
      logger.debug("[SseProvider] Awareness encode failed", e);
    }
  }

  public destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.doc.off("update", this.handleLocalUpdate);
    this.awareness.off("update", this.handleAwarenessUpdate);
    if (this.eventSource) {
      this.eventSource.close();
      this.eventSource = null;
    }
    if (this.batchTimeout !== null) {
      clearTimeout(this.batchTimeout);
      this.batchTimeout = null;
    }
    if (this.awarenessThrottleTimeout !== null) {
      clearTimeout(this.awarenessThrottleTimeout);
      this.awarenessThrottleTimeout = null;
    }
    this.updateBuffer = [];
    this.status = "disconnected";
  }
}
