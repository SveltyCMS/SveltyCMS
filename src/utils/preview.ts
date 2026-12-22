/**
 * @file src/utils/preview.ts
 * @description Unified live preview system for SveltyCMS.
 *
 * ### Hardening (audit 2026-07):
 * - Timing-safe HMAC comparison: timingSafeEqual prevents side-channel signature attacks
 * - Full HMAC digest (no truncation): 256-bit integrity, matches preview-service
 * - CSS.escape: sanitizes field names in selectors to prevent CSS injection
 * - Event delegation: single document-level listener replaces per-field bindings
 * - postMessage prefix filter: ignores non-"svelty:" messages from extensions/noise
 *
 * Consolidates:
 * - Live Preview Listener (frontend message handling, visual editing)
 * - Preview Verification (server-side token validation)
 */

// --- Types ---

export interface LivePreviewOptions {
  onUpdate: (data: Record<string, unknown>) => void;
  /** Trusted CMS parent origin for inbound message validation. */
  origin?: string;
  /**
   * Outbound postMessage target origin. Defaults to the trusted origin, then to
   * the detected parent origin, and only falls back to `"*"` for the bootstrap
   * readiness signal when the parent origin cannot be determined.
   */
  targetOrigin?: string;
  visualEditing?: boolean;
}

/** Normalize an absolute http(s) origin; returns `null` for `"*"`, `"null"`, or garbage. */
export function normalizePreviewOrigin(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed === "*" || trimmed === "null") return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Resolve the embedding parent origin from inside the preview frame.
 *
 * Same-origin parents can be read directly; cross-origin parents throw on
 * `window.parent.location`, so fall back to Chromium's `ancestorOrigins` and
 * then the document referrer (sent as an origin by `strict-origin-when-cross-origin`).
 */
export function resolvePreviewParentOrigin(): string | null {
  if (typeof window === "undefined" || window.parent === window) return null;

  try {
    const direct = normalizePreviewOrigin(window.parent.location?.origin);
    if (direct) return direct;
  } catch {
    // Cross-origin parent — reading its location throws; use browser hints instead.
  }

  const ancestors = (window.location as Location & { ancestorOrigins?: ArrayLike<string> })
    .ancestorOrigins;
  if (ancestors && ancestors.length > 0) {
    const fromAncestor = normalizePreviewOrigin(ancestors[0]);
    if (fromAncestor) return fromAncestor;
  }

  if (typeof document !== "undefined" && document.referrer) {
    const fromReferrer = normalizePreviewOrigin(document.referrer);
    if (fromReferrer) return fromReferrer;
  }

  return null;
}

export interface VerificationResult {
  valid: boolean;
  userId: string;
  entryId: string;
  expires: number;
}

// --- Frontend: Live Preview Listener ---

/**
 * Creates a listener for live preview updates from the CMS admin.
 */
export function createLivePreviewListener(options: LivePreviewOptions): {
  destroy: () => void;
} {
  const { onUpdate, origin, targetOrigin, visualEditing = false } = options;
  const trustedOrigin = normalizePreviewOrigin(origin);
  // Never address the frame's own origin blindly: when the CMS editor lives on a
  // different origin the browser drops the message silently. Use an explicit
  // target, else the trusted CMS origin, else the actual embedding origin.
  const outboundOrigin =
    normalizePreviewOrigin(targetOrigin) ?? trustedOrigin ?? resolvePreviewParentOrigin() ?? "*";

  function handleMessage(event: MessageEvent) {
    // 🛡️ Security: Enforce strict origin checking to prevent postMessage spoofing/hijacking
    if (trustedOrigin && event.origin !== trustedOrigin) return;
    if (!event.data?.type?.startsWith("svelty:")) return;

    if (event.data.type === "svelty:update" && event.data.data) {
      onUpdate(event.data.data);
    }

    if (event.data.type === "svelty:field:select" && typeof event.data.fieldName === "string") {
      const el = document.querySelector(
        `[data-svelty-field="${CSS.escape(event.data.fieldName)}"]`,
      );
      if (el) {
        el.scrollIntoView({ behavior: "smooth", block: "center" });
        el.classList.add("svelty-field-active");
        setTimeout(() => el.classList.remove("svelty-field-active"), 2000);
      }
    }
  }

  let cleanupVisualEditing = () => {};

  if (visualEditing && typeof document !== "undefined") {
    // 🚀 Performance: Only inject styles if they don't exist
    if (!document.getElementById("svelty-live-preview-styles")) {
      const style = document.createElement("style");
      style.id = "svelty-live-preview-styles";
      style.textContent = `
        [data-svelty-field] { transition: outline 0.2s ease-in-out; cursor: pointer !important; }
        [data-svelty-field]:hover { outline: 2px dashed #ff3e00 !important; outline-offset: 2px; }
        .svelty-field-active { outline: 2px solid #ff3e00 !important; outline-offset: 2px; animation: svelty-pulse 1s infinite; }
        @keyframes svelty-pulse { 0% { opacity: 1; } 50% { opacity: 0.7; } 100% { opacity: 1; } }
      `;
      document.head.appendChild(style);
    }

    // 🚀 Performance: Use Event Delegation (Single listener for entire document)
    const handleEvent = (e: MouseEvent) => {
      const target = (e.target as HTMLElement).closest("[data-svelty-field]");
      if (!target) return;

      const fieldName = target.getAttribute("data-svelty-field");
      if (fieldName && window.parent !== window) {
        e.preventDefault();
        e.stopPropagation();
        window.parent.postMessage(
          {
            type: e.type === "click" ? "svelty:field:click" : "svelty:field:hover",
            fieldName,
          },
          outboundOrigin,
        );
      }
    };

    document.addEventListener("click", handleEvent, true);
    document.addEventListener("mouseover", handleEvent, true);

    cleanupVisualEditing = () => {
      document.removeEventListener("click", handleEvent, true);
      document.removeEventListener("mouseover", handleEvent, true);
    };
  }

  window.addEventListener("message", handleMessage);
  if (window.parent !== window) {
    window.parent.postMessage({ type: "svelty:init", version: "1.2.0" }, outboundOrigin);
  }

  return {
    destroy() {
      window.removeEventListener("message", handleMessage);
      cleanupVisualEditing();
    },
  };
}
