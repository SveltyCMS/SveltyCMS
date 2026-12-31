<!--
@file src/components/left-sidebar.svelte
@component
**LeftSidebar — context-aware primary navigation**

Route-driven sidebar content (no dual collapsible section headers):
- Default / collections → collection tree only
- Media gallery → virtual folders + back to collections
- System settings → SettingsMenu

@example
<LeftSidebar />

### Features:
- Context-switched collections tree vs media folders
- Pinned items (when any)
- User / theme / language / sign-out footer
-->

<script lang="ts">
	import { onMount } from 'svelte';
	import { systemLanguage } from '@src/stores/locale-store.svelte';
	import Button from '@components/ui/button.svelte';
	import Input from '@components/ui/input.svelte';
	// Native UI Components
	import Dropdown from '@components/ui/dropdown.svelte';
	import Collections from '@src/components/collections.svelte';
	import SiteName from '@src/components/site-name.svelte';
	// Components
	import SveltyCMSLogo from '@src/components/system/icons/svelty-cms-logo.svelte';
	// System Components
	import Slot from '@src/components/system/slot.svelte';
	import AdminZone from '@src/components/system/admin-zone.svelte';
	import { pluginPageRegistry } from '@src/plugins/plugin-page-registry.svelte.ts';
	import SystemTooltip from '@src/components/system/system-tooltip.svelte';
	import ThemeToggle from '@src/components/theme-toggle.svelte';
	import { memoizeLazyLoader } from '@utils/lazy-module';
	import type { ContentNode } from '@src/content/types';
	import { getFirstCollectionRedirectPathFromNodes } from '@src/content/first-collection';
	// Paraglide Messages
	import {
		applayout_close_sidebar,
		applayout_discord,
		applayout_search_language,
		applayout_select_language,
		applayout_signout,
		applayout_systemconfiguration,
		applayout_systemlanguage,
		applayout_theme_dark,
		applayout_theme_light,
		applayout_theme_system,
		applayout_userprofile
	} from '@src/paraglide/messages';
	import { locales as bundledLocales, getLocale } from '@src/paraglide/runtime';
	import { applySystemLanguage, mergeSystemLanguages } from '@utils/system-locale';
	import { refreshAll } from '$app/navigation';
	// Stores
	import { collections as collectionState } from '@src/stores/collection-store.svelte';
	import { ui } from '@src/stores/ui-store.svelte';
	import { screen } from '@src/stores/screen-size-store.svelte';
	import { modeTransitionGuard } from '@src/stores/mode-transition-guard.svelte';
	import { publicEnv } from '@src/stores/global-settings.svelte';
	import { themeStore } from '@src/stores/theme-store.svelte';
	import { pinnedStore } from '@src/stores/collection-store.svelte';
	import { getLanguageName } from '@utils/language-utils';
	import { getTextDirection } from '@utils/string';
	import { logger } from '@utils/logger';
	import Avatar from '@components/ui/avatar.svelte';
	import { browser } from '$app/env';
	import { page } from '$app/state';
	import { scale } from 'svelte/transition';
	import { adminFade } from '@utils/admin-transitions';
	import { getThemeContext } from '@components/ui/theme-context.svelte';

	// Constants
	const MOBILE_BREAKPOINT = 768;
	const LANGUAGE_DROPDOWN_THRESHOLD = 5;
	const AVATAR_CACHE_BUSTER = Date.now();

	const loadVersionCheck = memoizeLazyLoader(() => import('@src/components/version-check.svelte'));
	const loadSettingsMenu = memoizeLazyLoader(() => import('@src/components/settings-menu.svelte'));
	const loadMediaFolders = memoizeLazyLoader(() => import('@src/components/media-folders.svelte'));
	let versionCheckReady = $state(false);

	onMount(() => {
		let idleHandle: number | undefined;
		let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

		const showVersionCheck = () => {
			idleHandle = undefined;
			timeoutHandle = undefined;
			versionCheckReady = true;
		};

		if (typeof window.requestIdleCallback === 'function') {
			idleHandle = window.requestIdleCallback(showVersionCheck, { timeout: 2000 });
		} else {
			timeoutHandle = setTimeout(showVersionCheck, 0);
		}

		return () => {
			if (idleHandle !== undefined && typeof window.cancelIdleCallback === 'function') {
				window.cancelIdleCallback(idleHandle);
			}
			if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
		};
	});

	// Types
	type AvailableLanguage = string;
	type SidebarState = 'full' | 'collapsed' | 'hidden';

	// Reactive user data. `layoutUser` is the layout-owned snapshot: page loads may
	// return a slim `user` (permissions only) that shadows it in merged page data,
	// which is why the avatar used to lose its name on /config and friends.
	const user = $derived(page.data.layoutUser ?? page.data.user);
	const inboxUnread = $derived(Number(page.data.inboxUnread ?? 0));
	const currentPath = $derived(page.url.pathname);

	// Next-navigation hint computed server-side by the behavioral learner
	// ((app)/+layout.server.ts). May be null/undefined when there is no signal —
	// empty string disables smart preloading. Used to tag the one sidebar nav
	// link whose href matches the predicted path with data-preload="smart".
	const predictedNextPath = $derived.by(() =>
		normalizeHref(
			(page.data as { predictedNextPath?: string | null } | undefined)?.predictedNextPath
		)
	);
	const collections: ContentNode[] = $derived(collectionState.contentStructure || []);
	let searchQuery = $state('');

	// Route context: exclusive modes — never show both trees at once
	const isMediaGalleryRoute = $derived(currentPath.includes('/mediagallery'));

	// Collapsible: pinned section only
	let isPinnedOpen = $state(true);

	// Derived values
	const isSidebarFull = $derived(ui.state.leftSidebar === 'full');

	// Compact rail: every footer control is the same 48px chip circle, so the
	// 2-column grid stays even at 120px (avatar, theme, language, sign-out, config, version).
	const footerControl =
		'flex h-12! w-12! shrink-0 items-center justify-center rounded-full! border-0! p-0! min-w-0! bg-(--admin-bg-chip) text-xs font-bold text-surface-900 hover:bg-surface-300! dark:text-white dark:hover:bg-surface-600!';

	// RTL-aware: the sidebar `<aside>` is the first flex child, so it flips to the
	// inline-end in RTL — the collapse control and its tooltip must mirror with it.
	const isRTL = $derived(getTextDirection(systemLanguage.value || getLocale()) === 'rtl');

	// Theme-aware: should collections render in this sidebar?
	const themeCtx = getThemeContext();
	const collectionsPosition = $derived(themeCtx?.features?.layoutRegions?.collections ?? 'left');
	const showCollectionsHere = $derived(
		collectionsPosition === 'left' || collectionsPosition === 'both'
	);

	const firstCollectionPath = $derived.by(() => {
		return (
			getFirstCollectionRedirectPathFromNodes(
				collections,
				getLocale(),
				page.data.collectionOrder as Record<string, number> | undefined
			) ?? '/collections'
		);
	});

	// Plugin pages (declarative nav) — capability-filtered for UX; the server
	// enforces 403 on the route regardless.
	const pluginNavItems = $derived.by(() => {
		void pluginPageRegistry.version;
		const u = (page.data.layoutUser ?? page.data.user) as unknown as { isAdmin?: boolean } | null;
		const isAdmin = !!u?.isAdmin;
		return pluginPageRegistry
			.getNavItems()
			.filter((item) => item.requiredCapabilities.length === 0 || isAdmin);
	});

	const availableLanguages = $derived(
		mergeSystemLanguages(publicEnv.LOCALES as string[] | undefined, bundledLocales).sort((a, b) =>
			getLanguageName(a, 'en').localeCompare(getLanguageName(b, 'en'))
		)
	);

	const showLanguageDropdown = $derived(availableLanguages.length > LANGUAGE_DROPDOWN_THRESHOLD);

	let languageTag = $state<string>(systemLanguage.value || getLocale());

	// Keep languageTag in sync when the system language changes externally
	$effect(() => {
		languageTag = systemLanguage.value || getLocale();
	});

	const filteredLanguages = $derived(
		availableLanguages
			.filter((lang) => lang !== languageTag) // Hide current language
			.filter((lang: string) => {
				const searchLower = searchQuery.toLowerCase();
				const systemLangName = getLanguageName(lang, systemLanguage.value).toLowerCase();
				const enLangName = getLanguageName(lang, 'en').toLowerCase();
				return systemLangName.includes(searchLower) || enLangName.includes(searchLower);
			}) as AvailableLanguage[]
	);

	const avatarUrl = $derived.by(() => {
		let src = user?.avatar;
		if (!src || src === 'Default_User.svg' || src === '/Default_User.svg') {
			return '/Default_User.svg';
		}
		if (src.startsWith('data:')) {
			return src;
		}

		// Normalize path
		src = src.replace(/^\/+/, '');
		src = src.replace(/^mediaFolder\//, '').replace(/^files\//, '');
		src = src.replace(/^\/+/, '');

		return `/files/${src}?t=${AVATAR_CACHE_BUSTER}`;
	});

	const themeTooltipText = $derived.by(() => {
		const current = themeStore.themePreference;
		if (current === 'system') {
			return applayout_theme_system();
		}
		if (current === 'light') {
			return applayout_theme_light();
		}
		return applayout_theme_dark();
	});

	// Helper functions
	function normalizeHref(path: string | null | undefined): string {
		if (!path) return '';
		return path.length > 1 ? path.replace(/\/+$/, '') : path;
	}

	function isMobile(): boolean {
		return browser && window.innerWidth < MOBILE_BREAKPOINT;
	}

	// Event handlers
	function handleLanguageSelection(lang: AvailableLanguage): void {
		systemLanguage.set(lang);
		languageTag = lang;
		applySystemLanguage(lang);
		searchQuery = '';
	}

	function toggleSidebar(): void {
		const newState: SidebarState = ui.state.leftSidebar === 'full' ? 'collapsed' : 'full';
		ui.toggle('leftSidebar', newState);
	}

	function handleUserClick(): void {
		if (isMobile()) {
			ui.toggle('leftSidebar', 'hidden');
		}
		// Guarded: a dirty editor must reach its own leave guard (AUD-002).
		modeTransitionGuard.resetForNavigation();
	}

	function handleConfigClick(): void {
		if (isMobile()) {
			ui.toggle('leftSidebar', 'hidden');
		}
		modeTransitionGuard.resetForNavigation();
	}

	async function signOut(): Promise<void> {
		try {
			let res = await fetch('/api/user/logout', {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'X-CSRF-Token': page.data.csrfToken
				}
			});
			if (!res.ok && res.status === 403) {
				await refreshAll();
				await new Promise((r) => setTimeout(r, 100));
				await fetch('/api/user/logout', {
					method: 'POST',
					headers: {
						'Content-Type': 'application/json',
						'X-CSRF-Token': page.data.csrfToken
					}
				});
			}
		} catch (error) {
			logger.error(
				'Error during sign-out:',
				error instanceof Error ? error.message : 'Unknown error'
			);
		} finally {
			if (browser) window.location.href = '/login';
		}
	}

	/** Leave media gallery and restore collections navigation */
	function handleBackToCollections(): void {
		if (isMobile()) {
			ui.toggle('leftSidebar', 'collapsed');
		}
	}

	/** Collapse the mobile sidebar when navigating to the media gallery */
	function handleGoToMediaGallery(): void {
		if (isMobile()) {
			ui.toggle('leftSidebar', 'collapsed');
		}
	}
</script>

<div class="sidebar-root px-1 flex h-full w-full flex-col justify-between bg-transparent">
	<!-- Brand identity — kept as ONE tree so the logo node survives the
	     full↔compact toggle (swapping the whole row out made the logo flicker). -->
	<div
		class="flex min-h-12 shrink-0 items-center pt-2 transition-all duration-300 motion-reduce:transition-none {isSidebarFull
			? 'gap-1 ps-1 pe-2'
			: 'gap-0.5 ps-1 pe-5'}"
	>
		{#if !isSidebarFull}
			<span
				class="flex shrink-0"
				in:adminFade={{ duration: 150 }}
				out:adminFade={{ duration: 100 }}
			>
				<button
					type="button"
					onclick={() => ui.toggle('leftSidebar', 'hidden')}
					aria-label={applayout_close_sidebar()}
					class="flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-surface-500/30 bg-transparent transition-colors hover:bg-surface-500/10 dark:border-surface-500/40 dark:hover:bg-surface-500/20"
				>
					<iconify-icon icon="mingcute:menu-fill" width="20"></iconify-icon>
				</button>
			</span>
		{/if}

		<!-- Compact: the hamburger uses the same start padding (ps-1) as the full
		     sidebar's logo box so it lines up with it; pe-5 reserves room for the
		     absolutely-positioned expand button. The href mirrors the "Back to
		     Collections" button below: the client-derived first-collection path from
		     the live store, not `/`. Routing through `/` depended on the server
		     content store resolving a first collection and fell back to
		     /config/collectionbuilder (a visible no-op when already there). -->
		<a
			href={collections.length === 0 ? '/config/collectionbuilder' : firstCollectionPath}
			aria-label="SveltyCMS Logo"
			class="flex min-w-0 flex-1 items-center overflow-hidden no-underline! {isSidebarFull
				? 'gap-1'
				: 'justify-center'}"
			data-sveltekit-preload-data="hover"
		>
			<SveltyCMSLogo fill="red" className="h-9 w-auto shrink-0" />
			{#if isSidebarFull}
				<span
					class="base-font-color relative min-w-0 flex-1 truncate text-2xl font-bold leading-normal"
					title={publicEnv.SITE_NAME}
					in:adminFade={{ duration: 200, delay: 60 }}
					out:adminFade={{ duration: 120 }}
				>
					<SiteName siteName={publicEnv.SITE_NAME} highlight="CMS" />
				</span>
			{/if}
		</a>
		{#if isSidebarFull}
			<button
				type="button"
				onclick={() => ui.toggle('leftSidebar', 'hidden')}
				aria-label={applayout_close_sidebar()}
				class="ms-auto flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-surface-500/30 text-(--admin-text-body) hover:bg-surface-500/10 md:hidden dark:border-surface-500/40 dark:hover:bg-surface-500/20"
			>
				<iconify-icon icon="material-symbols:close" width="20" aria-hidden="true"></iconify-icon>
			</button>
		{/if}
	</div>

	<!-- Phones use the close circle in the brand row. This edge control is desktop and tablet. -->
	{#if !screen.isMobile}
		<SystemTooltip
			title={isSidebarFull ? 'Collapse Sidebar' : 'Expand Sidebar'}
			positioning={{ placement: isRTL ? 'left' : 'right' }}
			triggerClass="absolute top-3 z-20 -inset-e-4"
		>
			<button
				type="button"
				onclick={toggleSidebar}
				aria-label={isSidebarFull ? 'Collapse Sidebar' : 'Expand Sidebar'}
				aria-expanded={isSidebarFull}
				class="flex h-10 w-10 shrink-0 items-center justify-center rounded-full border transition-colors hover:bg-(--admin-border-subtle)"
				style="border-color: var(--admin-border-default); color: var(--admin-text-body); background-color: var(--admin-bg-card)"
			>
				<iconify-icon
					icon="ri:arrow-left-line"
					width="24"
					class="transition-transform {isSidebarFull
						? 'rotate-0 rtl:rotate-180'
						: 'rotate-180 rtl:rotate-0'}"
				></iconify-icon>
			</button>
		</SystemTooltip>
	{/if}

	<!-- Navigation: Collapsible Sections -->
	<div
		class="w-full flex-1 min-h-0 space-y-4 my-4 navigation-scroll-container {ui.routeContext
			.isSystemSettings
			? 'overflow-hidden flex flex-col'
			: 'overflow-y-auto'}"
	>
		{#if ui.routeContext.isSystemSettings}
			<svelte:boundary>
				{const { default: SettingsMenu } = await loadSettingsMenu()}
				<SettingsMenu isFullSidebar={isSidebarFull} />
			</svelte:boundary>
		{:else}
			<!-- 1. Pinned Items -->
			{#if pinnedStore.items.length > 0}
				<div class="space-y-1">
					<Button
						variant="ghost"
						type="button"
						onclick={() => (isPinnedOpen = !isPinnedOpen)}
						class="flex w-full items-center justify-between py-1.5 text-xs font-bold uppercase tracking-wider rounded {isSidebarFull
							? 'px-1'
							: 'justify-center'}"
						aria-label="Toggle pinned items"
					>
						<span class="flex items-center gap-1.5">
							<iconify-icon
								icon="bi:pin-angle-fill"
								width="16"
								class="text-tertiary-500 dark:text-primary-500"
							></iconify-icon>
							{#if isSidebarFull}Pinned{/if}
						</span>
						{#if isSidebarFull}
							<iconify-icon
								icon="bi:chevron-down"
								width="12"
								class="transform transition-transform duration-200 {isPinnedOpen
									? ''
									: '-rotate-90'}"
							></iconify-icon>
						{/if}
					</Button>

					{#if isPinnedOpen}
						<div class="space-y-0.5" transition:scale={{ duration: 150, start: 0.95 }}>
							{#each pinnedStore.items as item (item.id)}
								<div
									class="group relative flex items-center justify-between rounded hover:bg-[color-mix(in_srgb,var(--admin-bg-sidebar)_80%,var(--admin-border-default))]"
								>
									<a
										href={item.path}
										data-sveltekit-preload-data="hover"
										data-preload={
											normalizeHref(item.path) === predictedNextPath ? 'smart' : undefined
										}
										class="flex flex-1 items-center gap-2 px-2 py-2 text-sm no-underline!"
										style="color: var(--admin-text-body)"
										onclick={() => {
											if (isMobile()) ui.toggle('leftSidebar', 'hidden');
										}}
									>
										<iconify-icon
											icon={item.icon || 'bi:pin'}
											width="16"
											class="text-tertiary-500 dark:text-primary-500"
										></iconify-icon>
										{#if isSidebarFull}
											<span class="truncate">{item.name}</span>
										{/if}
									</a>
									{#if isSidebarFull}
										<SystemTooltip title="Unpin" positioning={{ placement: 'top' }}>
											<Button
												variant="ghost"
												type="button"
												onclick={() => pinnedStore.unpin(item.id)}
												aria-label="Unpin"
												class="text-xs rounded-full p-0.5 min-h-6 min-w-6 max-sm:min-h-10 max-sm:min-w-10 opacity-0 group-hover:opacity-100 focus:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100 hover:bg-(--admin-border-subtle)"
											>
												<iconify-icon
													icon="bi:x"
													width="16"
													style="color: var(--admin-text-muted)"
												></iconify-icon>
											</Button>
										</SystemTooltip>
									{/if}
								</div>
							{/each}
						</div>
					{/if}
				</div>
				<div class="border-0 border-t" style="border-color: var(--admin-border-default)"></div>
			{/if}

			<!-- 2. Route-context navigation: collections tree OR media folders (never both) -->
			{#if isMediaGalleryRoute}
				<!-- Media gallery: virtual folder tree (scrollable) + sticky bottom collections button -->
				<div class="flex flex-col w-full" data-testid="sidebar-media-context">
					<div class="w-full text-start space-y-2" role="region" aria-label="Media folders">
						<svelte:boundary>
							{const { default: MediaFolders } = await loadMediaFolders()}
							<MediaFolders />
						</svelte:boundary>
					</div>

					<div class="w-full pt-2 sticky bottom-0 z-10 bg-(--admin-bg-sidebar)">
						<div
							class="mb-2 border-0 border-t"
							style="border-color: var(--admin-border-default)"
						></div>

						<SystemTooltip
							title="Back to Collections"
							positioning={{ placement: isRTL ? 'left' : 'right' }}
							triggerClass="w-full"
						>
							<Button
								variant="surface"
								href={collections.length === 0 ? '/config/collectionbuilder' : firstCollectionPath}
								data-preload="smart"
								onclick={handleBackToCollections}
								aria-label="Back to Collections"
								class="flex w-full items-center gap-1 rounded h-auto! min-h-11 py-1.5 text-xs font-bold uppercase tracking-wider bg-surface-200/80 dark:bg-surface-800 hover:bg-surface-300 dark:hover:bg-surface-700 text-surface-900 dark:text-white transition-colors {isSidebarFull
									? 'justify-start px-3'
									: 'flex-col justify-center px-1'}"
							>
								<iconify-icon
									icon="bi:arrow-left"
									width={isSidebarFull ? 18 : 16}
									class="shrink-0 text-tertiary-500 dark:text-primary-500 rtl:scale-x-[-1]"
								></iconify-icon>
								<span
									class="truncate text-center {isSidebarFull
										? 'text-xs'
										: 'text-[9px] leading-tight font-bold'}"
								>
									Collections
								</span>
							</Button>
						</SystemTooltip>
					</div>
				</div>
			{:else if showCollectionsHere}
				<!-- Default: collection tree only — flex column layout for sticky bottom media link -->
				<div class="flex flex-col w-full">
					<div
						class="w-full text-start"
						data-testid="sidebar-collections-context"
						role="region"
						aria-label="Collections"
					>
						<Collections />
					</div>

					<div class="w-full pt-2 sticky bottom-0 z-10 bg-(--admin-bg-sidebar)">
						<div
							class="mb-2 border-0 border-t"
							style="border-color: var(--admin-border-default)"
						></div>

						<SystemTooltip
							title="Media Gallery"
							positioning={{ placement: isRTL ? 'left' : 'right' }}
							triggerClass="w-full"
						>
							<Button
								variant="surface"
								href="/mediagallery"
								data-preload="smart"
								onclick={handleGoToMediaGallery}
								aria-label="Go to Media Gallery"
								class="flex w-full items-center gap-1 rounded h-auto! min-h-11 py-1.5 text-xs font-bold uppercase tracking-wider bg-surface-200/80 dark:bg-surface-800 hover:bg-surface-300 dark:hover:bg-surface-700 text-surface-900 dark:text-white transition-colors {isSidebarFull
									? 'justify-start ps-4 pe-3'
									: 'flex-col justify-center px-1'}"
							>
								<iconify-icon
									icon="bi:image-fill"
									width={isSidebarFull ? 20 : 18}
									class="shrink-0 text-tertiary-500 dark:text-primary-500"
								></iconify-icon>
								<span
									class="truncate text-center {isSidebarFull
										? 'text-xs'
										: 'text-[9px] leading-tight font-bold'}"
								>
									{isSidebarFull ? 'Media Gallery' : 'Media'}
								</span>
							</Button>
						</SystemTooltip>
					</div>
				</div>
			{/if}
		{/if}
	</div>

	<!-- Plugin Pages (declarative nav) -->
	{#if pluginNavItems.length > 0}
		<div class="mt-2 w-full px-1" data-testid="sidebar-plugin-nav">
			<div class="mb-1 px-2 text-[10px] font-bold uppercase tracking-wider text-surface-500">
				Plugins
			</div>
			<div class="space-y-0.5">
				{#each pluginNavItems as item (item.id)}
					<SystemTooltip
						title={item.label}
						positioning={{ placement: isRTL ? 'left' : 'right' }}
						triggerClass="w-full"
					>
						<a
							href={item.path}
							data-sveltekit-preload-data="hover"
							data-preload={normalizeHref(item.path) === predictedNextPath ? 'smart' : undefined}
							aria-label={item.label}
							class="flex items-center gap-2 rounded px-2 py-2 text-sm no-underline! transition-colors hover:bg-surface-200/70 dark:hover:bg-surface-800"
							style="color: var(--admin-text-body)"
							onclick={() => {
								if (isMobile()) ui.toggle('leftSidebar', 'hidden');
							}}
						>
							<iconify-icon
								icon={item.icon}
								width="16"
								class="shrink-0 text-tertiary-500 dark:text-primary-500"
							></iconify-icon>
							{#if isSidebarFull}
								<span class="truncate">{item.label}</span>
							{/if}
						</a>
					</SystemTooltip>
				{/each}
			</div>
		</div>
	{/if}

	<!-- Plugin Sidebar Items (component slots + admin zones) -->
	<div class="mt-2 w-full px-1">
		<Slot name="sidebar" />
		<AdminZone zone="sidebar" />
	</div>

	<!-- Footer -->
	<div class="mb-2 mt-auto w-full">
		<div class="mb-2 border-0 border-t" style="border-color: var(--admin-border-subtle)"></div>

		<div
			class="grid w-full items-center justify-center gap-1 {isSidebarFull
				? 'grid-cols-3'
				: 'grid-cols-2'}"
			style="color: var(--admin-text-body)"
		>
			<!-- Avatar -->
			<div
				class="{isSidebarFull ? 'order-1 row-span-2' : 'order-1'} flex items-center justify-center"
			>
				<SystemTooltip
					title={applayout_userprofile()}
					positioning={{ placement: isRTL ? 'left' : 'right' }}
				>
					<a
						href={inboxUnread > 0 ? '/inbox' : '/user'}
						data-sveltekit-preload-data="hover"
						data-testid="nav-user-profile"
						onclick={handleUserClick}
						aria-label={
							(user?.username ? `${applayout_userprofile()}: ${user.username}` : 'User Profile') +
							(inboxUnread > 0 ? ` (${inboxUnread} unread)` : '')
						}
						class={
							isSidebarFull
								? 'flex w-full flex-col items-center justify-center p-1 text-center'
								: `${footerControl} no-underline!`
						}
					>
						<span class="relative mx-auto inline-flex">
							<Avatar
								src={avatarUrl}
								alt="User Avatar"
								size={isSidebarFull ? 'size-12' : 'size-8'}
								rounded="rounded-full"
								class="mx-auto"
							/>
							{#if isSidebarFull && inboxUnread > 0}
								<span
									data-testid="nav-inbox-badge"
									aria-hidden="true"
									class="absolute -top-1 -inset-e-1 flex h-5 min-w-5 items-center justify-center rounded-full border-2 border-surface-50 bg-error-500 px-1 text-[10px] font-bold leading-none text-white dark:border-surface-500/40"
								>
									{inboxUnread > 9 ? '9+' : inboxUnread}
								</span>
							{/if}
						</span>
						{#if isSidebarFull && user?.username}
							<div
								class="mt-1 w-full overflow-hidden text-ellipsis whitespace-nowrap text-center text-xs font-semibold leading-tight"
								title={user.username}
							>
								{user.username}
							</div>
						{:else if user?.username}
							<span class="sr-only">{user.username}</span>
						{/if}
					</a>
				</SystemTooltip>
			</div>

			<!-- Theme Toggle -->
			<div class="{isSidebarFull ? 'order-2' : 'order-2'} flex items-center justify-center">
				<SystemTooltip
					title={themeTooltipText}
					positioning={{ placement: isRTL ? 'left' : 'right' }}
				>
					<!-- Wrapper div needed because ThemeToggle might not forward all events/props or to serve as reliable trigger anchor -->
					<div class="flex items-center justify-center">
						<ThemeToggle
							showTooltip={false}
							variant="transparent"
							buttonClass={isSidebarFull ? 'text-surface-900 dark:text-white' : footerControl}
							iconSize={28}
						/>
					</div>
				</SystemTooltip>
			</div>

			<!-- Language Selector -->
			<div
				class="{isSidebarFull
					? 'order-3 row-span-2 px-1'
					: 'order-4'} flex items-center justify-center"
			>
				<SystemTooltip
					title={applayout_systemlanguage()}
					positioning={{ placement: isRTL ? 'left' : 'right' }}
					role={null}
					tabindex={null}
				>
					<div class="language-selector relative" data-testid="language-selector">
						<Dropdown position={isRTL ? 'left-start' : 'right-start'} class="w-56">
							{#snippet trigger()}
								<Button
									variant="ghost"
									rounded
									aria-label={`${applayout_select_language()}: ${languageTag}`}
									data-testid="language-selector-trigger"
									class={
										isSidebarFull
											? 'mb-3 flex h-12 w-12 items-center justify-center uppercase bg-(--admin-bg-chip) text-xs font-bold text-surface-900 dark:text-white hover:bg-surface-300 dark:hover:bg-surface-600'
											: `${footerControl} uppercase`
									}
								>
									{languageTag}
								</Button>
							{/snippet}

							<!-- Header to inform user about System Language context -->
							<div
								class="px-3 py-2 text-xs font-bold text-tertiary-500 dark:text-primary-500 uppercase tracking-wider text-center border-b border-surface-500/30 dark:border-surface-50 mb-1"
							>
								{applayout_systemlanguage()}
							</div>

							{#if showLanguageDropdown}
								<div class="px-2 pb-2 mb-1 border-b border-surface-500/30 dark:border-surface-50">
									<Input
										aria-label={applayout_search_language()}
										type="text"
										bind:value={searchQuery}
										placeholder={applayout_search_language()}
										inputClass="w-full rounded bg-surface-200 dark:bg-surface-800 px-3 py-2 text-sm placeholder:text-(--admin-text-muted) focus:outline-none focus-visible:ring-2 focus-visible:ring-(--admin-focus-ring) text-surface-900 dark:text-white border-none"
									/>
								</div>

								<div
									class="max-h-64 divide-y divide-surface-200 dark:divide-surface-700 overflow-y-auto"
								>
									{#each filteredLanguages as lang (lang)}
										<Button
											variant="ghost"
											class="w-full text-start px-3 py-2 flex items-center justify-between rounded-sm hover:bg-surface-200/50 dark:hover:bg-surface-800/50 text-surface-900 dark:text-surface-400"
											onclick={() => handleLanguageSelection(lang)}
										>
											<span class="text-sm font-medium text-surface-900 dark:text-surface-400">
												{getLanguageName(lang)}
											</span>
											<span
												class="text-xs font-normal text-tertiary-500 dark:text-primary-500 ms-2"
											>
												{lang.toUpperCase()}
											</span>
										</Button>
									{/each}
								</div>
							{:else}
								{#each availableLanguages.filter((l) => l !== languageTag) as lang (lang)}
									<Button
										variant="ghost"
										class="w-full text-start px-3 py-2 flex items-center justify-between rounded-sm hover:bg-surface-200/50 dark:hover:bg-surface-800/50 text-surface-900 dark:text-surface-400"
										onclick={() => handleLanguageSelection(lang)}
									>
										<span class="text-sm font-medium">{getLanguageName(lang)}</span>
										<span class="text-xs font-normal text-tertiary-500 dark:text-primary-500 ms-2">
											{lang.toUpperCase()}
										</span>
									</Button>
								{/each}
							{/if}
						</Dropdown>
					</div>
				</SystemTooltip>
			</div>

			<!-- Sign Out -->
			<div class="{isSidebarFull ? 'order-4' : 'order-3'} flex items-center justify-center">
				<SystemTooltip
					title={applayout_signout()}
					positioning={{ placement: isRTL ? 'left' : 'right' }}
				>
					<Button
						variant="transparent"
						onclick={signOut}
						type="button"
						aria-label="Sign Out"
						data-testid="sign-out-button"
						class={
							isSidebarFull
								? 'flex h-12 w-12 items-center justify-center rounded-full p-0! min-w-0'
								: footerControl
						}
					>
						<iconify-icon
							icon="uil:signout"
							width={isSidebarFull ? '32' : '28'}
							class="text-surface-900 dark:text-white"
							aria-hidden="true"
						></iconify-icon>
					</Button>
				</SystemTooltip>
			</div>

			<!-- Config -->
			<div class="{isSidebarFull ? 'order-5' : 'order-6'} flex items-center justify-center">
				<SystemTooltip
					title={applayout_systemconfiguration()}
					positioning={{ placement: isRTL ? 'left' : 'right' }}
				>
					<a
						href="/config"
						data-sveltekit-preload-data="hover"
						onclick={handleConfigClick}
						aria-label="System Configuration"
						class={
							isSidebarFull
								? 'flex min-h-10 min-w-10 items-center justify-center rounded-full hover:bg-surface-500/20'
								: `${footerControl} no-underline!`
						}
					>
						<iconify-icon
							icon="material-symbols:build-circle"
							width={isSidebarFull ? '35' : '28'}
							class={isSidebarFull ? '' : 'text-surface-900 dark:text-white'}
						></iconify-icon>
					</a>
				</SystemTooltip>
			</div>

			<!-- Version -->
			<div
				class="{isSidebarFull
					? 'order-7'
					: 'order-6 [&_a]:inline-flex! [&_a]:h-12! [&_a]:w-12! [&_a]:min-w-12! [&_a]:items-center! [&_a]:justify-center! [&_a]:rounded-full! [&_a]:border-0! [&_a]:bg-(--admin-bg-chip)! [&_a]:px-0! [&_a]:py-0! [&_a]:text-[9px]! [&_a]:leading-none! [&_a]:tracking-tight! [&_a]:text-surface-900! dark:[&_a]:text-white!'} flex items-center justify-center"
			>
				{#if versionCheckReady}
					<svelte:boundary>
						{const { default: VersionCheck } = await loadVersionCheck()}
						<VersionCheck compact={true} />
					</svelte:boundary>
				{/if}
			</div>

			<!-- Community Links (only when expanded) -->
			{#if isSidebarFull}
				<div class="order-8 flex items-center justify-center gap-1">
					<SystemTooltip
						title={applayout_discord()}
						positioning={{ placement: isRTL ? 'left' : 'right' }}
					>
						<a
							href="https://discord.gg/VrvZF6e2sC"
							target="_blank"
							rel="noopener noreferrer"
							aria-label={applayout_discord()}
							class="flex h-12 w-12 items-center justify-center rounded-full hover:bg-surface-500/20"
						>
							<iconify-icon icon="ic:baseline-discord" width="32" class=""></iconify-icon>
						</a>
					</SystemTooltip>
				</div>
			{/if}
		</div>
	</div>
</div>

<style>
	/* Sidebar width follows admin theme token (applied on layout aside) */
	:global(aside[aria-label='Left sidebar navigation']) {
		transition: width var(--admin-motion-slow, 300ms) ease-in-out;
	}

	.sidebar-root {
		max-width: var(--admin-sidebar-width, 240px);
		position: relative;
	}

	/* The old `.sidebar-root::after` 1px rule lived here. It painted a vertical
	   "white line" at the aside edge in both themes; the sidebar/main separation is
	   now carried by the surface tokens alone. */

	/* Scrollbar styling */
	.overflow-y-auto {
		scrollbar-color: var(--color-surface-500) transparent;
		scrollbar-width: thin;
	}

	.overflow-y-auto::-webkit-scrollbar {
		width: 6px;
	}

	.overflow-y-auto::-webkit-scrollbar-track {
		background: transparent;
	}

	.overflow-y-auto::-webkit-scrollbar-thumb {
		background-color: var(--color-surface-500);
		border-radius: 3px;
	}
</style>
