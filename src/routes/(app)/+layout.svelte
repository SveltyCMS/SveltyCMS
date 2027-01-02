<!--
@file src/routes/(app)/+layout.svelte
@component
**Authenticated Admin Layout**: Wraps all core CMS views (Collections, Media, User Settings).

This layout provides the administrative shell, including sidebars and header controls.

### Responsibilities:
- Managing admin-specific UI state (Sidebar expansion, Mode switching).
- Initializing Widgets and Theme in the authenticated context.
- Providing navigation guards and auto-save draft functionality.
- Responsive sidebar: inline on desktop, overlay drawer on mobile.

### Next Steps & Options:
- Expand/Collapse sidebars for more horizontal space.
- Use Global Search (Alt+G or Mod+K) for quick navigation.
- Switch between Content (Collections) and Media Gallery modes.
-->

<script lang="ts">
	import HeaderEdit from '@src/components/header-edit.svelte';
	import LeftSidebar from '@src/components/left-sidebar.svelte';
	import PageFooter from '@src/components/page-footer.svelte';
	import { activeInput } from '@src/stores/active-input-store.svelte';
	import { memoizeLazyLoader } from '@utils/lazy-module';
	const loadCommandPalette = memoizeLazyLoader(
		() => import('@src/components/command-palette.svelte')
	);
	const loadTokenPicker = memoizeLazyLoader(() => import('@src/components/token-picker.svelte'));
	const loadFloatingNav = memoizeLazyLoader(
		() => import('@src/components/system/floating-nav.svelte')
	);
	const loadPluginWorkspaceOverlay = memoizeLazyLoader(
		() => import('@components/system/plugin-workspace-overlay.svelte')
	);
	// Edit-mode inspector: SSR emits the pending placeholder (an empty, fixed-width
	// rail), so only the panel's client-side content is deferred. `HeaderEdit` stays
	// static — it paints the sticky toolbar's height on the primary edit route.
	const loadRightSidebar = memoizeLazyLoader(() => import('@src/components/right-sidebar.svelte'));
	// Type Imports
	import type { User } from '@src/databases/auth/types';
	import { isAdmin } from '@src/databases/auth/constants';
	import type { ContentNode } from '@src/content/types';
	// Stores
	import {
		applyRemoteContentStructure,
		collections,
		setMode
	} from '@src/stores/collection-store.svelte.ts';
	import { globalLoadingStore, loadingOperations } from '@src/stores/loading-store.svelte.ts';
	import { screen } from '@src/stores/screen-size-store.svelte';
	import { initializeDarkMode } from '@src/stores/theme-store.svelte.ts';
	import { locale } from '@src/stores/locale-store.svelte';
	import { ui } from '@src/stores/ui-store.svelte';
	import { widgets } from '@src/stores/widget-store.svelte.ts';
	import Portal from '@components/ui/portal.svelte';
	import {
		activate,
		applayout_application_error,
		applayout_close_left_sidebar,
		applayout_close_right_sidebar,
		applayout_left_sidebar_nav,
		applayout_page_actions,
		applayout_right_sidebar,
		builder_ts_available_widgets,
		common_error
	} from '@src/paraglide/messages';
	import BackToTop from '@components/ui/back-to-top.svelte';
	import Slot from '@components/system/slot.svelte';
	import AdminZone from '@components/system/admin-zone.svelte';
	import { toast } from '@src/stores/toast.svelte';
	import { setAdminZoneCapabilityChecker } from '@src/plugins/admin-zone-registry.svelte.ts';
	// Plugin UI slots are an admin concern. The catalog (16 plugin indexes) used to
	// ride in the public entry chunk; registering it here keeps it on admin routes
	// only. The runtime call is deliberate: a bare side-effect import would be
	// hoisted into lazy route nodes (see src/plugins/client.ts).
	import { registerPluginSlots } from '@src/plugins/client';
	registerPluginSlots();
	import { pluginWorkspace } from '@src/stores/plugin-workspace.svelte';
	import { setThemeContext } from '@src/components/ui/theme-context.svelte';
	// Utils
	import { adminPage, adminSlide } from '@utils/admin-transitions';
	import { logger } from '@utils/logger';
	import { getTextDirection } from '@utils/string';
	import { mergeAdminThemeWithUserPrefs, sanitizeCss } from '@utils/theme-merge';
	import {
		applyLayoutPrefsToUiState,
		diffLayoutPrefsFromTenant,
		uiStateToLayoutPrefs
	} from '@utils/layout-state-prefs';
	import { clientJsonHeaders } from '@utils/security/client-csrf';
	import { userThemePrefs } from '@src/stores/theme-store.svelte';
	import { floatingNavStore } from '@src/stores/floating-nav-store.svelte';
	import { onMount, untrack } from 'svelte';
	import { fade } from 'svelte/transition';
	import { browser } from '$app/env';
	import { registerHotkey } from '@src/utils/hotkeys';
	// SvelteKit Navigation
	import { afterNavigate, goto, invalidate, invalidateAll, onNavigate } from '$app/navigation';
	import { page } from '$app/state';

	import { setContentContext } from '@src/content/context';

	// =============================================
	// TYPE DEFINITIONS
	// =============================================

	interface LayoutData {
		/** Flat, sanitized node list from the ROOT layout (single owner of the tree). */
		contentNodes?: ContentNode[];
		settings: Record<string, any>;
		user: User | null;
		tenantId?: string | null;
		darkMode: boolean;
		nonce: string;
		theme: import('@src/databases/db-interface').Theme;
		userThemeOverride?: {
			id: string;
			name: string;
			customCss?: string;
			adminTheme?: import('@src/services/core/admin-theme-service').StoredAdminTheme;
		} | null;
		predictedNextPath?: string | null;
		pendingWidgets?: string[];
	}

	interface Props {
		children?: import('svelte').Snippet;
		data: LayoutData;
	}

	// =============================================
	// STATE & DERIVED
	// =============================================

	const { children, data }: Props = $props();

	// Initialize Content Context
	setContentContext(untrack(() => data.tenantId) || null);

	// Initialize Adaptive Workspace Theme Context based on User Role
	const userRole = $derived(data.user?.role || 'editor');

	type DbAdminThemeConfig = NonNullable<Parameters<typeof mergeAdminThemeWithUserPrefs>[0]> & {
		layoutState?: Record<string, unknown>;
	};
	const dbAdminConfig = $derived(
		(data.theme as { config?: { adminTheme?: DbAdminThemeConfig } } | undefined)?.config?.adminTheme
	);

	const tenantThemeDefaults = $derived(
		mergeAdminThemeWithUserPrefs(dbAdminConfig, undefined, userRole)
	);
	const initialDensity = $derived(tenantThemeDefaults.density);
	const initialVariant = $derived(tenantThemeDefaults.variant);

	const theme = setThemeContext(
		untrack(() => ({
			id: 'default',
			name: 'Default',
			role: userRole as any,
			density: initialDensity,
			variant: initialVariant as any,
			accentMode: 'default',
			themeName: (data.theme as { name?: string } | undefined)?.name || 'default',
			customCss: dbAdminConfig?.customCss,
			features: {
				stickyActionBar: dbAdminConfig?.features?.stickyActionBar ?? false,
				collapsibleSidebar:
					dbAdminConfig?.features?.collapsibleSidebar ?? ui.state.leftSidebar !== 'hidden',
				brandedLogin: dbAdminConfig?.features?.brandedLogin ?? false,
				highContrastMode:
					(data.user?.preferences?.theme as { highContrast?: boolean } | undefined)?.highContrast ??
					dbAdminConfig?.features?.highContrastMode ??
					false,
				reducedMotion:
					(data.user?.preferences?.theme as { reducedMotion?: boolean } | undefined)
						?.reducedMotion ??
					dbAdminConfig?.features?.reducedMotion ??
					false,
				constrainWidth: dbAdminConfig?.features?.constrainWidth ?? false,
				layoutRegions: dbAdminConfig?.features?.layoutRegions ?? {
					collections: 'left',
					mediaGalleries: 'left'
				}
			}
		}))
	);

	// Per-user floating nav (system defaults + PageTitle favorites) — bind early so mobile FAB + stars stay in sync
	$effect(() => {
		floatingNavStore.bindUser(data.user ?? null);
	});

	// Client-side capability gate for plugin admin zones (server enforces 403 too).
	$effect(() => {
		const u = data.user as any;
		setAdminZoneCapabilityChecker((required: string[]) => {
			if (!u) return false;
			return isAdmin(u) || required.length === 0;
		});
	});

	$effect(() => {
		const serverPrefs = data.user?.preferences?.theme;
		const effectiveBaseConfig = data.userThemeOverride?.adminTheme
			? { ...data.userThemeOverride.adminTheme, lockedSettings: dbAdminConfig?.lockedSettings }
			: dbAdminConfig;
		const merged = mergeAdminThemeWithUserPrefs(
			effectiveBaseConfig,
			userThemePrefs.getEffective(serverPrefs),
			userRole
		);
		theme.role = userRole as any;
		theme.density = merged.density;
		theme.variant = merged.variant as any;
		theme.features = merged.features;
		theme.themeName =
			data.userThemeOverride?.name ||
			(data.theme as { name?: string } | undefined)?.name ||
			'default';
		theme.customCss = sanitizeCss(
			data.userThemeOverride ? data.userThemeOverride.customCss : dbAdminConfig?.customCss
		);
	});

	/* ────────────────────────────────────────────────────────────────────────
   Theme token propagation — mirror onto <html>
   ────────────────────────────────────────────────────────────────────────
   The --admin-* custom properties are also written inline on the layout
   element below (so SSR paints the correct theme with no flash). But CSS
   custom properties only cascade to DESCENDANTS, and three things live
   outside that element:

     • Modal / Drawer / Popover / Tooltip — portalled into <body>, so they
       are siblings of the app shell, not children of it. Before this, an
       overlay opened from a spacious dark theme rendered with :root's cozy
       light defaults.
     • The page background itself, painted on <html> / <body>.
     • Anything a plugin renders through its own portal.

   Mirroring the same values onto document.documentElement makes the token
   layer document-wide, so every route and every overlay resolves one theme.
   The values are identical to the inline ones, so nothing conflicts.
   ──────────────────────────────────────────────────────────────────────── */
	$effect(() => {
		if (!browser) return;
		const root = document.documentElement;
		const tokens: Record<string, string> = {
			'--admin-spacing-scale': String(theme.spacingScale),
			'--admin-density': String(theme.densityScale),
			'--admin-radius-base': theme.radiusBase,
			'--admin-radius-card': theme.radiusCard,
			'--admin-radius-input': theme.radiusInput,
			'--admin-radius-button': theme.radiusButton,
			'--admin-sidebar-width': theme.sidebarWidth,
			'--admin-sidebar-compact-width': '120px',
			'--admin-header-height': theme.headerHeight,
			'--admin-sticky-bar-height': theme.stickyBarHeight
		};
		for (const [key, value] of Object.entries(tokens)) {
			if (value != null && value !== 'undefined') root.style.setProperty(key, value);
		}
		root.setAttribute('data-admin-theme', theme.themeName);
		root.setAttribute('data-density', theme.density);
		root.setAttribute('data-variant', theme.variant);
		if (theme.variant === 'flat') {
			root.style.setProperty('--admin-shadow-elevation', 'none');
			root.style.setProperty('--admin-shadow-elevated', 'none');
			root.style.setProperty('--admin-border-width', '0px');
		} else if (theme.variant === 'bordered') {
			root.style.setProperty('--admin-shadow-elevation', 'none');
			root.style.setProperty('--admin-shadow-elevated', 'none');
			root.style.setProperty('--admin-border-width', '1px');
		} else {
			root.style.removeProperty('--admin-shadow-elevation');
			root.style.removeProperty('--admin-shadow-elevated');
			root.style.setProperty('--admin-border-width', '1px');
		}
		root.setAttribute('data-reduced-motion', theme.features.reducedMotion ? 'true' : 'false');
		root.setAttribute('data-constrain-width', theme.features.constrainWidth ? 'true' : 'false');
		// High-contrast preference (SV-084): utilities.css maps the --admin-* tokens under
		// [data-contrast="high"]. Only set when enabled, so the default look is untouched.
		if (theme.features.highContrastMode) {
			root.setAttribute('data-contrast', 'high');
		} else {
			root.removeAttribute('data-contrast');
		}

		return () => {
			// Leaving the (app) group (e.g. logout → /login) must hand the document
			// back to the :root defaults, otherwise the login screen keeps the last
			// admin's density and radii.
			for (const key of Object.keys(tokens)) root.style.removeProperty(key);
			root.removeAttribute('data-admin-theme');
			root.removeAttribute('data-density');
			root.removeAttribute('data-variant');
			root.style.removeProperty('--admin-shadow-elevation');
			root.style.removeProperty('--admin-shadow-elevated');
			root.style.removeProperty('--admin-border-width');
			root.removeAttribute('data-reduced-motion');
			root.removeAttribute('data-contrast');
		};
	});

	// ── Page header (HeaderEdit) visibility ──
	//
	// HeaderEdit is an edit-mode toolbar, but the store default is
	// `pageheader: 'full'`. That default was painted by SSR on every view-mode
	// page and then corrected by `updateFromContext` after hydration, removing
	// a 56px toolbar from the flow — measured 0.066 CLS on /config. Deriving the
	// edit-ness from the URL too keeps the server response and the first client
	// render identical (the route is the only mode signal available to SSR).
	const editingRoute = $derived(
		page.url.searchParams.has('edit') || page.url.searchParams.get('create') === 'true'
	);
	const showPageHeader = $derived(
		editingRoute || ['edit', 'create', 'modify'].includes(collections.mode)
	);

	/**
	 * Sidebar state the server and the first client render must agree on.
	 *
	 * `updateFromContext` opens the right sidebar and collapses the left one for
	 * edit/create on desktop, but that runs *after* hydration. Rendering the
	 * store defaults on the server therefore snapped both sidebars into place on
	 * a cold edit load (256px + 120px of content movement). Route defaults are
	 * applied here until the user moves a sidebar themselves.
	 */
	const leftSidebarState = $derived.by(() => {
		if (ui.leftSidebarTouched || !editingRoute) return ui.state.leftSidebar;
		// Desktop keeps the full navigation tree while editing; compact navigation is
		// a tablet affordance. Matching `updateFromContext` here keeps SSR and the
		// first client frame identical (no width snap after hydration).
		return screen.isDesktop ? 'full' : 'hidden';
	});
	const rightSidebarState = $derived.by(() => {
		if (ui.rightSidebarTouched) return ui.state.rightSidebar;
		if (editingRoute && screen.isDesktop) return 'full';
		return ui.state.rightSidebar;
	});
	// Desktop edit/create does not use the page footer — right sidebar carries metadata and full space is used
	const showPageFooter = $derived(
		!editingRoute &&
			!['edit', 'create', 'modify'].includes(collections.mode) &&
			ui.state.pagefooter !== 'hidden'
	);

	// Warm the inspector chunk as soon as the route is editing (the desktop rail is
	// part of that layout) or the panel is already visible. The loader is memoized,
	// so this is a no-op once `{#await}` has requested it; a failed warm is retried
	// by the block on its next mount.
	$effect(() => {
		if (editingRoute || rightSidebarState !== 'hidden') {
			void loadRightSidebar().catch((error: unknown) =>
				logger.debug('[Layout] Right sidebar chunk preload failed:', error)
			);
		}
	});

	// ── Layout state: tenant defaults, then per-user overrides ──
	let layoutStateRestored = false;
	let lastAppliedUserLayout = '';
	$effect(() => {
		const layoutLocked = dbAdminConfig?.lockedSettings?.layoutState === true;
		const effectivePrefs = userThemePrefs.getEffective(data.user?.preferences?.theme);
		const userLayout = effectivePrefs?.layoutState;
		const serialized = JSON.stringify(userLayout ?? {});

		if (!layoutStateRestored && dbAdminConfig?.layoutState) {
			applyLayoutPrefsToUiState(dbAdminConfig.layoutState, ui.state);
			layoutStateRestored = true;
		}

		if (userLayout && !layoutLocked && serialized !== lastAppliedUserLayout) {
			for (const [key, val] of Object.entries(userLayout)) {
				if ((key === 'leftSidebar' || key === 'rightSidebar') && !screen.isDesktop) continue;
				if (val === 'full' || val === 'hidden') {
					ui.state[key as keyof typeof ui.state] = val;
				}
			}
			lastAppliedUserLayout = serialized;
		}
	});

	// Debounced save: admins → tenant theme; others → per-user layout prefs (diff from tenant)
	let layoutSaveTimer: ReturnType<typeof setTimeout>;
	let layoutSaveForbidden = false;
	$effect(() => {
		void ui.state.leftSidebar;
		void ui.state.rightSidebar;
		void ui.state.pageheader;
		void ui.state.pagefooter;
		void ui.state.header;
		void ui.state.footer;

		clearTimeout(layoutSaveTimer);
		layoutSaveTimer = setTimeout(async () => {
			if (!data.user || layoutSaveForbidden) return;
			// Never persist temporary viewport-driven collapse (e.g. mobile inspection or phone visit)
			// to permanent desktop layout preferences.
			if (screen.isMobile) return;

			const prefs = uiStateToLayoutPrefs(ui.state);
			const isAdminUser = isAdmin(data.user);

			if (isAdminUser) {
				try {
					const res = await fetch('/api/theme/admin-theme', {
						method: 'POST',
						headers: clientJsonHeaders(),
						body: JSON.stringify({ layoutState: prefs })
					});
					if (res.status === 401 || res.status === 403) {
						layoutSaveForbidden = true;
					} else if (!res.ok) {
						logger.debug('[layout] admin layoutState save failed', { status: res.status });
					}
				} catch (err) {
					logger.debug('[layout] admin layoutState save error', err);
				}
				return;
			}

			const layoutLocked = dbAdminConfig?.lockedSettings?.layoutState === true;
			if (layoutLocked) return;

			const diff = diffLayoutPrefsFromTenant(
				prefs,
				dbAdminConfig?.layoutState as Parameters<typeof diffLayoutPrefsFromTenant>[1]
			);
			const hasExistingUserLayout = Boolean(
				userThemePrefs.getEffective(data.user?.preferences?.theme)?.layoutState
			);
			if (Object.keys(diff).length === 0 && !hasExistingUserLayout) return;

			try {
				const res = await fetch('/api/user/update-user-attributes', {
					method: 'PUT',
					headers: clientJsonHeaders(),
					body: JSON.stringify({
						user_id: 'self',
						newUserData: { preferences: { theme: { layoutState: diff } } }
					})
				});
				if (res.status === 401 || res.status === 403) {
					layoutSaveForbidden = true;
					return;
				}
				if (res.ok) {
					userThemePrefs.apply({
						layoutState: diff as unknown as Record<string, 'full' | 'hidden'>
					});
				}
			} catch {
				/* silent — layout state save is best-effort */
			}
		}, 2000);

		return () => clearTimeout(layoutSaveTimer);
	});

	// Component State
	let loadError = $state<Error | null>(null);

	// ── View Transitions (2026 browser-native page cross-fade) ──────────────
	// SvelteKit's onNavigate lets us wrap navigations in document.startViewTransition
	// so route changes cross-fade natively (compositor-driven, zero JS per frame).
	// Falls back to the CSS/Svelte adminPage transition when unsupported or when
	// prefers-reduced-motion is set. The keyed adminPage wrapper below disables its
	// own fade while a View Transition will run, so the two never double-animate.
	let viewTransitionsEnabled = $state(false);

	onMount(() => {
		const media = window.matchMedia('(prefers-reduced-motion: reduce)');
		const update = () => {
			viewTransitionsEnabled = 'startViewTransition' in document && !media.matches;
		};
		update();
		media.addEventListener('change', update);
		return () => media.removeEventListener('change', update);
	});

	onNavigate((navigation) => {
		if (!viewTransitionsEnabled) return;
		return new Promise((resolve) => {
			try {
				document.startViewTransition(async () => {
					resolve();
					await navigation.complete;
				});
			} catch {
				// Interrupted/aborted navigation — continue without the transition.
				resolve();
			}
		});
	});

	// =============================================
	// DERIVED STATE
	// =============================================

	// seoDescription logic
	const siteName = $derived(data.settings?.siteName || 'SveltyCMS');
	const seoDescription = $derived(
		`${siteName} - a modern, powerful, and easy-to-use CMS powered by SvelteKit. Manage your content with ease & take advantage of the latest web technologies.`
	);

	// =============================================
	// REACTIVE EFFECTS
	// =============================================

	// Sync mode from URL (helps UI store show/hide sidebars even on error pages)
	$effect(() => {
		const isCreate = page.url.searchParams.get('create') === 'true';
		const isEdit = Boolean(page.url.searchParams.get('edit'));

		if (isCreate) {
			setMode('create');
		} else if (isEdit) {
			setMode('edit');
		} else if (page.url.pathname.includes('/mediagallery')) {
			setMode('media');
		}
	});

	// Sync the active plugin workspace from `?plugin=`. The overlay that hosts the
	// workspace is rendered only while `pluginWorkspace.isOpen`, so its own
	// `syncFromUrl()` can never run on a direct load — deep links such as
	// `/config?plugin=smart-importer` (and the migration E2E helper) would never
	// open the workspace. Reading the param here also re-syncs on navigation.
	$effect(() => {
		void page.url.searchParams.get('plugin');
		pluginWorkspace.syncFromUrl();
	});

	// Effect: Handle system language changes
	$effect(() => {
		const lang = locale.systemLanguage;
		if (!lang) {
			return;
		}

		const dir = getTextDirection(lang);
		if (!dir) {
			return;
		}

		document.documentElement.dir = dir;
		document.documentElement.lang = lang;
	});

	// 🔥 SYNC: Connect content structure to global stores for sidebar/navigation reactivity
	// (`contentNodes` is the root layout's sanitized flat list — the single owner of the tree,
	// with a fallback to the route's `contentStructure` when the root layout snapshot is empty).
	$effect(() => {
		// Apply layout data synchronously. A delayed dynamic import could resolve after
		// the Collection Builder published a newer DnD draft and overwrite only the
		// sidebar with the older layout snapshot.
		const routeStructure = (page.data as { contentStructure?: ContentNode[] })?.contentStructure;
		const remoteNodes =
			Array.isArray(data.contentNodes) && data.contentNodes.length > 0
				? data.contentNodes
				: Array.isArray(routeStructure) && routeStructure.length > 0
					? routeStructure
					: (data.contentNodes ?? []);
		applyRemoteContentStructure(remoteNodes);
	});

	// =============================================
	// LIFECYCLE HOOKS
	// =============================================

	onMount(() => {
		// Behavioral trackers are non-critical: import their chunks after first paint so
		// they stay out of the admin shell's initial JS. `requestIdleCallback` waits for
		// an idle frame; browsers without it (older Safari) fall back to a macrotask.
		let idleHandle: number | undefined;
		let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

		const loadBehaviorTrackers = () => {
			idleHandle = undefined;
			timeoutHandle = undefined;
			void import('@utils/predictive-preload')
				.then(({ initPredictivePreload }) => initPredictivePreload())
				.catch((error: unknown) => logger.debug('[Layout] Predictive preload init failed:', error));
			void import('@utils/bounce-detector')
				.then(({ initBounceDetector }) => initBounceDetector())
				.catch((error: unknown) => logger.debug('[Layout] Bounce detector init failed:', error));
		};

		if (typeof window.requestIdleCallback === 'function') {
			idleHandle = window.requestIdleCallback(loadBehaviorTrackers, { timeout: 2000 });
		} else {
			timeoutHandle = setTimeout(loadBehaviorTrackers, 0);
		}

		// Widgets and theme are needed for the first interaction frame — keep immediate.
		widgets.initialize();
		initializeDarkMode(
			(data as { themePreference?: Parameters<typeof initializeDarkMode>[0] }).themePreference
		);

		// Primary Mod+K + Gin/Coffee-style Alt+G (same on Windows, Linux, macOS).
		// Both must work while typing — the palette is a global jump target.
		registerHotkey('mod+k', () => ui.toggleGlobalSearch(), {
			description: 'Open global search / command palette',
			enableInInputs: true
		});
		registerHotkey('alt+g', () => ui.toggleGlobalSearch(), {
			description: 'Open global search',
			enableInInputs: true
		});

		registerHotkey('escape', () => ui.closeGlobalSearch(), {
			description: 'Close Overlays/Command Palette',
			preventDefault: false
		});

		return () => {
			if (idleHandle !== undefined && typeof window.cancelIdleCallback === 'function') {
				window.cancelIdleCallback(idleHandle);
			}
			if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
		};
	});

	// 🔥 HMR: Prefer surgical contentStore patch; fall back to soft invalidate.
	// Keeps session, consent, and form context. Avoids full layout data refetch when possible.
	if (import.meta.hot) {
		import.meta.hot.on(
			'svelty:content-update',
			async (data?: import('@src/content/content-hmr').ContentHmrPayload) => {
				if (data?.noOp) return;
				try {
					const { applyContentHmrPatch } = await import('@src/content/content-hmr');
					if (applyContentHmrPatch(data)) {
						// Surgical upsert applied — no layout load round-trip
						return;
					}
				} catch {
					// Surgical patch optional — fall back to full content invalidate
				}
				invalidate('app:content');
			}
		);
		// Theme file sync: refresh theme list when /themes/*.json changes
		import.meta.hot.on('svelty:theme-update', () => {
			invalidate('app:content');
		});
	}

	// `onNavigate` (not `beforeNavigate`): a guard can still cancel the navigation, and
	// when it does `afterNavigate` never runs — the loader would stay latched and every
	// `disabled={... || globalLoadingStore.isLoading}` control would remain inert after
	// the user chose "stay on this page". `onNavigate` only fires for navigations that
	// actually proceed.
	onNavigate(({ from, to }) => {
		if (from && to && from.route.id !== to.route.id) {
			globalLoadingStore.startLoading(loadingOperations.navigation);
		}
	});

	afterNavigate(({ to }) => {
		// Mobile sidebar should start hidden by default (user opens via hamburger)
		if (screen.isMobile) ui.state.leftSidebar = 'hidden';

		// Entering an edit/create route on desktop re-opens the inspector even if a
		// previous mobile drawer close marked it as a manual preference.
		const editing = Boolean(
			to?.url.searchParams.has('edit') || to?.url.searchParams.get('create') === 'true'
		);
		if (editing && screen.isDesktop) ui.rightSidebarTouched = false;

		globalLoadingStore.stopLoading(loadingOperations.navigation);
		setTimeout(() => {
			if (
				globalLoadingStore.loadingStack.size === 1 &&
				globalLoadingStore.isLoadingReason(loadingOperations.navigation)
			) {
				globalLoadingStore.stopLoading(loadingOperations.navigation);
			}
		}, 100);
	});
	// Show discovered-but-unregistered widgets as a persistent bottom-right toast
	// instead of an inline banner. Clicking Activate registers/enables them and
	// navigates to /config/extensions; Dismiss remembers this widget set.
	let pendingWidgetsToastId: string | null = null;
	let lastPendingWidgetsKey = '';
	let activatingWidgets = false;

	async function activatePendingWidgets(storageKey: string) {
		if (activatingWidgets) return;
		activatingWidgets = true;
		try {
			const response = await fetch('/api/system/widgets?action=enable-available', {
				method: 'POST',
				headers: clientJsonHeaders(),
				body: JSON.stringify({ tenantId: data.tenantId ?? null })
			});
			if (!response.ok) throw new Error(`HTTP ${response.status}`);
			try {
				localStorage.setItem(storageKey, '1');
			} catch {
				// catch-allow: storage can be disabled; invalidation clears pendingWidgets
			}
			if (pendingWidgetsToastId) {
				toast.close(pendingWidgetsToastId);
				pendingWidgetsToastId = null;
			}
			await invalidateAll();
			await goto('/config/extensions');
		} catch (err) {
			logger.error('[widgets] enable-available failed', err);
			toast.error(common_error());
		} finally {
			activatingWidgets = false;
		}
	}

	$effect(() => {
		if (!browser || !data.user?.isAdmin) return;
		const pending = data.pendingWidgets ?? [];
		const storageKey = `svelty:widgets-dismissed:${pending.join('|')}`;
		if (pending.length === 0) {
			if (pendingWidgetsToastId) {
				untrack(() => {
					toast.close(pendingWidgetsToastId!);
					pendingWidgetsToastId = null;
				});
			}
			lastPendingWidgetsKey = '';
			return;
		}
		if (lastPendingWidgetsKey === storageKey) return;
		untrack(() => {
			let dismissed = false;
			try {
				// localStorage = "Disable"/activated (permanent); sessionStorage = X (this session)
				dismissed =
					localStorage.getItem(storageKey) === '1' || sessionStorage.getItem(storageKey) === '1';
			} catch {
				// catch-allow: storage can be disabled; toast simply stays visible
			}
			if (dismissed) {
				lastPendingWidgetsKey = storageKey;
				return;
			}
			if (pendingWidgetsToastId) toast.close(pendingWidgetsToastId);
			const preview = pending.slice(0, 3).join(', ');
			const overflow = pending.length > 3 ? ` +${pending.length - 3}` : '';
			pendingWidgetsToastId = toast.show({
				type: 'warning',
				title: builder_ts_available_widgets(),
				message: `${preview}${overflow}`,
				position: 'bottom-right',
				duration: Infinity,
				persistent: true,
				// Activate closes the toast itself, only after the request succeeded.
				action: {
					label: activate(),
					keepOpen: true,
					onClick: () => {
						void activatePendingWidgets(storageKey);
					}
				},
				// Disable = never show this widget set again.
				secondaryAction: {
					label: 'Disable',
					onClick: () => {
						try {
							localStorage.setItem(storageKey, '1');
						} catch {
							// catch-allow: storage can be disabled; disable is best-effort
						}
					}
				},
				// X = hide for this browser session only; it returns on the next visit.
				onDismiss: () => {
					pendingWidgetsToastId = null;
					try {
						sessionStorage.setItem(storageKey, '1');
					} catch {
						// catch-allow: storage can be disabled; dismissal is best-effort
					}
				}
			});
			lastPendingWidgetsKey = storageKey;
		});
	});
</script>

<svelte:head>
	{#if data.predictedNextPath}
		<link rel="prefetch" href={data.predictedNextPath} />
	{/if}
	<meta name="description" content={seoDescription} />
	<meta property="og:title" content={siteName} />
	<meta property="og:description" content={seoDescription} />
	<meta property="og:type" content="website" />
	<meta property="og:image" content="/SveltyCMS.png" />
	<meta property="og:image:width" content="1200" />
	<meta property="og:image:height" content="630" />
	<meta property="og:site_name" content={page.url.origin} />
	<meta name="twitter:card" content="summary_large_image" />
	<meta name="twitter:title" content={siteName} />
	<meta name="twitter:description" content={seoDescription} />
	<meta name="twitter:image" content="/SveltyCMS.png" />
	<meta property="twitter:domain" content={page.url.origin} />
	<meta property="twitter:url" content={page.url.href} />
	{#if theme.customCss}
		<svelte:element this={'style'}>
			{theme.customCss}
		</svelte:element>
	{/if}
</svelte:head>

<svelte:window
	onkeydown={(e) => {
		if (e.key === 'Escape') {
			if (screen.isMobile && ui.state.leftSidebar !== 'hidden') {
				ui.toggle('leftSidebar', 'hidden');
			}
			if (screen.isMobile && ui.state.rightSidebar !== 'hidden') {
				ui.toggle('rightSidebar', 'hidden');
			}
		}
	}}
/>

{#if loadError}
	<div class="flex h-screen w-screen items-center justify-center bg-error-500/10 dark:bg-error-900">
		<div class="text-center">
			<h1 class="text-2xl font-bold text-error-600 dark:text-error-400">
				{applayout_application_error()}
			</h1>
			<p class="mt-2 text-error-500 dark:text-error-500">{loadError.message}</p>
		</div>
	</div>
{:else}
	<div
		class="relative h-dvh w-full overflow-hidden"
		data-admin-theme={theme.themeName}
		data-density={theme.density}
		data-reduced-motion={theme.features.reducedMotion ? 'true' : 'false'}
		data-constrain-width={theme.features.constrainWidth ? 'true' : 'false'}
		style="
			--admin-spacing-scale: {theme.spacingScale};
			--admin-density: {theme.densityScale};
			--admin-radius-base: {theme.radiusBase};
			--admin-radius-card: {theme.radiusCard};
			--admin-radius-input: {theme.radiusInput};
			--admin-radius-button: {theme.radiusButton};
			--admin-sidebar-width: {theme.sidebarWidth};
			--admin-sidebar-compact-width: 120px;
			--admin-header-height: {theme.headerHeight};
			--admin-sticky-bar-height: {theme.stickyBarHeight};
		"
	>
		{#if ui.isCommandBarVisible}
			<svelte:boundary>
				{const { default: CommandPalette } = await loadCommandPalette()}
				<CommandPalette />
				{#snippet pending()}{/snippet}
			</svelte:boundary>
		{/if}

		<!-- One global picker: every tokenTarget / fields.svelte trigger writes to activeInput. -->
		{#if activeInput.current}
			<svelte:boundary>
				{const { default: TokenPicker } = await loadTokenPicker()}
				<TokenPicker />
				{#snippet pending()}{/snippet}
			</svelte:boundary>
		{/if}

		<div class="relative z-0 h-full overflow-hidden">
			<div class="flex h-dvh flex-col overflow-hidden">
				{#if ui.state.header !== 'hidden'}
					<header
						class="sticky top-0 z-10"
						style="height: var(--admin-header-height, 32px); min-height: 4px;"
					>
						<Slot name="global-toolbar" />
						<AdminZone zone="header" inline={true} />
						<AdminZone zone="toolbar" inline={true} />
					</header>
				{/if}

				<div class="flex min-h-0 flex-1 overflow-hidden">
					<!-- Desktop / tablet: inline sidebar (inside flex flow).
					     `max-md:hidden` matters for SSR: the server cannot know the
					     viewport, so it renders this branch for phones too. Hiding it in
					     CSS means hydration removes nothing that was ever painted. -->
					{#if !screen.isMobile && leftSidebarState !== 'hidden'}
						<aside
							data-testid="app-left-sidebar"
							class="max-md:hidden max-h-dvh shrink-0 border-e border-(--admin-border-default) bg-(--admin-bg-sidebar) text-center transition-[width] duration-300 ease-in-out overflow-visible {leftSidebarState ===
							'collapsed'
								? 'w-(--admin-sidebar-compact-width,120px)'
								: ui.leftSidebarTouched
									? 'w-(--admin-sidebar-width,240px)'
									: 'md:max-lg:w-(--admin-sidebar-compact-width,120px) lg:w-(--admin-sidebar-width,240px)'}"
							aria-label={applayout_left_sidebar_nav()}
						>
							<LeftSidebar />
						</aside>
					{/if}

					<!-- `overflow-x-clip` keeps wide author content (tables, embeds) from
					     painting underneath the end sidebar; vertical scroll stays owned
					     by each route so sticky bars are unaffected. -->
					<main class="relative z-0 flex w-full min-w-0 flex-1 flex-col overflow-x-clip min-h-0">
						{#if showPageHeader && ui.state.pageheader !== 'hidden'}
							<header class="sticky top-0 z-20 w-full shrink-0"><HeaderEdit /></header>
						{/if}

						{#if !pluginWorkspace.isOpen}
							{#key page.url.pathname}
								<div
									in:adminPage={{ duration: viewTransitionsEnabled ? 0 : 240, rise: 8 }}
									class="relative flex w-full min-w-0 flex-1 flex-col min-h-0 admin-content-column"
								>
									{@render children?.()}
								</div>
							{/key}
						{/if}

						<!-- Plugin workspaces (Smart Importer, Data Hub) render inside the content
						     column so the shell + sidebars stay available. The overlay is
						     `absolute inset-0` against this `relative` <main>. -->
						{#if pluginWorkspace.isOpen}
							<svelte:boundary>
								{const { default: PluginWorkspaceOverlay } = await loadPluginWorkspaceOverlay()}
								<PluginWorkspaceOverlay />
								{#snippet pending()}{/snippet}
							</svelte:boundary>
						{/if}

						<!-- Sticky action bar (only rendered when content exists) -->
						{#if
							!pluginWorkspace.isOpen && theme.features.stickyActionBar && ui.stickyActionContent
						}
							<div
								data-sticky-action-bar
								class="sticky bottom-0 z-20 w-full shrink-0 border-t border-(--admin-border-default) bg-(--admin-bg-card)/95 backdrop-blur-md"
								style="min-height: var(--admin-sticky-bar-height, 56px);"
								role="toolbar"
								aria-label={applayout_page_actions()}
								aria-live="polite"
							>
								<div
									class="flex items-center justify-end gap-2 px-3 sm:px-4 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom,0px))]"
								>
									{@render ui.stickyActionContent()}
								</div>
							</div>
						{/if}

						{#if !pluginWorkspace.isOpen && showPageFooter}
							<footer
								class="mt-auto w-full border-t border-(--admin-border-default) bg-(--admin-bg-sidebar) px-1 text-center"
							>
								<PageFooter />
							</footer>
						{/if}
					</main>

					<!-- Desktop: inline right sidebar (hidden below md for the same
					     SSR reason as the left aside; tablets never show it, matching
					     `updateFromContext`). -->
					{#if !screen.isMobile && rightSidebarState !== 'hidden'}
						<aside
							data-testid="app-right-sidebar"
							class="max-md:hidden max-h-dvh w-64 shrink-0 border-s border-(--admin-border-default) bg-(--admin-bg-sidebar) md:max-lg:hidden"
							aria-label={applayout_right_sidebar()}
						>
							<svelte:boundary>
								{const { default: RightSidebar } = await loadRightSidebar()}
								<RightSidebar />
								{#snippet pending()}
									<!-- Empty placeholder: the rail's fixed width keeps layout identical. -->
									<div class="h-full" aria-hidden="true"></div>
								{/snippet}
							</svelte:boundary>
						</aside>
					{/if}
				</div>

				<!-- Mobile: overlay sidebar drawer (outside flex flow via Portal) -->
				{#if screen.isMobile && ui.state.leftSidebar !== 'hidden'}
					<Portal>
						<!-- Backdrop -->
						<button
							type="button"
							class="fixed inset-0 z-40 bg-(--admin-bg-backdrop) backdrop-blur-xs"
							aria-label={applayout_close_left_sidebar()}
							transition:fade={{ duration: 150 }}
							onclick={() => ui.toggle('leftSidebar', 'hidden')}
						></button>
						<!-- Drawer -->
						<div
							class="fixed inset-s-0 top-0 z-50 flex h-dvh max-h-dvh flex-col overflow-visible border-e border-surface-500/30 bg-(--admin-bg-overlay) text-center shadow-lg transition-[width] duration-300 ease-in-out dark:border-surface-500/40"
							style="width: {ui.state.leftSidebar === 'full'
								? 'min(100vw, var(--admin-sidebar-width, 240px))'
								: 'var(--admin-sidebar-compact-width, 120px)'}"
							role="dialog"
							aria-modal="true"
							aria-label={applayout_left_sidebar_nav()}
							transition:adminSlide={{ distance: ui.state.leftSidebar === 'full' ? -240 : -120 }}
						>
							<LeftSidebar />
						</div>
					</Portal>
				{/if}

				<!-- Mobile: overlay right sidebar drawer (slides in from right) -->
				{#if screen.isMobile && ui.state.rightSidebar !== 'hidden'}
					<Portal>
						<!-- Backdrop -->
						<button
							type="button"
							class="fixed inset-0 z-40 bg-(--admin-bg-backdrop) backdrop-blur-xs"
							aria-label={applayout_close_right_sidebar()}
							transition:fade={{ duration: 150 }}
							onclick={() => ui.toggle('rightSidebar', 'hidden')}
						></button>
						<!-- Drawer -->
						<div
							class="fixed inset-e-0 top-0 z-50 flex h-dvh max-h-dvh w-[min(100vw,var(--admin-sidebar-width,240px))] flex-col overflow-visible border-s border-(--admin-border-default) bg-(--admin-bg-overlay) shadow-lg"
							role="dialog"
							aria-modal="true"
							aria-label={applayout_right_sidebar()}
							transition:adminSlide={{ distance: 240 }}
						>
							<svelte:boundary>
								{const { default: RightSidebar } = await loadRightSidebar()}
								<RightSidebar />
								{#snippet pending()}
									<div class="h-full" aria-hidden="true"></div>
								{/snippet}
							</svelte:boundary>
						</div>
					</Portal>
				{/if}

				{#if ui.state.footer !== 'hidden'}
					<footer style="min-height: var(--admin-header-height, 24px);">
						<Slot name="global-footer" />
						<AdminZone zone="footer" inline={true} />
					</footer>
				{/if}
			</div>
		</div>

		{#if screen.isMobile}
			<Portal>
				<svelte:boundary>
					{const { default: FloatingNav } = await loadFloatingNav()}
					<FloatingNav />
					{#snippet pending()}{/snippet}
				</svelte:boundary>
			</Portal>
		{/if}
		<BackToTop />
	</div>
{/if}
