/**
 * @file src/utils/rate-limit-page.ts
 * @description Hardened 429 Too Many Requests HTML generator.
 *
 * ### Hardening (audit 2026-07):
 * - Client-side countdown timer: visual feedback even when meta-refresh is blocked
 * - CSS variables: reduced CSS byte size, easier theme maintenance
 * - Grid centering: modern CSS-native perfect centering on all screen sizes
 * - Tabular nums: prevents layout jitter as countdown digits change
 * - escapeHtml: one-liner map-based escaping applied to all dynamic strings
 *
 * ### Features:
 * - Dark-themed error page matching SveltyCMS design language
 * - WCAG 2.2 AA compliant (semantic HTML, ARIA labels, skip-to-content)
 * - Respects prefers-reduced-motion and prefers-contrast
 */

import { generateSecureToken } from "@utils/native-utils";

interface RateLimitPageOptions {
  /** Human-readable retry duration (e.g. "60 seconds") */
  retryAfter: string;
  /** Seconds until retry (used for meta refresh and client timer) */
  retryAfterSeconds: number;
  /** Current request path (shown to user for context) */
  pathname?: string;
  /** Reason override (default: "Too Many Requests") */
  reason?: string;
  /** Site name for the title */
  siteName?: string;
  /** Optional CSP nonce for the inline countdown and navigation script */
  nonce?: string;
}

/**
 * Escapes HTML to prevent XSS during SSR.
 */
function escapeHtml(str: string): string {
  return String(str).replace(
    /[&<>"']/g,
    (m) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#039;",
      })[m]!,
  );
}

export function renderRateLimitPage(options: RateLimitPageOptions): string {
  const {
    retryAfter,
    retryAfterSeconds,
    pathname = "/",
    reason = "Too Many Requests",
    siteName = "SveltyCMS",
    nonce,
  } = options;

  const safeRetrySeconds = Math.max(0, Math.floor(Number(retryAfterSeconds) || 0));
  const scriptNonce = nonce || generateSecureToken(16);
  const displayPath = pathname.length > 60 ? pathname.slice(0, 57) + "..." : pathname;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta http-equiv="refresh" content="${safeRetrySeconds}" />
<title>429 — ${escapeHtml(reason)} | ${escapeHtml(siteName)}</title>
<style>
  :root { --bg: #0f172a; --text: #fff; --accent: #fbbf24; --err: #dc2626; }
  *, ::before, ::after { box-sizing: border-box; margin: 0; padding: 0; }
  html { -webkit-text-size-adjust: 100%; tab-size: 4; }
  body {
    font-family: system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    line-height: 1.5;
    background: linear-gradient(to top, #0f172a, #1e293b, #0f172a);
    color: var(--text);
    min-height: 100vh;
    display: grid;
    place-items: center;
    padding: 1rem;
  }
  .sr-only {
    position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
    overflow: hidden; clip: rect(0,0,0,0); white-space: nowrap; border: 0;
  }
  .skip-link:focus {
    position: fixed; top: 1rem; inset-inline-start: 1rem; z-index: 50;
    width: auto; height: auto; padding: 0.5rem 1rem; clip: auto;
    background: var(--text); color: var(--bg); border-radius: 0.5rem;
    outline: 2px solid var(--err); outline-offset: 2px;
  }
  .container {
    display: flex; flex-direction: column; align-items: center;
    gap: 1.5rem; text-align: center; max-width: 36rem;
  }
  .status {
    font-size: clamp(6rem, 15vw, 9rem);
    font-weight: 800;
    letter-spacing: 0.05em;
    line-height: 1;
    color: var(--accent);
    position: relative;
  }
  .badge {
    display: inline-block;
    background: rgb(220 38 38 / 0.85);
    padding: 0.5rem 1rem;
    border-radius: 0.375rem;
    font-size: 0.875rem;
    font-weight: 600;
    box-shadow: 0 10px 15px -3px rgb(0 0 0 / 0.3);
  }
  .badge span { display: block; }
  .badge .path {
    max-width: 18rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 0.75rem;
    opacity: 0.8;
  }
  .message {
    font-size: clamp(1.25rem, 3vw, 2rem);
    font-weight: 700;
    color: #e2e8f0;
  }
  .hint {
    font-size: 1rem;
    color: #94a3b8;
  }
  .countdown {
    display: inline-flex; align-items: center; gap: 0.5rem;
    background: rgb(30 41 59 / 0.8);
    padding: 0.75rem 1.25rem;
    border-radius: 9999px;
    font-size: 0.875rem;
    color: var(--accent);
    border: 1px solid rgb(251 191 36 / 0.3);
    font-variant-numeric: tabular-nums;
  }
  .countdown svg { width: 1.25rem; height: 1.25rem; flex-shrink: 0; }
  .actions {
    display: flex; flex-wrap: wrap; gap: 1rem; justify-content: center; margin-top: 0.5rem;
  }
  .btn {
    display: inline-flex; align-items: center; gap: 0.5rem;
    padding: 0.75rem 1.5rem;
    border-radius: 9999px;
    font-weight: 700;
    text-transform: uppercase;
    font-size: 0.875rem;
    text-decoration: none;
    transition: transform 0.15s, box-shadow 0.15s;
    cursor: pointer;
  }
  .btn:hover { transform: scale(1.05); }
  .btn:focus-visible { outline: 2px solid var(--err); outline-offset: 2px; }
  .btn-primary {
    background: linear-gradient(to bottom right, #b91c1c, var(--err), #b91c1c);
    color: var(--text);
    box-shadow: 0 10px 15px -3px rgb(0 0 0 / 0.4);
  }
  .btn-outline {
    background: transparent;
    color: #e2e8f0;
    border: 2px solid #64748b;
  }
  .btn-outline:hover { border-color: var(--text); background: rgb(255 255 255 / 0.1); }
  @media (prefers-reduced-motion: reduce) {
    .btn { transition: none; }
  }
  @media (prefers-contrast: high) {
    body { background: #000; }
    .status { color: #ff0; }
    .badge { background: #f00; color: var(--text); }
  }
</style>
</head>
<body>
  <a href="#main" class="sr-only skip-link">Skip to content</a>
  <main id="main" class="container" role="alert" aria-live="assertive">
    <h1 class="status" aria-label="Error 429">429</h1>
    <div class="badge" aria-label="Error details">
      <span class="path">${escapeHtml(displayPath)}</span>
      <span>${escapeHtml(reason)}</span>
    </div>
    <p class="message">Slow down — you&rsquo;re sending requests too quickly.</p>
    <p class="hint">Retrying in <span id="timer">${safeRetrySeconds}</span> seconds&hellip;</p>
    <div class="countdown">
      <svg fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2"
          d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
      </svg>
      <span>Retry after ${escapeHtml(retryAfter)}</span>
    </div>
    <div class="actions">
      <a href="/" class="btn btn-primary">
        <svg width="20" height="20" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2"
            d="M3 12l2-2m0 0l7-7 7 7M5 10v10a1 1 0 001 1h3m10-11l2 2m-2-2v10a1 1 0 01-1 1h-3m-6 0a1 1 0 001-1v-4a1 1 0 011-1h2a1 1 0 011 1v4a1 1 0 001 1m-6 0h6" />
        </svg>
        Go Home
      </a>
      <button type="button" id="rate-limit-back" class="btn btn-outline">
        <svg width="20" height="20" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M10 19l-7-7m0 0l7-7m-7 7h18" />
        </svg>
        Go Back
      </button>
    </div>
  </main>
  <script nonce="${escapeHtml(scriptNonce)}">
    const backBtn = document.getElementById('rate-limit-back');
    if (backBtn) {
      backBtn.addEventListener('click', function() { window.history.back(); });
    }
    let remaining = ${safeRetrySeconds};
    const timerEl = document.getElementById('timer');
    if (timerEl) {
      const interval = setInterval(function() {
        remaining--;
        if (remaining <= 0) { clearInterval(interval); window.location.reload(); }
        else { timerEl.textContent = String(remaining); }
      }, 1000);
    }
  </script>
</body>
</html>`;
}
