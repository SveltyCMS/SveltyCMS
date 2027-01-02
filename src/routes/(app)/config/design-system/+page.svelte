<!--
@file src/routes/(app)/config/design-system/+page.svelte
@component
**Design System — Multi-Theme Management + Live Preview**

Manage multiple named admin themes. Create, switch, clone, and delete themes. Each theme stores its own
density, variant, features, and custom CSS.

Tabs: Themes & Catalog (default for admins), Theme Customizer, Live Preview, My Overrides.
The customizer merges the former Palette & Import / Layout & Density / Visual Style / Features / Advanced
tabs, so every workspace setting has exactly one home. Legacy deep links (`?tab=presets|layout|style|features|advanced`)
still resolve, to the customizer.
Deep links: /config/design-system?tab=themes|customizer|preview|overrides

### Features:
- Multi-theme management (create, activate, clone, delete)
- Palette studio (seed colors → expanded scales → runtime CSS)
- Live theme preview via Svelte 5 $state (instant re-render)
- Live Preview playground (native component catalog)
- Theme JSON import (shorthand palette / CSS exports)
- Custom CSS injection with sanitization
- Density presets (compact / cozy / spacious)
- Card variant switching (flat / bordered / elevated)
- Per-user My Overrides (all authenticated users)
- Export / Import theme JSON
- Reset to defaults
-->

<script lang="ts">
	import Badge from '@components/ui/badge.svelte';
	import Button from '@components/ui/button.svelte';
	import Input from '@components/ui/input.svelte';
	import AdminPageShell from '@components/admin-page-shell.svelte';
	import AdminCard from '@components/admin-card.svelte';
	import Select from '@components/ui/select.svelte';
	import AdminSaveBar from '@components/ui/admin-save-bar.svelte';
	import Textarea from '@components/ui/textarea.svelte';
	import Toggle from '@components/ui/toggle.svelte';
	import Tooltip from '@components/ui/tooltip.svelte';
	import HelpIcon from '@components/ui/help-icon.svelte';
	import { TAB_STRIP, tabTrigger } from '@components/ui/tabs/chrome';
	import {
		theme_active,
		theme_activate,
		theme_advanced,
		theme_apply_instant,
		theme_bordered,
		theme_bordered_desc,
		theme_branded_login,
		theme_branded_login_desc,
		theme_browse_from,
		theme_catalog_source,
		theme_clear_overrides,
		theme_clone_aria,
		theme_collapsible_sidebar,
		theme_collapsible_sidebar_desc,
		theme_collections_position,
		theme_collections_position_desc,
		theme_compact_aria,
		theme_compact_pro,
		theme_compact_pro_desc,
		theme_cozy_aria,
		theme_cozy_default,
		theme_cozy_default_desc,
		theme_create,
		theme_create_heading,
		theme_create_intro,
		theme_css_hint,
		theme_danger_zone,
		theme_default,
		theme_discard,
		theme_elevated,
		theme_elevated_desc,
		theme_export_import,
		theme_export_intro,
		theme_export_json,
		theme_flat,
		theme_flat_desc,
		theme_high_contrast,
		theme_high_contrast_desc,
		theme_header,
		theme_import_json,
		theme_import_intro,
		theme_import_theme,
		theme_installed,
		theme_installed_themes,
		theme_install,
		theme_intro,
		theme_layout_locked,
		theme_layout_presets,
		theme_layout_density,
		theme_loading_marketplace,
		theme_loading_themes,
		theme_lock_overrides,
		theme_lock_overrides_desc,
		theme_marketplace,
		theme_marketplace_url,
		theme_my_layout,
		theme_my_layout_desc,
		theme_my_overrides,
		theme_new_name_aria,
		theme_new_name_placeholder,
		theme_no_marketplace,
		theme_open_preview,
		theme_preview_rest,
		theme_preview_aria,
		theme_presets,
		theme_presets_intro,
		theme_reduced_motion,
		theme_reduced_motion_desc,
		theme_constrain_width,
		theme_constrain_width_desc,
		theme_reset_defaults,
		theme_reset_intro,
		theme_save_preferences,
		theme_save_theme,
		theme_show_local,
		theme_sidebar,
		theme_spacious_aria,
		theme_spacious_writer,
		theme_spacious_writer_desc,
		theme_sticky_bar,
		theme_sticky_bar_desc,
		theme_title,
		theme_total_plural,
		theme_total_singular,
		theme_unsaved,
		theme_use_current,
		theme_visual_style,
		theme_features
	} from '@src/paraglide/messages';
	// Live Preview + Palette Studio live on inactive tabs (default is Themes /
	// Overrides) — lazy-load and warm on tab hover/focus.
	import { memoizeLazyLoader } from '@utils/lazy-module';
	const loadDesignSystemPreview = memoizeLazyLoader(() => import('./design-system-preview.svelte'));
	const loadPaletteStudio = memoizeLazyLoader(() => import('./palette-studio.svelte'));
	function preloadAppearanceTab(id: string) {
		if (id === 'preview') void loadDesignSystemPreview();
		else if (id === 'customizer') void loadPaletteStudio();
	}
	import { adminFade } from '@utils/admin-transitions';
	import { toast } from '@src/stores/toast.svelte.ts';
	import type { StoredAdminTheme, ThemeSummary } from '@src/services/core/admin-theme-service';
	import type { MarketplaceItem } from '@src/services/core/marketplace-service';
	import {
		isPreferenceLocked,
		type AdminLockedSettings,
		type UserThemePreferences
	} from '@utils/theme-merge';
	import { getThemeContext, type AdminTheme } from '@components/ui/theme-context.svelte';
	import { userThemePrefs } from '@src/stores/theme-store.svelte';
	import { ui } from '@src/stores/ui-store.svelte.ts';
	import {
		USER_LAYOUT_PREF_KEYS,
		applyLayoutPrefsToUiState,
		getLayoutPrefLabel,
		uiStateToLayoutPrefs,
		type LayoutPrefKey
	} from '@utils/layout-state-prefs';
	import { untrack, onMount } from 'svelte';
	import { goto, invalidate } from '$app/navigation';
	import { showConfirm } from '@utils/modal.svelte';
	import { page } from '$app/state';
	import { browser } from '$app/env';
	import {
		listThemes as apiListThemes,
		listMarketplaceThemes as apiListMarketplaceThemes,
		installMarketplaceTheme as apiInstallMarketplaceTheme,
		activateTheme as apiActivateTheme,
		createTheme as apiCreateTheme,
		cloneTheme as apiCloneTheme,
		deleteTheme as apiDeleteTheme,
		saveAdminTheme as apiSaveAdminTheme,
		resetAdminTheme as apiResetAdminTheme,
		importThemePreset as apiImportThemePreset,
		updateUserThemePrefs as apiUpdateUserThemePrefs
	} from '@utils/appearance-api';
	import { nowISODateString } from '@utils/date';

	const layoutVisibilityOptions = [
		{ value: '', label: 'Use theme default' },
		{ value: 'full', label: 'Visible' },
		{ value: 'hidden', label: 'Hidden' }
	];

	/**
	 * Field help rendered behind the `?` trigger next to a label. These are the
	 * answers to the questions the old eight-tab layout never answered: what a
	 * density actually changes, what "flat" removes, what a shell region is, and
	 * what "lock" means for the people in this workspace.
	 */
	const HELP = {
		density:
			'Sets row height, sidebar width and control padding. Compact fits more rows, cozy is the balanced default, spacious is for long-form writing.',
		cardStyle:
			'How surfaces are drawn: flat removes borders and shadows, bordered keeps a hairline, elevated adds a soft shadow.',
		reducedMotion:
			'Disables page and modal animations for your account. The operating-system reduced-motion setting is always honoured too.',
		highContrast: 'Raises text and border contrast across the admin for your account.',
		layoutRegion:
			'Overrides whether this shell region is rendered for you. "Use theme default" follows the workspace theme.',
		useCurrentLayout:
			'Copies the sidebars and shell regions that are open right now into your personal defaults.',
		adminDensity:
			'Sets the workspace-wide density every user starts from, unless they override it or you lock this setting.',
		cardVariant:
			'Sets the workspace-wide card style every user starts from, unless they override it or you lock this setting.',
		collectionsPosition:
			'Where the collections navigation sits in the shell: left sidebar, right sidebar, or both.',
		customCss:
			'Appended after the theme stylesheet inside the admin shell. Rejected if it contains script, @import, or a url() pointing off-origin.',
		importJson:
			"Accepts a theme export or a shorthand palette. A palette is merged into the active theme's custom CSS block.",
		lock: 'Prevents users from overriding this setting; the workspace value becomes mandatory for everyone.'
	} as const;

	let { data } = $props();
	const loadedTheme = $derived(data.adminTheme as StoredAdminTheme | null);
	const isAdmin = $derived((data as any).isAdmin === true);

	// ── Per-user theme overrides ──
	const userPrefs = $derived(
		(data as any).user?.preferences?.theme as Record<string, any> | undefined
	);
	const LOCAL_PREFS_KEY = 'sveltycms:theme-prefs';

	function readLocalThemePrefs(): Record<string, any> | undefined {
		if (!browser) return undefined;
		try {
			const raw = localStorage.getItem(LOCAL_PREFS_KEY);
			return raw ? JSON.parse(raw) : undefined;
		} catch {
			return undefined;
		}
	}
	let myDensity = $state<string>(untrack(() => userPrefs?.density || ''));
	let myVariant = $state<string>(untrack(() => userPrefs?.variant || ''));
	let myReducedMotion = $state(untrack(() => userPrefs?.reducedMotion ?? false));
	let myHighContrast = $state(untrack(() => userPrefs?.highContrast ?? false));

	function readLayoutPref(key: LayoutPrefKey): string {
		return userPrefs?.layoutState?.[key] ?? '';
	}

	let myLayoutPrefs = $state<Record<LayoutPrefKey, string>>(
		untrack(() => ({
			leftSidebar: readLayoutPref('leftSidebar'),
			rightSidebar: readLayoutPref('rightSidebar'),
			pageheader: readLayoutPref('pageheader'),
			pagefooter: readLayoutPref('pagefooter'),
			header: readLayoutPref('header'),
			footer: readLayoutPref('footer')
		}))
	);

	$effect(() => {
		if (userPrefs) {
			// Read-only dependency: the effect must re-run when *server* prefs change, never when
			// the local form state changes. Without `untrack` the writes below re-trigger the
			// effect through the reads above, so every local edit was instantly reverted to the
			// persisted value and then saved back — the select could never be changed once a
			// preference existed (E2E `design-system.spec.ts:68`, 2026-09-27).
			untrack(() => {
				if (userPrefs.density !== undefined && myDensity !== userPrefs.density) {
					myDensity = userPrefs.density || '';
				}
				if (userPrefs.variant !== undefined && myVariant !== userPrefs.variant) {
					myVariant = userPrefs.variant || '';
				}
				if (userPrefs.reducedMotion !== undefined && myReducedMotion !== userPrefs.reducedMotion) {
					myReducedMotion = userPrefs.reducedMotion ?? false;
				}
				if (userPrefs.highContrast !== undefined && myHighContrast !== userPrefs.highContrast) {
					myHighContrast = userPrefs.highContrast ?? false;
				}
			});
		}
	});

	const layoutLocked = $derived(isPreferenceLocked(loadedTheme?.lockedSettings, 'layoutState'));

	function buildLayoutPrefsForSave(): NonNullable<UserThemePreferences['layoutState']> {
		const layout: NonNullable<UserThemePreferences['layoutState']> = {};
		for (const key of USER_LAYOUT_PREF_KEYS) {
			const val = myLayoutPrefs[key];
			if (val === 'full' || val === 'hidden') layout[key] = val;
		}
		return layout;
	}

	function buildMyThemePrefs(): UserThemePreferences {
		const prefs: UserThemePreferences = {
			reducedMotion: myReducedMotion,
			highContrast: myHighContrast
		};
		if (myDensity) prefs.density = myDensity as UserThemePreferences['density'];
		if (myVariant) prefs.variant = myVariant as UserThemePreferences['variant'];
		if (!layoutLocked) prefs.layoutState = buildLayoutPrefsForSave();
		return prefs;
	}

	function captureCurrentLayout() {
		const snap = uiStateToLayoutPrefs(ui.state);
		for (const key of USER_LAYOUT_PREF_KEYS) {
			myLayoutPrefs[key] = snap[key] ?? '';
		}
		toast.success('Captured your current panel layout.');
	}

	async function saveMyOverrides() {
		try {
			const themePrefs = buildMyThemePrefs();
			const res = await apiUpdateUserThemePrefs({ ...themePrefs });
			if (!res.success) throw new Error(res.message || 'Save failed');

			// Toast immediately after the successful PUT — never race the reactive
			// side effects below (store apply, layout re-render, invalidate).
			toast.success('Preferences applied across the admin panel.');

			if (browser) localStorage.setItem(LOCAL_PREFS_KEY, JSON.stringify(themePrefs));
			userThemePrefs.apply(themePrefs);
			if (!layoutLocked && themePrefs.layoutState) {
				applyLayoutPrefsToUiState(themePrefs.layoutState, ui.state);
			}
			// Server data re-sync — fire-and-forget (never awaited) so it can't
			// delay or clobber the toast. The layout reads live prefs from the
			// `userThemePrefs` store, which `apply()` above already updated.
			invalidate('app:user-prefs');
		} catch (e: unknown) {
			toast.error(e instanceof Error ? e.message : String(e));
		}
	}

	async function clearMyOverrides() {
		try {
			await apiUpdateUserThemePrefs({});
			// Toast immediately — same rationale as in saveMyOverrides.
			toast.success('Overrides cleared — using active theme defaults.');
			myDensity = '';
			myVariant = '';
			myReducedMotion = false;
			myHighContrast = false;
			for (const key of USER_LAYOUT_PREF_KEYS) {
				myLayoutPrefs[key] = '';
			}
			if (browser) localStorage.removeItem(LOCAL_PREFS_KEY);
			userThemePrefs.apply({ reducedMotion: false, highContrast: false, layoutState: {} });
			invalidate('app:user-prefs');
		} catch (e: unknown) {
			toast.error(e instanceof Error ? e.message : String(e));
		}
	}

	// ── Live theme context (for preview) ──
	const liveTheme = getThemeContext() as AdminTheme | undefined;

	// ── Theme list management ──
	let themes = $state<ThemeSummary[]>(untrack(() => data.themes ?? []));
	let loadingThemes = $state(false);
	let newThemeName = $state('');
	/** Inline form errors (AUD-073) — toasts alone left the fields unmarked. */
	let themeNameError = $state('');
	let importJsonError = $state('');
	let cloneName = $state('');

	async function loadThemes() {
		loadingThemes = true;
		try {
			themes = await apiListThemes();
		} catch {
			/* ignore */
		}
		loadingThemes = false;
	}

	let marketplaceThemes = $state<MarketplaceItem[]>([]);
	let marketplaceSource = $state<'remote' | 'local' | 'mixed'>('local');
	let loadingMarketplace = $state(false);

	async function loadMarketplaceThemes() {
		if (!isAdmin) return;
		loadingMarketplace = true;
		try {
			const result = await apiListMarketplaceThemes();
			marketplaceThemes = result.items;
			marketplaceSource = result.source;
		} catch {
			/* ignore */
		} finally {
			loadingMarketplace = false;
		}
	}

	async function installMarketplaceTheme(itemId: string) {
		saving = true;
		try {
			const res = await apiInstallMarketplaceTheme(itemId);
			if (!res.success) throw new Error(res.message || res.error || 'Install failed');
			toast.success('Theme installed from marketplace');
			await loadThemes();
			await loadMarketplaceThemes();
		} catch (e: unknown) {
			toast.error(e instanceof Error ? e.message : String(e));
		} finally {
			saving = false;
		}
	}

	onMount(() => {
		const localPrefs = readLocalThemePrefs();
		if (localPrefs) {
			if (localPrefs.density && !myDensity) myDensity = localPrefs.density;
			if (localPrefs.variant && !myVariant) myVariant = localPrefs.variant;
			if (localPrefs.reducedMotion !== undefined && !myReducedMotion)
				myReducedMotion = localPrefs.reducedMotion;
			if (localPrefs.highContrast !== undefined && !myHighContrast)
				myHighContrast = localPrefs.highContrast;
			for (const key of USER_LAYOUT_PREF_KEYS) {
				if (localPrefs.layoutState?.[key] && !myLayoutPrefs[key]) {
					myLayoutPrefs[key] = localPrefs.layoutState[key];
				}
			}
			userThemePrefs.apply(localPrefs as UserThemePreferences);
		}
		activeTab = resolveTabFromUrl(isAdmin);
		if (isAdmin) {
			void loadMarketplaceThemes();
		}
		if (activeTab === 'overrides') {
			// Scroll target for /user deep link
			document
				.getElementById('my-overrides')
				?.scrollIntoView({ behavior: 'smooth', block: 'start' });
		}
	});

	function activeTheme(): ThemeSummary | undefined {
		return themes.find((t) => t.isActive) || themes[0];
	}

	// ── Tab state (deep-linkable via ?tab=) ──
	//
	// Four tabs, in the order the work actually happens: pick/install a theme,
	// customize the active one, inspect it, then — last and clearly labelled —
	// personal overrides. `themes` is the admin landing tab and the first tab in
	// the strip; having it default *and* third was the source of the confusion
	// this page used to cause.
	type AppearanceTabId = 'themes' | 'customizer' | 'preview' | 'overrides';

	const ALL_TABS: { id: AppearanceTabId; label: string; icon: string; adminOnly?: boolean }[] = [
		{ id: 'themes', label: 'Themes & Catalog', icon: 'mdi:theme-light-dark', adminOnly: true },
		{ id: 'customizer', label: 'Theme Customizer', icon: 'mdi:palette-swatch', adminOnly: true },
		{ id: 'preview', label: 'Live Preview', icon: 'mdi:compass-outline' },
		{ id: 'overrides', label: 'My Overrides', icon: 'mdi:account-edit' }
	];

	/** Old per-section deep links open the merged customizer instead of 404ing to overrides. */
	const LEGACY_TAB_ALIASES: Record<string, AppearanceTabId> = {
		presets: 'customizer',
		layout: 'customizer',
		style: 'customizer',
		features: 'customizer',
		advanced: 'customizer'
	};

	const VALID_TABS = new Set(ALL_TABS.map((t) => t.id));

	function resolveTabFromUrl(isAdminUser: boolean): AppearanceTabId {
		const raw = page.url.searchParams.get('tab');
		if (raw) {
			const alias = LEGACY_TAB_ALIASES[raw];
			if (alias) return isAdminUser ? alias : 'overrides';
			if (VALID_TABS.has(raw as AppearanceTabId)) {
				const meta = ALL_TABS.find((t) => t.id === raw);
				if (meta?.adminOnly && !isAdminUser) return 'overrides';
				return raw as AppearanceTabId;
			}
		}
		return isAdminUser ? 'themes' : 'overrides';
	}

	let activeTab = $state<AppearanceTabId>(
		untrack(() => resolveTabFromUrl(Boolean((data as { isAdmin?: boolean }).isAdmin)))
	);

	// Last tab value observed in the URL. The effect must only react to a real
	// URL change: reading `activeTab` reactively made every programmatic switch
	// (tab click, arrow key) re-run it, see the still-old URL and revert the tab.
	let lastSyncedUrlTab: AppearanceTabId | null = null;

	$effect(() => {
		const tabFromUrl = resolveTabFromUrl(isAdmin);
		if (tabFromUrl === lastSyncedUrlTab) return;
		lastSyncedUrlTab = tabFromUrl;
		if (tabFromUrl !== untrack(() => activeTab)) {
			activeTab = tabFromUrl;
		}
	});

	const visibleTabs = $derived(ALL_TABS.filter((t) => !t.adminOnly || isAdmin));
	const visibleTabOptions = $derived(visibleTabs.map((t) => ({ value: t.id, label: t.label })));

	function setActiveTab(id: AppearanceTabId) {
		activeTab = id;
		if (!browser) return;
		const url = new URL(page.url.href);
		url.searchParams.set('tab', id);
		void goto(`${url.pathname}?${url.searchParams.toString()}`, {
			replace: true,
			reset: false
		});
	}

	/** WAI-ARIA tabs keyboard model: arrows move + activate, Home/End jump. */
	function onTabKeydown(event: KeyboardEvent) {
		const isForward = event.key === 'ArrowRight' || event.key === 'ArrowDown';
		const isBackward = event.key === 'ArrowLeft' || event.key === 'ArrowUp';
		if (!isForward && !isBackward && event.key !== 'Home' && event.key !== 'End') return;

		event.preventDefault();
		const index = visibleTabs.findIndex((tab) => tab.id === activeTab);
		const nextIndex =
			event.key === 'Home'
				? 0
				: event.key === 'End'
					? visibleTabs.length - 1
					: (index + (isForward ? 1 : -1) + visibleTabs.length) % visibleTabs.length;
		const next = visibleTabs[nextIndex];
		if (!next) return;

		setActiveTab(next.id);
		requestAnimationFrame(() => {
			document
				.querySelector<HTMLElement>(`[data-testid="appearance-tab-${CSS.escape(next.id)}"]`)
				?.focus();
		});
	}

	// ── Form state (synced with live theme for preview) ──
	let density = $state<'compact' | 'cozy' | 'spacious'>(
		untrack(() => loadedTheme?.density || liveTheme?.density || 'cozy')
	);
	let variant = $state<'flat' | 'bordered' | 'elevated'>(
		untrack(() => loadedTheme?.variant || liveTheme?.variant || 'bordered')
	);

	let stickyActionBar = $state(untrack(() => loadedTheme?.features?.stickyActionBar ?? false));
	let collapsibleSidebar = $state(
		untrack(() => loadedTheme?.features?.collapsibleSidebar ?? false)
	);
	let brandedLogin = $state(untrack(() => loadedTheme?.features?.brandedLogin ?? false));
	let highContrastMode = $state(untrack(() => loadedTheme?.features?.highContrastMode ?? false));
	let reducedMotion = $state(untrack(() => loadedTheme?.features?.reducedMotion ?? false));
	let constrainWidth = $state(untrack(() => loadedTheme?.features?.constrainWidth ?? false));
	let collectionsLayout = $state<'left' | 'right' | 'both'>(
		untrack(() => (loadedTheme?.features?.layoutRegions?.collections as any) || 'left')
	);

	let customCss = $state(untrack(() => loadedTheme?.customCss || ''));
	let lockDensity = $state(untrack(() => loadedTheme?.lockedSettings?.density ?? false));
	let lockVariant = $state(untrack(() => loadedTheme?.lockedSettings?.variant ?? false));
	let lockReducedMotion = $state(
		untrack(() => loadedTheme?.lockedSettings?.reducedMotion ?? false)
	);
	let lockHighContrast = $state(untrack(() => loadedTheme?.lockedSettings?.highContrast ?? false));
	let lockLayoutState = $state(untrack(() => loadedTheme?.lockedSettings?.layoutState ?? false));
	let importPresetJson = $state('');

	const lockedSettings = $derived({
		density: lockDensity,
		variant: lockVariant,
		reducedMotion: lockReducedMotion,
		highContrast: lockHighContrast,
		layoutState: lockLayoutState
	} satisfies AdminLockedSettings);

	let saving = $state(false);
	let saveThemeError = $state<string | null>(null);
	const LEAVE_THEME_MESSAGE = 'You have unsaved theme changes. Leave this page anyway?';

	// ── Draft tracking ──
	// The form edits a *draft* of the persisted theme. `savedDraft` is the snapshot the
	// server currently holds, so `hasChanges` can be derived by comparison: a freshly
	// loaded form is clean, and Discard restores both the controls and the shared
	// live-preview theme instead of only hiding the warning.
	type ThemeDraft = {
		density: 'compact' | 'cozy' | 'spacious';
		variant: 'flat' | 'bordered' | 'elevated';
		stickyActionBar: boolean;
		collapsibleSidebar: boolean;
		brandedLogin: boolean;
		highContrastMode: boolean;
		reducedMotion: boolean;
		constrainWidth: boolean;
		collectionsLayout: 'left' | 'right' | 'both';
		customCss: string;
		lockDensity: boolean;
		lockVariant: boolean;
		lockReducedMotion: boolean;
		lockHighContrast: boolean;
		lockLayoutState: boolean;
	};

	const DRAFT_KEYS: (keyof ThemeDraft)[] = [
		'density',
		'variant',
		'stickyActionBar',
		'collapsibleSidebar',
		'brandedLogin',
		'highContrastMode',
		'reducedMotion',
		'constrainWidth',
		'collectionsLayout',
		'customCss',
		'lockDensity',
		'lockVariant',
		'lockReducedMotion',
		'lockHighContrast',
		'lockLayoutState'
	];

	function captureDraft(): ThemeDraft {
		return {
			density,
			variant,
			stickyActionBar,
			collapsibleSidebar,
			brandedLogin,
			highContrastMode,
			reducedMotion,
			constrainWidth,
			collectionsLayout,
			customCss,
			lockDensity,
			lockVariant,
			lockReducedMotion,
			lockHighContrast,
			lockLayoutState
		};
	}

	function sameDraft(a: ThemeDraft, b: ThemeDraft): boolean {
		return DRAFT_KEYS.every((key) => a[key] === b[key]);
	}

	let savedDraft = $state<ThemeDraft>(untrack(captureDraft));
	const draft = $derived(captureDraft());
	const hasChanges = $derived(!sameDraft(draft, savedDraft));

	// Push a draft into the shared theme context so the live preview (and every
	// `AdminCard` reading the context) reflects it immediately.
	function applyDraftToLiveTheme(next: ThemeDraft) {
		if (!liveTheme) return;
		liveTheme.density = next.density;
		liveTheme.variant = next.variant;
		liveTheme.features = {
			stickyActionBar: next.stickyActionBar,
			collapsibleSidebar: next.collapsibleSidebar,
			brandedLogin: next.brandedLogin,
			highContrastMode: next.highContrastMode,
			reducedMotion: next.reducedMotion,
			constrainWidth: next.constrainWidth,
			layoutRegions: { collections: next.collectionsLayout, mediaGalleries: 'left' }
		};
		liveTheme.customCss = next.customCss || undefined;
	}

	function restoreDraft(target: ThemeDraft) {
		density = target.density;
		variant = target.variant;
		stickyActionBar = target.stickyActionBar;
		collapsibleSidebar = target.collapsibleSidebar;
		brandedLogin = target.brandedLogin;
		highContrastMode = target.highContrastMode;
		reducedMotion = target.reducedMotion;
		constrainWidth = target.constrainWidth;
		collectionsLayout = target.collectionsLayout;
		customCss = target.customCss;
		lockDensity = target.lockDensity;
		lockVariant = target.lockVariant;
		lockReducedMotion = target.lockReducedMotion;
		lockHighContrast = target.lockHighContrast;
		lockLayoutState = target.lockLayoutState;
		applyDraftToLiveTheme(target);
	}

	// ── Live preview ──
	$effect(() => {
		applyDraftToLiveTheme(draft);
	});

	function discardChanges() {
		saveThemeError = null;
		restoreDraft(savedDraft);
	}

	// ── Options ──
	const densityOptions = [
		{ value: 'compact', label: 'Compact — Data-heavy views' },
		{ value: 'cozy', label: 'Cozy — Standard editing (default)' },
		{ value: 'spacious', label: 'Spacious — Distraction-free writing' }
	];

	const variantOptions = [
		{ value: 'flat', label: 'Flat — No borders or shadows' },
		{ value: 'bordered', label: 'Bordered — Subtle borders (default)' },
		{ value: 'elevated', label: 'Elevated — Prominent card shadows' }
	];

	const collectionsLayoutOptions = [
		{ value: 'left', label: 'Left Sidebar (default)' },
		{ value: 'right', label: 'Right Sidebar' },
		{ value: 'both', label: 'Both Sidebars' }
	];

	// ── Theme CRUD (appearance-api → fetchApi CSRF) ──
	async function handleActivate(id: string) {
		try {
			const result = await apiActivateTheme(id);
			if (!result.success || !result.data) throw new Error(result.message || 'Activation failed');
			const a = result.data as StoredAdminTheme;
			if (a.density) density = a.density;
			if (a.variant) variant = a.variant;
			if (a.features) {
				stickyActionBar = a.features.stickyActionBar;
				collapsibleSidebar = a.features.collapsibleSidebar;
				brandedLogin = a.features.brandedLogin;
				highContrastMode = a.features.highContrastMode;
				reducedMotion = a.features.reducedMotion;
				constrainWidth = a.features.constrainWidth ?? false;
				if (a.features.layoutRegions?.collections) {
					collectionsLayout = a.features.layoutRegions.collections as any;
				}
			}
			if (a.customCss) customCss = a.customCss;
			// The activated theme is now the persisted baseline — no dirty state.
			saveThemeError = null;
			savedDraft = captureDraft();
			await loadThemes();
			toast.success(`Activated "${a.name}"`);
		} catch (e: unknown) {
			toast.error(e instanceof Error ? e.message : String(e));
		}
	}

	async function handleCreate() {
		const n = newThemeName.trim();
		if (!n) {
			themeNameError = 'Enter a theme name';
			return;
		}
		themeNameError = '';
		try {
			const res = await apiCreateTheme({
				name: n,
				settings: {
					density,
					variant,
					features: {
						stickyActionBar,
						collapsibleSidebar,
						brandedLogin,
						highContrastMode,
						reducedMotion,
						constrainWidth,
						layoutRegions: { collections: collectionsLayout, mediaGalleries: 'left' }
					},
					customCss: customCss || undefined
				}
			});
			if (!res.success) throw new Error(res.message || 'Creation failed');
			newThemeName = '';
			await loadThemes();
			toast.success(`"${n}" created`);
		} catch (e: unknown) {
			toast.error(e instanceof Error ? e.message : String(e));
		}
	}

	async function handleClone(id: string) {
		const src = themes.find((t) => t.id === id);
		const n = cloneName.trim() || `Copy of ${src?.name || 'theme'}`;
		try {
			const res = await apiCloneTheme(id, n);
			if (!res.success) throw new Error(res.message || 'Clone failed');
			cloneName = '';
			await loadThemes();
			toast.success(`"${n}" cloned`);
		} catch (e: unknown) {
			toast.error(e instanceof Error ? e.message : String(e));
		}
	}

	async function handleDelete(id: string) {
		const t = themes.find((x) => x.id === id);
		const confirmed = await showConfirm({
			title: 'Delete Theme',
			body: `Delete "${t?.name}" permanently?`,
			confirmText: 'Delete',
			theme: { variant: 'filled', color: 'error' }
		});
		if (!confirmed) return;
		try {
			const res = await apiDeleteTheme(id);
			if (!res.success) throw new Error(res.message || res.error || 'Delete failed');
			await loadThemes();
			toast.success('Theme deleted');
		} catch (e: unknown) {
			toast.error(e instanceof Error ? e.message : String(e));
		}
	}

	// ── Save / Reset / Import / Export ──
	async function saveTheme() {
		saving = true;
		saveThemeError = null;
		try {
			const payload: Partial<StoredAdminTheme> = {
				density,
				variant,
				features: {
					stickyActionBar,
					collapsibleSidebar,
					brandedLogin,
					highContrastMode,
					reducedMotion,
					constrainWidth,
					layoutRegions: { collections: collectionsLayout, mediaGalleries: 'left' }
				},
				customCss: customCss || undefined,
				lockedSettings
			};
			const res = await apiSaveAdminTheme(payload);
			if (!res.success) throw new Error(res.message || 'Save failed');
			toast.success('Theme saved');
			savedDraft = captureDraft();
		} catch (e: unknown) {
			const message = e instanceof Error ? e.message : String(e);
			saveThemeError = message;
			toast.error(message);
		} finally {
			saving = false;
		}
	}

	async function resetToDefaults() {
		const confirmed = await showConfirm({
			title: theme_reset_defaults(),
			body: 'Reset to defaults?',
			confirmText: theme_reset_defaults(),
			theme: { variant: 'filled', color: 'warning' }
		});
		if (!confirmed) return;
		try {
			await apiResetAdminTheme();
			density = 'cozy';
			variant = 'bordered';
			stickyActionBar =
				collapsibleSidebar =
				brandedLogin =
				highContrastMode =
				reducedMotion =
				constrainWidth =
					false;
			collectionsLayout = 'left';
			customCss = '';
			saveThemeError = null;
			savedDraft = captureDraft();
			toast.success('Reset to defaults');
		} catch (e: unknown) {
			toast.error(e instanceof Error ? e.message : String(e));
		}
	}

	async function importPreset() {
		if (!importPresetJson.trim()) {
			importJsonError = 'Paste a theme JSON object first';
			return;
		}
		importJsonError = '';
		saving = true;
		try {
			const body = await apiImportThemePreset(importPresetJson.trim());
			if (!body.success || !body.data) {
				throw new Error(body.message || body.error || 'Import failed');
			}
			const imported = body.data as StoredAdminTheme;
			const warnings = (body.warnings ?? []) as Array<{
				pair: string;
				ratio: number;
				required: number;
			}>;
			if (imported.density) density = imported.density;
			if (imported.variant) variant = imported.variant;
			if (imported.features) {
				stickyActionBar = imported.features.stickyActionBar;
				collapsibleSidebar = imported.features.collapsibleSidebar;
				brandedLogin = imported.features.brandedLogin;
				highContrastMode = imported.features.highContrastMode;
				reducedMotion = imported.features.reducedMotion;
				constrainWidth = imported.features.constrainWidth ?? false;
			}
			if (imported.customCss) customCss = imported.customCss;
			importPresetJson = '';
			saveThemeError = null;
			// Preset import persists directly to the server — promote the imported state to the saved baseline.
			savedDraft = captureDraft();
			if (warnings.length > 0) {
				const summary = warnings
					.slice(0, 2)
					.map((w) => `${w.pair} (${w.ratio}:1, needs ${w.required}:1)`)
					.join('; ');
				toast.warning(`Imported with ${warnings.length} contrast warning(s): ${summary}`);
			} else {
				toast.success('Preset imported');
			}
		} catch (e: unknown) {
			importJsonError = e instanceof Error ? e.message : String(e);
		} finally {
			saving = false;
		}
	}

	function exportTheme() {
		const blob = new Blob(
			[
				JSON.stringify(
					{
						density,
						variant,
						accentMode: 'default',
						features: {
							stickyActionBar,
							collapsibleSidebar,
							brandedLogin,
							highContrastMode,
							reducedMotion,
							constrainWidth
						},
						customCss: customCss || undefined
					},
					null,
					2
				)
			],
			{ type: 'application/json' }
		);
		const a = document.createElement('a');
		a.href = URL.createObjectURL(blob);
		a.download = `sveltycms-theme-${nowISODateString().slice(0, 10)}.json`;
		a.click();
		toast.success('Exported');
	}
</script>

<!-- One `?` trigger per field, never the whole label wrapped: the tooltip must not
     swallow the control's click, and the label text stays the accessible name. -->
{#snippet fieldLabel(text: string, help: string)}
	<span class="inline-flex items-center gap-1.5">
		<span>{text}</span>
		<Tooltip title={help} class="max-w-xs leading-snug">
			<HelpIcon ariaLabel="Help for {text}" tabindex={0} />
		</Tooltip>
	</span>
{/snippet}

<AdminPageShell
	title={theme_title()}
	icon="mdi:compass-outline"
	showBackButton={true}
	backUrl="/config"
	fullHeight={true}
	flushContent={true}
	titleCompact={true}
>
	<div class="flex min-h-0 flex-1 flex-col -mt-1 sm:mt-0">
		<div class="shrink-0 space-y-2">
			<!-- Active theme badge -->
			{#if !loadingThemes}
				{const current = $derived(activeTheme())}
				{#if current}
					<AdminCard
						data-testid="appearance-live-chrome"
						class="flex items-center gap-2.5 sm:gap-3 flex-wrap px-3 py-2 sm:p-4"
					>
						<iconify-icon
							icon="mdi:theme-light-dark"
							class="text-xl sm:text-2xl text-tertiary-500 dark:text-primary-500"
						></iconify-icon>
						<div class="flex-1 min-w-0">
							<div class="font-bold text-sm truncate">{current.name}</div>
							<div class="text-xs" style="color: var(--admin-text-muted)">
								{current.density || 'cozy'} · {current.variant || 'bordered'} · {themes.length}{' '}
								{themes.length === 1 ? theme_total_singular() : theme_total_plural()}
							</div>
						</div>
					</AdminCard>
				{/if}
			{/if}

			<!-- Mobile: dropdown selector -->
			<div class="pb-1 md:hidden">
				<Select
					value={activeTab}
					options={visibleTabOptions}
					aria-label="Appearance sections"
					data_testid="appearance-tab-select"
					onchange={(val: string) => setActiveTab(val as AppearanceTabId)}
				/>
			</div>

			<!-- Desktop/Tablet: underline tab strip outside AdminCard -->
			<div class="hidden md:block border-b border-(--admin-border-default)">
				<div
					class="{TAB_STRIP} px-2 overflow-x-auto scrollbar-hide max-w-full"
					role="tablist"
					tabindex="-1"
					onkeydown={onTabKeydown}
					data-testid="appearance-tabs"
				>
					{#each visibleTabs as tab (tab.id)}
						<Button
							variant="transparent"
							role="tab"
							id={`appearance-tab-${tab.id}`}
							aria-controls={`appearance-panel-${tab.id}`}
							aria-selected={activeTab === tab.id}
							tabindex={activeTab === tab.id ? 0 : -1}
							onclick={() => setActiveTab(tab.id)}
							onpointerenter={() => preloadAppearanceTab(tab.id)}
							onfocus={() => preloadAppearanceTab(tab.id)}
							data-testid={`appearance-tab-${tab.id}`}
							class={tabTrigger(activeTab === tab.id)}
						>
							<iconify-icon
								icon={tab.icon}
								width="18"
								height="18"
								aria-hidden="true"
							></iconify-icon>
							<span>{tab.label}</span>
						</Button>
					{/each}
				</div>
			</div>
		</div>

		<div class="min-h-0 flex-1 overflow-y-auto pt-2 pb-4 pe-0.5">
			<!-- Tab Navigation (all users: overrides + preview; admin: full workspace) -->
			<AdminCard class="flex min-h-full flex-col shadow-sm backdrop-blur-md">
				<!-- Tab Content -->
				<div
					class="p-3.5 sm:p-6"
					role="tabpanel"
					id={`appearance-panel-${activeTab}`}
					aria-labelledby={`appearance-tab-${activeTab}`}
					tabindex="0"
					in:adminFade
				>
					{#key activeTab}
						<!-- ═══ MY OVERRIDES (all users) ═══ -->
						{#if activeTab === 'overrides'}
							<div
								class="space-y-4"
								id="my-overrides"
								data-testid="appearance-overrides-panel"
								in:adminFade
							>
								<div class="flex items-center gap-2 mb-1">
									<iconify-icon
										icon="mdi:account-edit"
										class="text-xl text-tertiary-500 dark:text-primary-500"
									></iconify-icon>
									<h3 class="font-bold text-sm">{theme_my_overrides()}</h3>
									<span class="text-xs" style="color: var(--admin-text-muted)">
										{theme_apply_instant()}
									</span>
								</div>
								<div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
									<div>
										<Select
											bind:value={myDensity}
											ariaLabel="Density"
											disabled={isPreferenceLocked(loadedTheme?.lockedSettings, 'density')}
											options={[
												{ value: '', label: 'Use theme default' },
												{ value: 'compact', label: 'Compact' },
												{ value: 'cozy', label: 'Cozy' },
												{ value: 'spacious', label: 'Spacious' }
											]}
										>
											{#snippet labelSnippet()}
												{@render fieldLabel('Density', HELP.density)}
											{/snippet}
										</Select>
									</div>
									<div>
										<Select
											bind:value={myVariant}
											ariaLabel="Card Style"
											disabled={isPreferenceLocked(loadedTheme?.lockedSettings, 'variant')}
											options={[
												{ value: '', label: 'Use theme default' },
												{ value: 'flat', label: 'Flat' },
												{ value: 'bordered', label: 'Bordered' },
												{ value: 'elevated', label: 'Elevated' }
											]}
										>
											{#snippet labelSnippet()}
												{@render fieldLabel('Card Style', HELP.cardStyle)}
											{/snippet}
										</Select>
									</div>
									<div class="flex flex-col justify-end">
										<Toggle
											bind:value={myReducedMotion}
											disabled={isPreferenceLocked(loadedTheme?.lockedSettings, 'reducedMotion')}
										>
											{#snippet labelSnippet()}
												{@render fieldLabel('Reduced Motion', HELP.reducedMotion)}
											{/snippet}
										</Toggle>
									</div>
									<div class="flex flex-col justify-end">
										<Toggle
											bind:value={myHighContrast}
											disabled={isPreferenceLocked(loadedTheme?.lockedSettings, 'highContrast')}
										>
											{#snippet labelSnippet()}
												{@render fieldLabel('High Contrast', HELP.highContrast)}
											{/snippet}
										</Toggle>
									</div>
								</div>

								<div class="mt-2 pt-4 border-t" style="border-color: var(--admin-border-default)">
									<div class="flex flex-wrap items-center justify-between gap-2 mb-3">
										<div>
											<h4 class="font-semibold text-sm">{theme_my_layout()}</h4>
											<p class="text-xs" style="color: var(--admin-text-muted)">
												{theme_my_layout_desc()}
											</p>
										</div>
										<Tooltip title={HELP.useCurrentLayout} class="max-w-xs leading-snug">
											<Button
												variant="outline"
												size="sm"
												onclick={captureCurrentLayout}
												disabled={layoutLocked}
											>
												{theme_use_current()}
											</Button>
										</Tooltip>
									</div>
									{#if layoutLocked}
										<p class="text-xs text-warning-600 dark:text-warning-400 mb-3">
											{theme_layout_locked()}
										</p>
									{/if}
									<div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
										{#each USER_LAYOUT_PREF_KEYS as key (key)}
											<Select
												id={`layout-pref-${key}`}
												bind:value={myLayoutPrefs[key]}
												ariaLabel={getLayoutPrefLabel(key)}
												disabled={layoutLocked}
												options={layoutVisibilityOptions}
											>
												{#snippet labelSnippet()}
													{@render fieldLabel(getLayoutPrefLabel(key), HELP.layoutRegion)}
												{/snippet}
											</Select>
										{/each}
									</div>
								</div>

								<div class="flex gap-2 mt-3">
									<Button
										variant="primary"
										size="sm"
										onclick={saveMyOverrides}
										data-testid="appearance-save-overrides"
									>
										{theme_save_preferences()}
									</Button>
									<Button
										variant="ghost"
										size="sm"
										onclick={clearMyOverrides}
										data-testid="appearance-clear-overrides"
									>
										{theme_clear_overrides()}
									</Button>
								</div>
							</div>

							<!-- ═══ LIVE PREVIEW (design system playground) ═══ -->
						{:else if activeTab === 'preview'}
							<div data-testid="appearance-preview-panel" in:adminFade>
								<svelte:boundary>
									{const { default: DesignSystemPreview } = await loadDesignSystemPreview()}
									<DesignSystemPreview bind:density bind:variant />
									{#snippet pending()}{/snippet}
								</svelte:boundary>
							</div>

							<!-- ═══ THEMES (MULTI-THEME MANAGEMENT) ═══ -->
						{:else if activeTab === 'themes' && isAdmin}
							<div class="space-y-6" data-testid="appearance-themes-panel" in:adminFade>
								<h3 class="text-lg font-bold mb-2 flex items-center gap-2">
									<iconify-icon
										icon="mdi:theme-light-dark"
										class="text-tertiary-500 dark:text-primary-500"
									></iconify-icon>
									{theme_installed_themes()}
								</h3>
								<p class="text-sm text-(--admin-text-muted) mb-4">
									{theme_intro()}
								</p>

								{#if loadingThemes}
									<div class="text-center py-2 text-(--admin-text-muted)">
										{theme_loading_themes()}
									</div>
								{:else}
									<div class="space-y-3 max-w-2xl" data-testid="appearance-theme-list">
										{#each themes as t (t.id)}
											<AdminCard
												data-testid={`appearance-theme-card-${t.id}`}
												data-theme-name={t.name}
												class="p-4 border-2 {t.isActive
													? 'border-tertiary-500 dark:border-primary-500 bg-tertiary-500/30 dark:bg-primary-900/10'
													: 'border-(--admin-border-default)'} flex items-center gap-3 flex-wrap"
											>
												<iconify-icon
													icon={t.isActive ? 'mdi:checkbox-marked-circle' : 'mdi:theme-light-dark'}
													class="text-xl {t.isActive
														? 'text-tertiary-500 dark:text-primary-500'
														: 'text-(--admin-text-muted)'}"
												></iconify-icon>
												<div class="flex-1 min-w-0">
													<div class="font-bold text-sm flex items-center gap-2">
														{t.name}
														{#if t.isActive}
															<Badge
																preset="tonal"
																color="success"
																size="sm"
																data-testid="appearance-theme-active-badge"
															>
																{theme_active()}
															</Badge>
														{/if}
														{#if t.isDefault}
															<Badge preset="tonal" color="surface" size="sm">
																{theme_default()}
															</Badge>
														{/if}
													</div>
													<div class="text-xs text-(--admin-text-muted)">
														{t.density || 'cozy'} · {t.variant || 'bordered'}
													</div>
												</div>
												<div class="flex items-center gap-1">
													{#if !t.isActive}
														<Button
															variant="primary"
															size="sm"
															onclick={() => handleActivate(t.id)}
															data-testid={`appearance-theme-activate-${t.id}`}
														>
															{theme_activate()}
														</Button>
													{/if}
													<Button
														variant="ghost"
														size="sm"
														leadingIcon="mdi:content-copy"
														onclick={() => {
															cloneName = '';
															handleClone(t.id);
														}}
														aria-label={theme_clone_aria({ name: t.name })}
														data-testid={`appearance-theme-clone-${t.id}`}
													></Button>
													{#if !t.isActive && !t.isDefault}
														<Button
															variant="ghost"
															size="sm"
															leadingIcon="mdi:delete"
															onclick={() => handleDelete(t.id)}
															aria-label="Delete {t.name}"
															data-testid={`appearance-theme-delete-${t.id}`}
														></Button>
													{/if}
												</div>
											</AdminCard>
										{/each}
									</div>

									<!-- Create new theme -->
									<AdminCard
										class="mt-6 max-w-2xl border border-surface-500/30 p-4 dark:border-surface-500/40"
										data-testid="appearance-theme-create"
									>
										<h4 class="font-bold text-sm mb-3">{theme_create_heading()}</h4>
										<div class="flex gap-2">
											<Input
												bind:value={newThemeName}
												class="flex-1"
												placeholder={theme_new_name_placeholder()}
												aria-label={theme_new_name_aria()}
												error={themeNameError}
												oninput={() => (themeNameError = '')}
												data-testid="appearance-theme-name"
												onkeydown={(e) => {
													if (e.key === 'Enter') handleCreate();
												}}
											/>
											<Button
												variant="tertiary"
												onclick={handleCreate}
												leadingIcon="mdi:plus"
												disabled={!newThemeName.trim()}
												data-testid="appearance-theme-create-btn"
											>
												{theme_create()}
											</Button>
										</div>
										<p class="text-xs text-(--admin-text-muted) mt-2">
											{theme_create_intro()}
										</p>
									</AdminCard>
								{/if}

								<!-- Marketplace: themes are installed from the same place they are activated. -->
								<div class="mt-8 max-w-2xl">
									<h4 class="font-bold text-sm mb-2 flex items-center gap-2">
										<iconify-icon
											icon="icon-park-outline:shopping-bag"
											class="text-tertiary-500 dark:text-primary-500"
										></iconify-icon>
										{theme_marketplace()}
									</h4>
									<p class="text-xs text-(--admin-text-muted) mb-3">
										{theme_browse_from()}{' '}
										<a
											href="https://marketplace.sveltycms.com"
											target="_blank"
											rel="noopener"
											class="text-tertiary-600 dark:text-primary-400 underline"
										>
											{theme_marketplace_url()}
										</a>.
										{#if marketplaceSource === 'local'}
											{theme_show_local()}
										{:else}
											{theme_catalog_source()} {marketplaceSource}.
										{/if}
									</p>

									{#if loadingMarketplace}
										<p class="text-sm text-(--admin-text-muted) mb-4">
											{theme_loading_marketplace()}
										</p>
									{:else if marketplaceThemes.length === 0}
										<p class="text-sm text-(--admin-text-muted) mb-4">{theme_no_marketplace()}</p>
									{:else}
										<div class="grid grid-cols-1 md:grid-cols-2 gap-4">
											{#each marketplaceThemes as item (item.id)}
												<AdminCard class="p-4 border border-(--admin-border-default)">
													<h5 class="font-bold text-sm">{item.name}</h5>
													<p class="text-xs text-(--admin-text-muted) mt-1 mb-3 line-clamp-2">
														{item.description}
													</p>
													<div class="flex items-center justify-between gap-2">
														<Badge preset="tonal" color="surface" size="sm">{item.source}</Badge>
														{#if item.installed}
															<Badge preset="tonal" color="success" size="sm">
																{theme_installed()}
															</Badge>
														{:else if isAdmin}
															<Button
																variant="tertiary"
																size="sm"
																onclick={() => installMarketplaceTheme(item.id)}
																loading={saving}
															>
																{theme_install()}
															</Button>
														{/if}
													</div>
												</AdminCard>
											{/each}
										</div>
									{/if}
								</div>

								<!-- Theme JSON: import and export are inverse operations, so they share one card. -->
								<AdminCard
									class="mt-6 max-w-2xl border border-surface-500/30 p-4 dark:border-surface-500/40"
									data-testid="appearance-theme-transfer"
								>
									<h4 class="font-bold text-sm mb-1 flex items-center gap-2">
										<iconify-icon
											icon="mdi:swap-horizontal"
											class="text-tertiary-500 dark:text-primary-500"
										></iconify-icon>
										{theme_export_import()}
									</h4>
									<p class="text-xs text-(--admin-text-muted) mb-3">{theme_export_intro()}</p>
									<div class="grid gap-3 md:grid-cols-[1fr_auto]">
										<Textarea
											bind:value={importPresetJson}
											textareaClass="min-h-30 font-mono text-xs"
											placeholder={'{"name":"My Theme","properties":{...}}'}
											rows={6}
											error={importJsonError}
											oninput={() => (importJsonError = '')}
										>
											{#snippet labelSnippet()}
												{@render fieldLabel(theme_import_json(), HELP.importJson)}
											{/snippet}
										</Textarea>
										<div class="flex flex-col justify-end gap-2">
											<Button
												variant="tertiary"
												onclick={importPreset}
												loading={saving}
												disabled={!importPresetJson.trim()}
												leadingIcon="mdi:upload"
											>
												{theme_import_theme()}
											</Button>
											<Button variant="outline" onclick={exportTheme} leadingIcon="mdi:download">
												{theme_export_json()}
											</Button>
										</div>
									</div>
									<p class="mt-2 text-xs text-(--admin-text-muted)">{theme_import_intro()}</p>
								</AdminCard>
							</div>

							<!-- ═══ THEME CUSTOMIZER — active theme: palette, layout, features, code ═══ -->
						{:else if activeTab === 'customizer' && isAdmin}
							<div class="space-y-8" data-testid="appearance-customizer-panel" in:adminFade>
								<section>
									<h3 class="text-lg font-bold mb-2 flex items-center gap-2">
										<iconify-icon
											icon="mdi:palette-swatch"
											class="text-tertiary-500 dark:text-primary-500"
										></iconify-icon>
										{theme_presets()}
									</h3>
									<p class="text-sm text-(--admin-text-muted) mb-2">
										{theme_presets_intro()}
									</p>
									<p class="text-sm mb-4">
										<button
											type="button"
											aria-label={theme_preview_aria()}
											class="text-tertiary-500 dark:text-primary-500 underline inline-flex items-center gap-1"
											onclick={() => setActiveTab('preview')}
										>
											<iconify-icon icon="mdi:compass-outline" width="16"></iconify-icon>
											{theme_open_preview()}
										</button>
										{theme_preview_rest()}
									</p>

									<svelte:boundary>
										{const { default: PaletteStudio } = await loadPaletteStudio()}
										<PaletteStudio bind:customCss onOpenPreview={() => setActiveTab('preview')} />
										{#snippet pending()}{/snippet}
									</svelte:boundary>
								</section>

								<!-- ═══ LAYOUT & STYLE — one control per setting ═══ -->
								<section class="space-y-4">
									<h3 class="text-lg font-bold mb-2 flex items-center gap-2">
										<iconify-icon
											icon="mdi:resize"
											class="text-tertiary-500 dark:text-primary-500"
										></iconify-icon>
										{theme_layout_density()}
									</h3>
									<div class="space-y-6 max-w-2xl">
										<h4 class="font-bold text-sm">{theme_layout_presets()}</h4>
										<div class="grid grid-cols-1 md:grid-cols-3 gap-4">
											<AdminCard
												class="cursor-pointer p-4 border-2 {density === 'cozy' &&
												variant === 'bordered'
													? 'border-tertiary-500 dark:border-primary-500'
													: 'border-(--admin-border-default)'} hover:border-tertiary-500 dark:hover:border-primary-400 transition-colors"
												onclick={() => {
													density = 'cozy';
													variant = 'bordered';
												}}
												onkeydown={(e: KeyboardEvent) => {
													if (e.key === 'Enter' || e.key === ' ') {
														e.preventDefault();
														density = 'cozy';
														variant = 'bordered';
													}
												}}
												role="button"
												tabindex={0}
												aria-label={theme_cozy_aria()}
											>
												<iconify-icon
													icon="mdi:monitor-dashboard"
													class="text-2xl text-tertiary-500 dark:text-primary-500 mb-2"
												></iconify-icon>
												<h4 class="font-bold text-sm">{theme_cozy_default()}</h4>
												<p class="text-xs text-(--admin-text-muted)">
													{theme_cozy_default_desc()}
												</p>
											</AdminCard>

											<AdminCard
												class="cursor-pointer p-4 border-2 {density === 'compact' &&
												variant === 'flat'
													? 'border-tertiary-500 dark:border-primary-500'
													: 'border-(--admin-border-default)'} hover:border-tertiary-500 dark:hover:border-primary-400 transition-colors"
												onclick={() => {
													density = 'compact';
													variant = 'flat';
												}}
												onkeydown={(e: KeyboardEvent) => {
													if (e.key === 'Enter' || e.key === ' ') {
														e.preventDefault();
														density = 'compact';
														variant = 'flat';
													}
												}}
												role="button"
												tabindex={0}
												aria-label={theme_compact_aria()}
											>
												<iconify-icon
													icon="mdi:table-large"
													class="text-2xl text-tertiary-500 dark:text-primary-500 mb-2"
												></iconify-icon>
												<h4 class="font-bold text-sm">{theme_compact_pro()}</h4>
												<p class="text-xs text-(--admin-text-muted)">
													{theme_compact_pro_desc()}
												</p>
											</AdminCard>

											<AdminCard
												class="cursor-pointer p-4 border-2 {density === 'spacious' &&
												variant === 'elevated'
													? 'border-tertiary-500 dark:border-primary-500'
													: 'border-(--admin-border-default)'} hover:border-tertiary-500 dark:hover:border-primary-400 transition-colors"
												onclick={() => {
													density = 'spacious';
													variant = 'elevated';
												}}
												onkeydown={(e: KeyboardEvent) => {
													if (e.key === 'Enter' || e.key === ' ') {
														e.preventDefault();
														density = 'spacious';
														variant = 'elevated';
													}
												}}
												role="button"
												tabindex={0}
												aria-label={theme_spacious_aria()}
											>
												<iconify-icon
													icon="mdi:pen"
													class="text-2xl text-tertiary-500 dark:text-primary-500 mb-2"
												></iconify-icon>
												<h4 class="font-bold text-sm">{theme_spacious_writer()}</h4>
												<p class="text-xs text-(--admin-text-muted)">
													{theme_spacious_writer_desc()}
												</p>
											</AdminCard>
										</div>

										<Select bind:value={density} options={densityOptions} ariaLabel="Admin Density">
											{#snippet labelSnippet()}
												{@render fieldLabel('Admin Density', HELP.adminDensity)}
											{/snippet}
										</Select>
										<p class="text-xs text-(--admin-text-muted)">
											{theme_sidebar()}
											{density === 'compact' ? '200px' : density === 'spacious' ? '300px' : '240px'}
											·
											{theme_header()}
											{density === 'compact' ? '48px' : density === 'spacious' ? '72px' : '64px'}
										</p>
									</div>
								</section>

								<!-- ═══ VISUAL STYLE ═══ -->
								<section class="space-y-4">
									<h3 class="text-lg font-bold mb-2 flex items-center gap-2">
										<iconify-icon
											icon="mdi:format-paint"
											class="text-tertiary-500 dark:text-primary-500"
										></iconify-icon>
										{theme_visual_style()}
									</h3>
									<div class="space-y-6 max-w-2xl">
										<Select bind:value={variant} options={variantOptions} ariaLabel="Card Variant">
											{#snippet labelSnippet()}
												{@render fieldLabel('Card Variant', HELP.cardVariant)}
											{/snippet}
										</Select>
										<div class="grid grid-cols-3 gap-4">
											<AdminCard
												class="p-6 {variant === 'flat'
													? 'border-tertiary-500 dark:border-primary-500 ring-2'
													: ''}"
												style="border-width: {variant === 'flat'
													? '0'
													: 'var(--admin-border-width, 1px)'}; box-shadow: none;"
											>
												<div class="text-sm font-bold mb-2">{theme_flat()}</div>
												<div class="text-xs text-(--admin-text-muted)">{theme_flat_desc()}</div>
											</AdminCard>
											<AdminCard
												class="p-6 {variant === 'bordered'
													? 'border-tertiary-500 dark:border-primary-500 ring-2'
													: 'border-(--admin-border-default)'}"
												style="border-width: var(--admin-border-width, 1px); box-shadow: var(--admin-shadow-elevation, 0 1px 3px 0 rgb(0 0 0 / 0.1));"
											>
												<div class="text-sm font-bold mb-2">{theme_bordered()}</div>
												<div class="text-xs text-(--admin-text-muted)">{theme_bordered_desc()}</div>
											</AdminCard>
											<AdminCard
												class="p-6 {variant === 'elevated'
													? 'border-tertiary-500 dark:border-primary-500 ring-2'
													: ''}"
												style="border-width: var(--admin-border-width, 1px); box-shadow: var(--admin-shadow-elevated, 0 10px 15px -3px rgb(0 0 0 / 0.05));"
											>
												<div class="text-sm font-bold mb-2">{theme_elevated()}</div>
												<div class="text-xs text-(--admin-text-muted)">{theme_elevated_desc()}</div>
											</AdminCard>
										</div>
									</div>
								</section>

								<!-- ═══ FEATURES & GOVERNANCE ═══ -->
								<section class="space-y-4">
									<h3 class="text-lg font-bold mb-2 flex items-center gap-2">
										<iconify-icon
											icon="mdi:toggle-switch"
											class="text-tertiary-500 dark:text-primary-500"
										></iconify-icon>
										{theme_features()}
									</h3>
									<div class="max-w-2xl space-y-4">
										<AdminCard
											class="p-4 border border-(--admin-border-default) flex items-center justify-between"
										>
											<div>
												<div class="font-bold text-sm">{theme_sticky_bar()}</div>
												<div class="text-xs text-(--admin-text-muted)">
													{theme_sticky_bar_desc()}
												</div>
											</div>
											<Toggle bind:value={stickyActionBar} />
										</AdminCard>
										<AdminCard
											class="p-4 border border-(--admin-border-default) flex items-center justify-between"
										>
											<div>
												<div class="font-bold text-sm">{theme_collapsible_sidebar()}</div>
												<div class="text-xs text-(--admin-text-muted)">
													{theme_collapsible_sidebar_desc()}
												</div>
											</div>
											<Toggle bind:value={collapsibleSidebar} />
										</AdminCard>
										<AdminCard
											class="p-4 border border-(--admin-border-default) flex items-center justify-between"
										>
											<div>
												<div class="font-bold text-sm">{theme_branded_login()}</div>
												<div class="text-xs text-(--admin-text-muted)">
													{theme_branded_login_desc()}
												</div>
											</div>
											<Toggle bind:value={brandedLogin} />
										</AdminCard>
										<AdminCard
											class="p-4 border border-(--admin-border-default) flex items-center justify-between"
										>
											<div>
												<div class="font-bold text-sm">{theme_high_contrast()}</div>
												<div class="text-xs text-(--admin-text-muted)">
													{theme_high_contrast_desc()}
												</div>
											</div>
											<Toggle bind:value={highContrastMode} />
										</AdminCard>
										<AdminCard
											class="p-4 border border-(--admin-border-default) flex items-center justify-between"
										>
											<div>
												<div class="font-bold text-sm">{theme_reduced_motion()}</div>
												<div class="text-xs text-(--admin-text-muted)">
													{theme_reduced_motion_desc()}
												</div>
											</div>
											<Toggle bind:value={reducedMotion} />
										</AdminCard>
										<AdminCard
											class="p-4 border border-(--admin-border-default) flex items-center justify-between"
										>
											<div>
												<div class="font-bold text-sm">{theme_constrain_width()}</div>
												<div class="text-xs text-(--admin-text-muted)">
													{theme_constrain_width_desc()}
												</div>
											</div>
											<Toggle bind:value={constrainWidth} />
										</AdminCard>

										<!-- Layout Region: Collections Position -->
										<AdminCard class="p-4 border border-(--admin-border-default)">
											<div class="mb-3">
												<div class="font-bold text-sm">{theme_collections_position()}</div>
												<div class="text-xs text-(--admin-text-muted)">
													{theme_collections_position_desc()}
												</div>
											</div>
											<Select
												bind:value={collectionsLayout}
												options={collectionsLayoutOptions}
												ariaLabel={theme_collections_position()}
											>
												{#snippet labelSnippet()}
													{@render fieldLabel(
														theme_collections_position(),
														HELP.collectionsPosition
													)}
												{/snippet}
											</Select>
										</AdminCard>

										<!-- Lock user overrides -->
										<AdminCard
											class="p-4 border border-warning-500/30 dark:border-warning-500/40 bg-warning-500/20 dark:bg-warning-900/10"
										>
											<div class="mb-3">
												<div class="font-bold text-sm">{theme_lock_overrides()}</div>
												<div class="text-xs text-(--admin-text-muted)">
													{theme_lock_overrides_desc()}
												</div>
											</div>
											<div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
												<Toggle bind:value={lockDensity}>
													{#snippet labelSnippet()}
														{@render fieldLabel('Lock density', HELP.lock)}
													{/snippet}
												</Toggle>
												<Toggle bind:value={lockVariant}>
													{#snippet labelSnippet()}
														{@render fieldLabel('Lock card style', HELP.lock)}
													{/snippet}
												</Toggle>
												<Toggle bind:value={lockReducedMotion}>
													{#snippet labelSnippet()}
														{@render fieldLabel('Lock reduced motion', HELP.lock)}
													{/snippet}
												</Toggle>
												<Toggle bind:value={lockHighContrast}>
													{#snippet labelSnippet()}
														{@render fieldLabel('Lock high contrast', HELP.lock)}
													{/snippet}
												</Toggle>
												<Toggle bind:value={lockLayoutState}>
													{#snippet labelSnippet()}
														{@render fieldLabel('Lock layout state', HELP.lock)}
													{/snippet}
												</Toggle>
											</div>
										</AdminCard>
									</div>
								</section>

								<!-- ═══ ADVANCED (CSS & danger zone) ═══ -->
								<section class="space-y-4">
									<h3 class="text-lg font-bold mb-2 flex items-center gap-2">
										<iconify-icon
											icon="mdi:code-tags"
											class="text-tertiary-500 dark:text-primary-500"
										></iconify-icon>
										{theme_advanced()}
									</h3>
									<div class="max-w-2xl space-y-6">
										<div>
											<Textarea
												id="admin-custom-css"
												bind:value={customCss}
												textareaClass="min-h-50 font-mono text-xs"
												placeholder={
													'/* Custom admin styles */\n.admin-special-header { border-color: oklch(65% 0.2 260deg); }'
												}
												rows={10}
											>
												{#snippet labelSnippet()}
													{@render fieldLabel('Custom CSS', HELP.customCss)}
												{/snippet}
											</Textarea>
											<p class="text-xs text-(--admin-text-muted) mt-2">
												{theme_css_hint()}
											</p>
										</div>

										<AdminCard
											class="p-4 border border-error-500/30 dark:border-error-500/40 bg-error-500/30 dark:bg-error-900/10"
										>
											<h4 class="font-bold text-sm text-error-600 dark:text-error-400 mb-2">
												{theme_danger_zone()}
											</h4>
											<p class="text-xs text-(--admin-text-muted) mb-3">
												{theme_reset_intro()}
											</p>
											<Button
												variant="error"
												onclick={resetToDefaults}
												leadingIcon="mdi:restore-alert"
											>
												{theme_reset_defaults()}
											</Button>
										</AdminCard>
									</div>
								</section>
							</div>
						{/if}
					{/key}
				</div>
			</AdminCard>
		</div>
	</div>

	<!-- Save Bar (admin theme edits only) -->
	<AdminSaveBar
		dirty={hasChanges && isAdmin}
		hidden={activeTab === 'overrides' || activeTab === 'preview'}
		{saving}
		errorMessage={saveThemeError}
		summary={theme_unsaved()}
		saveLabel={theme_save_theme()}
		discardLabel={theme_discard()}
		leaveMessage={LEAVE_THEME_MESSAGE}
		onSave={saveTheme}
		onDiscard={discardChanges}
		testId="appearance-theme-save-bar"
		saveTestId="appearance-theme-save"
		discardTestId="appearance-theme-discard"
	/>
</AdminPageShell>
