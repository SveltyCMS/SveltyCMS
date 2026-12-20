<!--
@file src/routes/+layout.svelte
@component
**Global Root Layout**: The primary entry point for the entire application.

This layout initializes the most critical global states (i18n, Theme, Settings).

### Responsibilities:
- Paraglide i18n initialization and language bridging.
- Native UI components (Toasts, Modals).
- WebMCP Support for peripheral tool registration.
- Zero-latency content system hydration and SSE start.

### Next Steps & Options:
- Navigate to dashboard or collection views.
- Access global search (Mod+K).
- Change site-wide theme or language.
-->

<script lang="ts">
	// Selected theme
	import '../app.css';
	// The iconify runtime (~22 KB) is registered after hydration in the onMount
	// block below: the SSR markup already carries the <iconify-icon> tags, and the
	// custom element only needs the runtime to upgrade. Pages without icons never
	// download it at all.

	// Deterministic DOM ids: hand every render (each SSR request, each client hydration) a fresh id
	// map. Without this, the UI kit's `generateId()` falls back to a process-global counter, so
	// server-rendered ids drift away from the client's and `label[for]` / `aria-describedby` /
	// `aria-controls` associations break after hydration (measured 2026-09-27 as `select-2` [SSR]
	// vs `select-0` [hydrated] in the design-system E2E). Must run in the instance script —
	// `setContext` is initialization-only.
	initIdGenerator();

	import { onDestroy, onMount, untrack } from 'svelte';
	import { browser } from '$app/env';
	import { page } from '$app/state';
	import { beforeNavigate, afterNavigate } from '$app/navigation';

	// WebMCP Support (Polyfill + Plugin)
	// Lazy-loaded inside onMount after hydration so the root layout entry chunk
	// (node 0) does not block first paint with @mcp-b/webmcp-polyfill + 4 tool modules.

	// Components
	import DialogManager from '@src/components/system/dialog-manager.svelte';
	import ToastContainer from '@src/components/toast-container.svelte';
	// Paraglide locale bridge
	import { getLocale, locales } from '@src/paraglide/runtime';
	import { locale } from '@src/stores/locale-store.svelte';
	import { applyDocumentLanguage, applySystemLanguage } from '@utils/system-locale';
	import { initIdGenerator } from '@utils/id-generator';
	import CookieConsent from '@src/plugins/cookie-consent/cookie-consent.svelte';
	// Global Settings
	import { initPublicEnv, publicEnv } from '@src/stores/global-settings.svelte';
	import { globalLoadingStore, loadingOperations } from '@src/stores/loading-store.svelte';
	import { toast } from '@src/stores/toast.svelte.ts';
	// Theme management
	import {
		initializeDarkMode,
		initializeThemeStore,
		startAutoRefresh,
		stopAutoRefresh,
		themeStore
	} from '@src/stores/theme-store.svelte';
	import { hydration } from '@src/stores/hydration.svelte';
	import { screen } from '@src/stores/screen-size-store.svelte';
	import { captureFocusTarget, restoreFocus, type FocusSnapshot } from '@utils/focus-restore';
	import { logger } from '@utils/logger';

	// Props
	interface Props {
		children?: import('svelte').Snippet;
	}
	const { children }: Props = $props();

	// ============================================================================
	// State Management
	// ============================================================================

	/** Locales Paraglide generated messages for — the only valid UI locales. */
	type AppLocale = ReturnType<typeof getLocale>;

	/**
	 * Narrow a configured language tag to a generated Paraglide locale.
	 * `locale.systemLanguage` and `page.data.systemLanguage` are plain strings
	 * (content languages are configurable), while Paraglide's locale is a literal
	 * union — assigning them raw does not type-check and would re-key the
	 * `{#key currentLocale}` tree for a locale that has no messages.
	 */
	function toAppLocale(value: unknown): AppLocale | undefined {
		return typeof value === 'string' && (locales as readonly string[]).includes(value)
			? (value as AppLocale)
			: undefined;
	}

	let currentLocale = $state(getLocale());
	let isMounted = $state(false);

	// ============================================================================
	// Cognitive Session & Focus State Management
	// ============================================================================
	let sessionRemainingTime = $state(900); // 15 minutes (900s) default session length
	let sessionPhase = $state<'normal' | 'warning' | 'critical' | 'expired'>('normal');
	let lastInteractionTime = $state(Date.now());
	let sessionInterval: ReturnType<typeof setInterval> | undefined;

	// Focus coordinates tracking for state restoration. Stored as a snapshot
	// (id / data-testid / name + tag), NEVER as a CSS selector: element ids are
	// derived from labels and schema field names ("search...", digit-leading,
	// punctuation) and `querySelector('#search...')` throws inside these timers.
	let lastFocusedTarget = $state<FocusSnapshot | null>(null);

	function resetSessionTimer() {
		if (sessionPhase === 'expired') return;
		lastInteractionTime = Date.now();
		sessionRemainingTime = 900;
		if (sessionPhase !== 'normal') {
			sessionPhase = 'normal';
			// Focus restoration after extending session
			setTimeout(() => {
				restoreFocus(document, lastFocusedTarget);
			}, 100);
		}
	}

	// Global window event listener to track user activity and focus coordinate changes
	function handleUserActivity(e: Event) {
		resetSessionTimer();

		// Remember WHERE focus was as data, never as a selector string.
		lastFocusedTarget = captureFocusTarget(e.target);
	}

	// Navigation-aware toast handling
	beforeNavigate(() => toast.handleBeforeNavigate());
	afterNavigate(() => {
		toast.handleAfterNavigate();

		// State-Bound Focus Restoration
		setTimeout(() => {
			restoreFocus(document, lastFocusedTarget);
		}, 150);
	});

	// Reactively run countdown timer
	$effect(() => {
		const user = page.data.user;
		if (browser && user) {
			resetSessionTimer();
			sessionInterval = setInterval(() => {
				const idleSeconds = Math.floor((Date.now() - lastInteractionTime) / 1000);
				sessionRemainingTime = Math.max(0, 900 - idleSeconds);

				if (sessionRemainingTime <= 0) {
					sessionPhase = 'expired';
					clearInterval(sessionInterval);
					window.location.href = '/login?timeout=true';
				} else if (sessionRemainingTime <= 120) {
					if (sessionPhase !== 'critical') {
						sessionPhase = 'critical';
						setTimeout(() => {
							const warnBtn = document.getElementById('extend-session-btn');
							warnBtn?.focus();
						}, 100);
					}
				} else if (sessionRemainingTime <= 300) {
					sessionPhase = 'warning';
				} else {
					sessionPhase = 'normal';
				}
			}, 1000);
		} else {
			if (sessionInterval) {
				clearInterval(sessionInterval);
				sessionInterval = undefined;
			}
			sessionPhase = 'normal';
		}

		return () => {
			if (sessionInterval) {
				clearInterval(sessionInterval);
			}
		};
	});

	// ============================================================================
	// Initialization
	// ============================================================================

	import { applyRemoteContentStructure } from '@src/stores/collection-store.svelte';
	import { initializeContent } from '@src/content/context';
	import Button from '@components/ui/button.svelte';

	// Initialize public environment settings from server data
	// Note: Only access page.data after mount to avoid hydration issues
	if (browser) {
		globalLoadingStore.startLoading(loadingOperations.initialization);
	}

	/**
	 * Last `navigationStructure` array this effect pushed into the content store.
	 * The ROOT layout load has no `depends("app:content")`, so its snapshot is frozen
	 * until the next full navigation — while `page.data` becomes a new object on every
	 * `invalidate("app:content")` (e.g. after a Collection Builder save). Re-applying
	 * the frozen snapshot on those runs rolled the sidebar and the builder board back
	 * to the pre-save order. Apply it only when the load actually produced a new one.
	 */
	let lastAppliedNavigationStructure: unknown = null;

	$effect(() => {
		if (browser && page.data) {
			untrack(() => {
				if (page.data.settings) {
					initPublicEnv(page.data.settings, { enableLiveSync: Boolean(page.data.user) });
				}
				if (page.data.navigationStructure) {
					if (page.data.navigationStructure !== lastAppliedNavigationStructure) {
						lastAppliedNavigationStructure = page.data.navigationStructure;
						// `navigationStructure` is the LAZY nav tree (maxDepth 1 — deeper nodes are
						// omitted and only flagged via `hasChildren`). The collection store holds the
						// COMPLETE FLAT node list, which is what the Collection Builder board and the
						// sidebar tree rebuild their hierarchy from. Feeding them the truncated tree
						// dropped every nested node, so a collection dragged into a category vanished
						// on refresh. `contentNodes` is the full flat list from the same load; fall
						// back to the nav tree only when it is absent (e.g. login/setup routes).
						const flatNodes = page.data.contentNodes;
						const routeStructure = (page.data as { contentStructure?: unknown[] })
							?.contentStructure;
						applyRemoteContentStructure(
							Array.isArray(flatNodes) && flatNodes.length > 0
								? flatNodes
								: Array.isArray(routeStructure) && routeStructure.length > 0
									? (routeStructure as typeof flatNodes)
									: page.data.navigationStructure
						);
						// Initialize the modern content system with hydration data
						initializeContent(page.data, { enableLiveSync: Boolean(page.data.user) });
					}
					// Mark initialization as finished successfully here
					globalLoadingStore.stopLoading(loadingOperations.initialization);
				} else if (page.data.user === null) {
					// If no user and no structure, we might be on a setup/login page
					// Clear initialization to allow the page to render
					globalLoadingStore.stopLoading(loadingOperations.initialization);
				}
			});
		}
	});

	// ============================================================================
	// Mount Lifecycle
	// ============================================================================

	onMount(() => {
		// Hydration contract for E2E/automation: this effect runs only after the
		// client has taken over the SSR tree, so `<html data-hydrated="true">` is a
		// truthful "interactive now" signal. Clicks and file input changes issued
		// against SSR HTML before hydration are silent no-ops (measured 2026-09-21:
		// media-gallery dialogs/uploads and the dashboard widget menu raced their
		// own hydration and timed out).
		// `markHydrated()` stamps that attribute AND flips `hydration.hydrated`,
		// which the gated controls bind — one writer, so they cannot diverge.
		if (browser) hydration.markHydrated();

		// Initialize screen size tracking (resize listener + window.innerWidth)
		// Without this, screen.isMobile/isDesktop use SSR defaults (1024px)
		screen.mount();

		const fromPage = typeof page.data?.systemLanguage === 'string' ? page.data.systemLanguage : '';
		const initialLocale =
			toAppLocale(fromPage) ?? toAppLocale(locale.systemLanguage) ?? getLocale();
		if (locale.systemLanguage !== initialLocale) {
			locale.systemLanguage = initialLocale;
		}
		currentLocale = initialLocale;
		applyDocumentLanguage(initialLocale);

		// Initialize dark mode
		initializeDarkMode(page.data?.themePreference);

		// Load the theme once, then enable the 30-minute revalidation timer
		// (see the Theme Auto-Refresh effect below). `startAutoRefresh` is a no-op
		// on the server; it only flips the flag that the effect reacts to. The theme
		// endpoint is authenticated by design, so pre-auth surfaces (/login, /setup)
		// skip it rather than fire a request that can only answer 401.
		if (page.data?.user) {
			initializeThemeStore()
				.then(() => startAutoRefresh())
				.catch((err) => logger.error('[Theme] init failed:', err));
		}

		// Initialize toast navigation handlers (must be called from onMount)
		toast.init();

		// Register the iconify custom element (~22 KB) after hydration, and only when
		// the page actually renders icons: the SSR markup already carries the tags, so
		// the runtime is a pure upgrade. Icons that appear later (dialogs, session
		// banner, plugin zones) are caught by an observer that disconnects on the
		// first hit, so it never runs for the lifetime of the page.
		let iconsHandled = false;
		const iconObserver = new MutationObserver(registerIcons);
		function registerIcons() {
			if (iconsHandled || !document.querySelector('iconify-icon')) return;
			iconsHandled = true;
			iconObserver.disconnect();
			void import('iconify-icon');
		}
		registerIcons();
		if (!iconsHandled) iconObserver.observe(document.body, { childList: true, subtree: true });
		onDestroy(() => iconObserver.disconnect());

		// Initialize WebMCP (Client-side AI Tools) lazily after hydration
		if (browser) {
			setTimeout(async () => {
				try {
					const [{ installWebMCP }, { initWebMCP }] = await Promise.all([
						import('@mcp-b/webmcp-polyfill'),
						import('@src/plugins/webmcp/init')
					]);
					installWebMCP();
					await initWebMCP();
				} catch (err) {
					const isAbort =
						err instanceof Error &&
						(err.name === 'AbortError' ||
							err.message.includes('NetworkError') ||
							err.message.includes('Load failed') ||
							err.message.includes('Failed to fetch dynamically imported module'));
					if (isAbort) {
						logger.debug('[WebMCP] init aborted by navigation:', err);
					} else {
						logger.error('[WebMCP] init failed:', err);
					}
				}
			}, 100);
		}

		// Register audit history slot for entry edit sidebar
		import('@src/plugins/slot-registry.svelte.ts').then(({ slotRegistry }) => {
			slotRegistry.register({
				id: 'audit-history',
				zone: 'entry_edit_sidebar',
				component: () => import('@components/audit/audit-history.svelte'),
				position: 100
			});
		});

		isMounted = true;

		// Hide cold-start splash screen after hydration
		if (browser) {
			const splash = document.getElementById('svelty-splash');
			if (splash) {
				// 🚀 OPTIMIZATION: Remove loading class to restore theme background
				document.documentElement.classList.remove('svelty-loading');

				// Start fade-out
				splash.style.opacity = '0';
				splash.style.visibility = 'hidden';

				// Clean up DOM after transition
				setTimeout(() => {
					splash.remove();
				}, 150);
			}
		}

		return () => {
			screen.destroy();
		};
	});

	// Stop theme revalidation when the root layout unmounts.
	onDestroy(() => {
		stopAutoRefresh();
	});

	/**
	 * Reactive Flash Message Detection
	 * Watches for URL changes and triggers toast's flash message processor.
	 */
	$effect(() => {
		if (!(browser && isMounted)) {
			return;
		}

		// Depend on page.url to trigger this effect on every navigation
		void page.url.pathname;

		// Delegate to toast store
		toast.checkFlash();
	});

	// ============================================================================
	// Reactive Locale Syncing
	// ============================================================================

	$effect(() => {
		// Guard: Only sync after mount
		if (!isMounted) {
			return;
		}

		const desired = locale.systemLanguage;
		const current = untrack(() => currentLocale);
		// Content languages may not be generated UI locales: mirror any tag to the
		// document, but only re-key the UI tree for a locale that has messages.
		const uiLocale = toAppLocale(desired);

		if (desired && current !== desired) {
			applySystemLanguage(desired);
			if (uiLocale) currentLocale = uiLocale;
		}
	});

	// ============================================================================
	// Theme Auto-Refresh
	// ============================================================================

	$effect(() => {
		if (!(themeStore.autoRefreshEnabled && browser)) {
			return;
		}

		const interval = 30 * 60 * 1000; // 30 minutes
		const intervalId = setInterval(() => {
			initializeThemeStore().catch((err) => logger.error('[Theme] init failed:', err));
		}, interval);

		return () => clearInterval(intervalId);
	});

	// ============================================================================
	// Derived State
	// ============================================================================

	// Get the site name from SSR page.data.settings first so SSR and hydration never flash (AUD-009)
	const siteName = $derived(
		(page.data?.settings?.SITE_NAME as string | undefined) || publicEnv?.SITE_NAME || 'SveltyCMS'
	);

	// Global Keyboard Shortcuts
	onMount(() => {
		if (!browser) {
			return;
		}

		const controller = new AbortController();

		(async () => {
			try {
				const ACCESSIBILITY_HELP = (await import('@components/system/accessibility-help.svelte'))
					.default;
				const { modalState } = await import('@utils/modal.svelte');

				if (controller.signal.aborted) {
					return;
				}

				function handleGlobalKeydown(e: KeyboardEvent) {
					// '?' key (Shift + /) to open accessibility help
					if (e.key === '?' && !e.ctrlKey && !e.metaKey && !e.altKey) {
						// Avoid triggering if user is typing in an input/textarea
						const target = e.target as HTMLElement;
						if (
							target.tagName === 'INPUT' ||
							target.tagName === 'TEXTAREA' ||
							target.isContentEditable
						) {
							return;
						}

						e.preventDefault();
						modalState.trigger(ACCESSIBILITY_HELP, {
							ariaLabel: 'Accessibility Help'
						});
					}

					// 'Alt + T' to toggle theme
					if (e.altKey && e.key?.toLowerCase() === 't') {
						e.preventDefault();
						// Based on themeStore.svelte.ts, the function is toggleDarkMode
						import('@src/stores/theme-store.svelte').then(({ toggleDarkMode }) => {
							toggleDarkMode();
						});
					}
				}

				window.addEventListener('keydown', handleGlobalKeydown);

				if (browser) {
					window.addEventListener('click', handleUserActivity, { passive: true });
					window.addEventListener('keydown', handleUserActivity, { passive: true });
					window.addEventListener('focusin', handleUserActivity, { passive: true });
				}

				controller.signal.addEventListener('abort', () => {
					window.removeEventListener('keydown', handleGlobalKeydown);
					if (browser) {
						window.removeEventListener('click', handleUserActivity);
						window.removeEventListener('keydown', handleUserActivity);
						window.removeEventListener('focusin', handleUserActivity);
					}
				});
			} catch (err) {
				logger.error('Failed to setup global keyboard shortcuts:', err);
			}
		})();

		return () => controller.abort();
	});
</script>

<svelte:head><title>{siteName}</title></svelte:head>

<DialogManager />
<ToastContainer position={page.url.pathname.startsWith('/setup') ? 'top-right' : 'responsive'} />

<div class="relative z-0">
	<svelte:boundary>
		{#snippet failed(error: unknown, reset: () => void)}
			{logger.error('[Boundary] Unhandled render error:', error)}
			<div
				class="flex h-screen w-full flex-col items-center justify-center space-y-6 bg-surface-500/10 text-center dark:bg-surface-900"
			>
				<div class="space-y-2">
					<h1 class="text-4xl font-bold text-error-500">System Error</h1>
					<p class="text-surface-600 dark:text-surface-400">
						An unexpected runtime error occurred. Our self-healing systems are investigating.
					</p>
				</div>

				<div
					class="max-w-md rounded border border-surface-500/30 bg-surface-500/10 p-4 text-start text-sm font-mono dark:border-surface-500/40 dark:bg-surface-800"
				>
					<p class="text-error-500 dark:text-error-500">
						{error instanceof Error ? error.message : String(error)}
					</p>
				</div>

				<div class="flex gap-4">
					<Button variant="primary" onclick={reset}>Try Again</Button>
					<Button variant="ghost" onclick={() => window.location.reload()}>Reload Page</Button>
				</div>
			</div>
		{/snippet}

		{#key currentLocale}
			{@render children?.()}
		{/key}
	</svelte:boundary>
</div>

<CookieConsent />

<!-- Progressive Session Timeout Warning Overlay/Banners -->
{#if sessionPhase === 'warning'}
	<div
		class="fixed bottom-[max(1rem,env(safe-area-inset-bottom,0px))] inset-e-4 z-50 flex max-w-[min(24rem,calc(100vw-2rem))] items-center justify-between gap-4 rounded border border-warning-500/30 bg-surface-500/10 p-4 shadow-xl backdrop-blur-md dark:bg-surface-800/80 text-surface-900 dark:text-surface-100"
		role="status"
		aria-live="polite"
	>
		<div class="flex items-center gap-3">
			<span
				class="flex h-8 w-8 items-center justify-center rounded-full bg-warning-500/20 text-warning-500"
			>
				<iconify-icon icon="mdi:alert-circle-outline" width="20"></iconify-icon>
			</span>
			<div>
				<p class="text-sm font-semibold">Inactivity Timeout Warning</p>
				<p class="text-xs text-surface-500 dark:text-surface-400">
					Session expires in {Math.floor(sessionRemainingTime / 60)}m {sessionRemainingTime % 60}s
				</p>
			</div>
		</div>
		<Button variant="warning" onclick={resetSessionTimer} size="sm">Extend</Button>
	</div>
{:else if sessionPhase === 'critical'}
	<div
		class="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-lg"
		role="alertdialog"
		aria-modal="true"
		aria-labelledby="critical-timeout-title"
		aria-describedby="critical-timeout-desc"
	>
		<div
			class="max-w-md w-full rounded-2xl border border-error-500/40 bg-surface-500/10 p-6 shadow-2xl dark:bg-surface-900 text-surface-900 dark:text-surface-100"
		>
			<div class="flex flex-col items-center text-center space-y-4">
				<span
					class="flex h-16 w-16 items-center justify-center rounded-full bg-error-500/20 text-error-500"
				>
					<iconify-icon icon="mdi:clock-alert-outline" width="36"></iconify-icon>
				</span>

				<div class="space-y-1">
					<h2 id="critical-timeout-title" class="text-xl font-bold text-error-500">
						Critical Session Timeout
					</h2>
					<p id="critical-timeout-desc" class="text-sm text-surface-500 dark:text-surface-400">
						Your session is about to expire due to inactivity. Please extend your session now to
						avoid losing unsaved data.
					</p>
				</div>

				<div class="text-3xl font-black font-mono tracking-wider text-error-500 animate-pulse">
					{Math.floor(sessionRemainingTime / 60)}:{(sessionRemainingTime % 60)
						.toString()
						.padStart(2, '0')}
				</div>

				<div class="flex gap-4 w-full">
					<Button
						variant="error"
						id="extend-session-btn"
						onclick={resetSessionTimer}
						class="w-full py-3 text-base shadow-lg"
					>
						Extend Session Now
					</Button>
				</div>
			</div>
		</div>
	</div>
{/if}
