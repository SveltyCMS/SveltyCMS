<!--
@file src/components/iconify-icons-picker.svelte
@component
**Enhanced IconifyIconsPicker - Svelte 5 Optimized**

Advanced icon picker with search, pagination, and favorites.

@example
```svelte
<IconifyIconsPicker bind:iconselected />
```

### Features
- Debounced search with performance optimization
- Paginated results with smooth loading
- Multiple icon library support
- Favorite icons (in-memory)
- Recent selections history
- Keyboard navigation (Arrow keys, Enter, Escape)
- Copy icon name to clipboard
- Preview mode with size adjustment
- Full ARIA accessibility
- Reduced motion support
-->

<script lang="ts">
	import Button from '@components/ui/button.svelte';
	import FloatingInput from '@components/ui/floating-input.svelte';
	import Select from '@components/ui/select.svelte';
	import { loadIcons } from 'iconify-icon';
	import { iconpicker_placeholder } from '@src/paraglide/messages';
	import { logger } from '@utils/logger';
	import { toast } from '@src/stores/toast.svelte.ts';
	import { onDestroy, onMount } from 'svelte';
	import { quintOut } from 'svelte/easing';
	import { fade, scale, slide } from 'svelte/transition';
	import { formatNumber } from '@utils/format-date';

	// Constants
	const DEBOUNCE_MS = 300;
	const ICONS_PER_PAGE = 50;
	const DEFAULT_LIBRARY = 'ic';
	const ICONIFY_API_BASE = 'https://api.iconify.design';
	const MAX_RECENT = 10;

	// Types
	interface IconLibrary {
		author?: string;
		category?: string;
		license?: string;
		name: string;
		prefix?: string;
		total: number;
	}

	interface IconSearchResponse {
		collections: Record<string, IconLibrary>;
		icons: string[];
		limit: number;
		prefix?: string;
		start: number;
		total: number;
	}

	interface Props {
		iconselected?: string;
		/** Bindable alias so parent (e.g. InputSwitch) can bind:icon and receive updates when user picks an icon. */
		icon?: string;
		searchQuery?: string;
		showFavorites?: boolean;
		/** When true, hide the text input; user selects only by clicking icons. Shows a "Browse icons" button instead. */
		hideSearchInput?: boolean;
		/** Keep the icon browser permanently expanded inside its container (prevents modal height jumps). */
		alwaysOpen?: boolean;
		/** Hide the Selected Icon banner (useful when the parent renders its own preview). */
		hideSelectedBanner?: boolean;
		/** Tailwind height utility for the scrollable icon grid area. */
		listHeightClass?: string;
	}

	let {
		iconselected = $bindable(),
		// No fallback: a fallback makes `bind:icon={undefined}` throw (props_invalid_value)
		// for fields that have no icon yet.
		icon = $bindable(),
		searchQuery = $bindable(''),
		showFavorites = true,
		hideSearchInput = true,
		alwaysOpen = false,
		hideSelectedBanner = false,
		listHeightClass = 'h-80'
	}: Props = $props();

	// Sync icon ↔ iconselected so bind:icon from InputSwitch receives picker updates
	$effect(() => {
		if (icon !== undefined && icon !== null && icon !== iconselected) {
			iconselected = icon;
		}
	});

	// State
	let icons = $state<string[]>([]);
	let currentPage = $state(0);
	let selectedLibrary = $state(DEFAULT_LIBRARY);
	let iconLibraries = $state<Record<string, IconLibrary>>({});
	let isLoadingLibraries = $state(false);
	let searchError = $state<string | null>(null);
	let debounceTimer: ReturnType<typeof setTimeout> | null = null;
	let favorites = $state<string[]>([]);
	let recentSelections = $state<string[]>([]);
	let isLoading = $state(false);
	let activeTab = $state<'search' | 'favorites' | 'recent'>('search');
	let showDropdown = $state(false);
	let selectedIndex = $state(-1);
	let prefersReducedMotion = $state(false);
	let previewSize = $state(24);

	// Refs
	let dropdownRef = $state<HTMLDivElement | null>(null);
	let gridRef = $state<HTMLDivElement | null>(null);

	// Derived values
	// Removed unused 'hasIcons'
	const startIndex = $derived(currentPage * ICONS_PER_PAGE);
	const librariesLoaded = $derived(Object.keys(iconLibraries).length > 0);
	const hasSearchQuery = $derived(searchQuery.trim().length > 0);
	const isFavorite = $derived(favorites.includes(iconselected ?? ''));
	const hasRecent = $derived(recentSelections.length > 0);
	const hasFavorites = $derived(favorites.length > 0);

	const sortedLibraries = $derived.by(() => {
		return Object.entries(iconLibraries).sort(([, a], [, b]) => a.name.localeCompare(b.name));
	});

	let visibleLimit = $state(50);

	// Display icons based on active tab
	const displayIcons = $derived.by(() => {
		if (activeTab === 'favorites') {
			return favorites;
		}
		if (activeTab === 'recent') {
			return recentSelections;
		}

		// If searching (API results), 'icons' is usually just the current page
		// BUT if browsing (all icons), we slice.
		// Since we now use infinite scroll for everything:
		return icons.slice(0, visibleLimit);
	});

	// Intersection Observer Attachment for Infinite Scroll
	function intersectionObserverAction(node: HTMLElement) {
		const observer = new IntersectionObserver((entries) => {
			if (entries[0].isIntersecting) {
				loadMore();
			}
		});

		observer.observe(node);

		return () => {
			observer.disconnect();
		};
	}

	function loadMore() {
		// If browsing (all icons loaded), just increase visible limit
		if (icons.length > visibleLimit) {
			visibleLimit += 50;
		}
		// If searching (API pagination), fetch more
		else if (hasSearchQuery || selectedLibrary === '') {
			// Infinite scroll: request the next API page and append.
			if (!isLoading) {
				currentPage++;
				searchIcons(searchQuery, selectedLibrary, true); // true = append
			}
		}
	}

	function handleScroll() {
		// keeping this if needed for manual scroll handling, but IntersectionObserver is better
	}

	// Debounced search
	function debouncedSearch(query: string, library: string): void {
		if (debounceTimer) {
			clearTimeout(debounceTimer);
		}

		if (!query.trim()) {
			icons = [];
			isLoading = false;
			return;
		}

		isLoading = true;
		debounceTimer = setTimeout(() => {
			searchIcons(query, library);
		}, DEBOUNCE_MS);
	}

	let activeFetchControllers = new Set<AbortController>();
	let isDestroyed = false;

	async function fetchIconify<T>(
		url: string,
		label: string,
		errorMessage: string,
		timeoutMessage?: string
	): Promise<{ data: T | null; aborted: boolean }> {
		const controller = new AbortController();
		activeFetchControllers.add(controller);
		const timeout = setTimeout(() => controller.abort(), 10_000);
		try {
			const response = await fetch(url, { signal: controller.signal });
			if (!response.ok) throw new Error(`${label} error: ${response.status}`);
			const data = (await response.json()) as T;
			return isDestroyed || controller.signal.aborted
				? { data: null, aborted: true }
				: { data, aborted: false };
		} catch (error) {
			const aborted =
				isDestroyed ||
				controller.signal.aborted ||
				(error instanceof Error && error.name === 'AbortError');
			if (aborted) {
				if (!isDestroyed && timeoutMessage) searchError = timeoutMessage;
			} else {
				logger.warn(`${label} unavailable:`, error);
				searchError = errorMessage;
			}
			return { data: null, aborted };
		} finally {
			clearTimeout(timeout);
			activeFetchControllers.delete(controller);
		}
	}

	// Fetch icons from Iconify API
	async function searchIcons(query: string, library: string, append = false): Promise<void> {
		if (!query.trim()) {
			if (library && !append) await fetchCollectionIcons(library);
			return;
		}

		isLoading = true;
		searchError = null;
		try {
			const url = new URL(`${ICONIFY_API_BASE}/search`);
			url.searchParams.set('query', query);
			if (library) url.searchParams.set('prefix', library);
			url.searchParams.set('start', startIndex.toString());
			url.searchParams.set('limit', ICONS_PER_PAGE.toString());

			const { data } = await fetchIconify<IconSearchResponse>(
				url.toString(),
				'Iconify search',
				'Failed to fetch icons',
				'Search timeout - please try again'
			);
			if (!data) {
				icons = [];
				return;
			}

			if (data.icons && Array.isArray(data.icons)) {
				const newIcons = data.icons;
				if (append) {
					icons = [...icons, ...newIcons];
					visibleLimit += newIcons.length;
				} else {
					icons = newIcons;
					visibleLimit = 50;
					currentPage = 0;
				}
				await loadIcons(newIcons.map((icon) => (library ? `${library}:${icon}` : icon)));
				activeTab = 'search';
			} else if (!append) {
				icons = [];
			}
		} finally {
			isLoading = false;
		}
	}

	// Fetch all icons for a specific collection (browsing mode)
	async function fetchCollectionIcons(library: string): Promise<void> {
		isLoading = true;
		searchError = null;
		icons = [];
		try {
			const { data } = await fetchIconify<{
				uncategorized?: string[];
				categories?: Record<string, string[]>;
			}>(
				`${ICONIFY_API_BASE}/collection?prefix=${library}`,
				'Iconify collection fetch',
				'Failed to load library icons'
			);
			if (!data) return;

			const allIcons: string[] = [];
			if (data.uncategorized) allIcons.push(...data.uncategorized);
			if (data.categories) {
				for (const categoryIcons of Object.values(data.categories)) {
					allIcons.push(...categoryIcons);
				}
			}
			icons = allIcons;
			visibleLimit = 50;
		} finally {
			isLoading = false;
		}
	}

	// Fetch available icon libraries
	async function fetchIconLibraries(): Promise<void> {
		if (librariesLoaded || isLoadingLibraries) return;
		isLoadingLibraries = true;
		searchError = null;
		try {
			const { data } = await fetchIconify<Record<string, IconLibrary>>(
				`${ICONIFY_API_BASE}/collections`,
				'Iconify libraries fetch',
				'Failed to load libraries'
			);
			if (data) iconLibraries = data;
		} finally {
			isLoadingLibraries = false;
		}
	}

	// Navigation handlers

	// Icon selection
	function selectIcon(iconName: string): void {
		const fullIconName = iconName.includes(':') ? iconName : `${selectedLibrary}:${iconName}`;
		iconselected = fullIconName;
		icon = fullIconName;

		// Add to recent (avoiding duplicates)
		recentSelections = [fullIconName, ...recentSelections.filter((i) => i !== fullIconName)].slice(
			0,
			MAX_RECENT
		);

		if (!alwaysOpen) {
			showDropdown = false;
		}
		toast.success(`Icon selected: ${fullIconName}`);
	}

	// Favorites management
	function toggleFavorite(icon: string | undefined = undefined): void {
		const targetIcon = icon || iconselected;
		if (!targetIcon) {
			return;
		}

		if (favorites.includes(targetIcon)) {
			favorites = favorites.filter((i) => i !== targetIcon);
			toast.info('Removed from favorites');
		} else {
			favorites = [...favorites, targetIcon];
			toast.success('Added to favorites');
		}
	}

	// Copy icon name
	async function copyIconName(): Promise<void> {
		if (!iconselected) {
			return;
		}

		try {
			await navigator.clipboard.writeText(iconselected);
			toast.success('Icon name copied to clipboard');
		} catch (error) {
			logger.error('Copy failed:', error);
			toast.error('Failed to copy icon name');
		}
	}

	// Remove icon
	function removeIcon(): void {
		iconselected = '';
		icon = '';
		searchQuery = '';
		icons = [];
	}

	// Library change handler
	function handleLibraryChange(): void {
		currentPage = 0;
		if (hasSearchQuery) {
			searchIcons(searchQuery, selectedLibrary);
		}
	}

	// Show dropdown
	function handleFocus(): void {
		showDropdown = true;
		fetchIconLibraries();
		// If we have no icons yet, try to load something
		if (icons.length === 0) {
			if (searchQuery) {
				searchIcons(searchQuery, selectedLibrary);
			} else if (selectedLibrary) {
				fetchCollectionIcons(selectedLibrary);
			}
		}
	}

	// Close dropdown (no-op when permanently embedded via alwaysOpen)
	function handleClickOutside(event: MouseEvent): void {
		if (alwaysOpen) return;
		const target = event.target as HTMLElement;
		if (dropdownRef && !dropdownRef.contains(target)) {
			showDropdown = false;
		}
	}

	// Keyboard navigation
	function handleKeyDown(event: KeyboardEvent): void {
		if (!showDropdown && !alwaysOpen) {
			return;
		}

		const iconsToNavigate = displayIcons;

		switch (event.key) {
			case 'Escape':
				event.preventDefault();
				showDropdown = false;
				break;

			case 'ArrowDown':
				event.preventDefault();
				selectedIndex = Math.min(selectedIndex + 1, iconsToNavigate.length - 1);
				scrollToSelected();
				break;

			case 'ArrowUp':
				event.preventDefault();
				selectedIndex = Math.max(selectedIndex - 1, -1);
				scrollToSelected();
				break;

			case 'Enter':
				event.preventDefault();
				if (selectedIndex >= 0 && iconsToNavigate[selectedIndex]) {
					selectIcon(iconsToNavigate[selectedIndex]);
				}
				break;
		}
	}

	// Scroll to selected icon
	function scrollToSelected(): void {
		if (!gridRef || selectedIndex < 0) {
			return;
		}

		const selectedElement = gridRef.children[selectedIndex] as HTMLElement;
		if (selectedElement) {
			selectedElement.scrollIntoView({
				block: 'nearest',
				behavior: prefersReducedMotion ? 'auto' : 'smooth'
			});
		}
	}

	// Switch tabs
	function switchTab(tab: typeof activeTab): void {
		activeTab = tab;
		selectedIndex = -1;
	}

	// Effects
	$effect(() => {
		if (showDropdown) {
			document.addEventListener('click', handleClickOutside);
			document.addEventListener('keydown', handleKeyDown);
			return () => {
				document.removeEventListener('click', handleClickOutside);
				document.removeEventListener('keydown', handleKeyDown);
			};
		}
	});

	// Lifecycle
	onMount(() => {
		if (alwaysOpen) {
			showDropdown = true;
			fetchIconLibraries();
			if (icons.length === 0) {
				if (searchQuery) {
					searchIcons(searchQuery, selectedLibrary);
				} else if (selectedLibrary) {
					fetchCollectionIcons(selectedLibrary);
				}
			}
		}

		const mediaQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
		prefersReducedMotion = mediaQuery.matches;

		const handleChange = (e: MediaQueryListEvent) => {
			prefersReducedMotion = e.matches;
		};

		mediaQuery.addEventListener('change', handleChange);
		return () => mediaQuery.removeEventListener('change', handleChange);
	});

	onDestroy(() => {
		isDestroyed = true;
		for (const controller of activeFetchControllers) {
			controller.abort();
		}
		activeFetchControllers.clear();
		if (debounceTimer) {
			clearTimeout(debounceTimer);
		}
	});
</script>

<div class="icon-picker-container flex w-full flex-col" bind:this={dropdownRef}>
	<!-- Selected icon display (when hideSearchInput, clicking the icon opens the dropdown) -->
	{#if !hideSelectedBanner && iconselected}
		<div
			class="mb-2 flex min-w-0 flex-wrap items-center justify-between gap-2"
			in:scale={{ duration: prefersReducedMotion ? 0 : 200, easing: quintOut, start: 0.9 }}
			out:scale={{ duration: prefersReducedMotion ? 0 : 150, easing: quintOut, start: 0.9 }}
		>
			<Button
				variant="ghost"
				type="button"
				onclick={() => {
					if (hideSearchInput) {
						showDropdown = !showDropdown;
						if (showDropdown) handleFocus();
					}
				}}
				class="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded bg-surface-500/10 p-2 text-start transition-opacity hover:opacity-90 sm:gap-3 dark:bg-surface-800 {!hideSearchInput
					? 'pointer-events-none'
					: ''}"
				aria-expanded={hideSearchInput ? showDropdown : undefined}
				aria-label={hideSearchInput ? 'Change icon (click to browse)' : 'Selected icon'}
			>
				<iconify-icon
					icon={iconselected}
					width={previewSize}
					class="shrink-0 text-tertiary-500 transition-transform duration-200 hover:scale-110 dark:text-primary-500"
					aria-hidden="true"
				></iconify-icon>
				<div class="min-w-0 flex-1 overflow-hidden">
					<p class="text-xs text-surface-600 dark:text-surface-50">Selected Icon</p>
					<p class="truncate text-sm font-medium text-tertiary-500 dark:text-primary-500">
						{iconselected}
					</p>
				</div>
			</Button>

			<div class="flex shrink-0 gap-1">
				<Button
					variant="outline"
					onclick={() => toggleFavorite(iconselected)}
					type="button"
					aria-label={isFavorite ? 'Remove from favorites' : 'Add to favorites'}
					title={isFavorite ? 'Remove from favorites' : 'Add to favorites'}
					class="p-0! min-w-0 transition-all hover:scale-110"
				>
					<iconify-icon
						icon={isFavorite ? 'mdi:heart' : 'mdi:heart-outline'}
						width="22"
						class={isFavorite ? 'text-error-500' : ''}
					></iconify-icon>
				</Button>

				<Button
					variant="outline"
					onclick={copyIconName}
					type="button"
					aria-label="Copy icon name"
					title="Copy icon name"
					class="p-0! min-w-0 transition-all hover:scale-110"
				>
					<iconify-icon icon="mdi:content-copy" width="22"></iconify-icon>
				</Button>

				<Button
					variant="error"
					onclick={removeIcon}
					type="button"
					aria-label="Remove selected icon"
					title="Remove icon"
					class="p-0! min-w-0 transition-all hover:scale-110"
				>
					<iconify-icon icon="mdi:close" width="22"></iconify-icon>
				</Button>
			</div>
		</div>
	{:else if !hideSelectedBanner && hideSearchInput}
		<!-- No icon selected: clickable placeholder to open dropdown (no extra button) -->
		<Button
			variant="ghost"
			type="button"
			onclick={() => {
				showDropdown = true;
				handleFocus();
			}}
			class="flex w-full items-center justify-center gap-2 border-2 border-dashed border-surface-500/30 p-4 text-surface-500 hover:border-tertiary-500 hover:text-tertiary-500 dark:border-surface-600 dark:text-surface-400 dark:hover:border-tertiary-500"
			aria-expanded={showDropdown}
			aria-controls="icon-dropdown"
			aria-label="Choose icon"
		>
			<iconify-icon icon="mdi:image-plus" width="24"></iconify-icon>
			<span class="text-sm font-medium">Click to choose icon</span>
		</Button>
	{/if}

	<!-- Search input (when not hideSearchInput) -->
	{#if !hideSearchInput}
		<div class="relative">
			<FloatingInput
				role="combobox"
				bind:value={searchQuery}
				label={iconselected ? `Replace: ${iconselected}` : iconpicker_placeholder()}
				icon="mdi:magnify"
				onInput={() => debouncedSearch(searchQuery, selectedLibrary)}
				onfocus={handleFocus}
				inputClass="w-full pe-10 transition-all duration-200 focus:scale-[1.01] focus:shadow-lg"
				aria-label="Search icons"
				aria-controls="icon-dropdown"
				aria-haspopup="listbox"
				aria-expanded={showDropdown}
				aria-activedescendant={selectedIndex >= 0 ? `icon-option-${selectedIndex}` : undefined}
				aria-describedby={searchError ? 'search-error' : undefined}
			/>
			{#if searchQuery}
				<Button
					variant="ghost"
					type="button"
					class="absolute inset-e-2 top-1/2 -translate-y-1/2 p-0! min-w-0"
					onclick={() => {
						searchQuery = '';
						debouncedSearch('', selectedLibrary);
					}}
					aria-label="Clear search"
				>
					<iconify-icon icon="mdi:close" width="20"></iconify-icon>
				</Button>
			{/if}
		</div>
	{/if}

	<!-- Error message -->
	{#if searchError}
		<div
			id="search-error"
			class="mt-2 rounded border-s-4 border-error-500 bg-error-500/10 p-3 text-sm text-error-600 dark:bg-error-900/20 dark:text-error-400"
			role="alert"
			in:fade={{ duration: prefersReducedMotion ? 0 : 200 }}
		>
			<div class="flex items-start gap-2">
				<iconify-icon icon="mdi:alert-circle" width="18" aria-hidden="true"></iconify-icon>
				<span>{searchError}</span>
			</div>
		</div>
	{/if}

	<!-- Dropdown -->
	{#if showDropdown || alwaysOpen}
		<div
			id="icon-dropdown"
			class="mt-2 overflow-hidden rounded border border-surface-500/30 bg-surface-500/10 dark:text-surface-50 dark:bg-surface-800/60 {alwaysOpen
				? ''
				: 'shadow-2xl'}"
			role="region"
			aria-label="Icon picker dropdown"
			in:scale={{
				duration: prefersReducedMotion ? 0 : 200,
				easing: quintOut,
				start: 0.95,
				opacity: 0
			}}
			out:scale={{
				duration: prefersReducedMotion ? 0 : 150,
				easing: quintOut,
				start: 0.95,
				opacity: 0
			}}
		>
			<!-- Tabs -->
			<div class="flex border-b border-surface-500/30 dark:text-surface-50" role="tablist">
				<Button
					variant="ghost"
					type="button"
					id="icon-tab-search"
					role="tab"
					aria-selected={activeTab === 'search'}
					onclick={() => switchTab('search')}
					class="flex-1 rounded-none! border-b-2 px-4 py-3 text-sm font-medium transition-colors {activeTab ===
					'search'
						? 'border-primary-500 text-primary-600 dark:text-primary-500'
						: 'border-transparent text-surface-500 hover:text-surface-600 dark:hover:text-surface-400'}"
				>
					Search
				</Button>
				{#if showFavorites && hasFavorites}
					<Button
						variant="ghost"
						type="button"
						id="icon-tab-favorites"
						role="tab"
						aria-selected={activeTab === 'favorites'}
						onclick={() => switchTab('favorites')}
						class="flex-1 rounded-none! border-b-2 px-4 py-3 text-sm font-medium transition-colors {activeTab ===
						'favorites'
							? 'border-primary-500 text-primary-600 dark:text-primary-500'
							: 'border-transparent text-surface-500 hover:text-surface-600 dark:hover:text-surface-400'}"
					>
						Favorites ({favorites.length})
					</Button>
				{/if}
				{#if hasRecent}
					<Button
						variant="ghost"
						type="button"
						id="icon-tab-recent"
						role="tab"
						aria-selected={activeTab === 'recent'}
						onclick={() => switchTab('recent')}
						class="flex-1 rounded-none! border-b-2 px-4 py-3 text-sm font-medium transition-colors {activeTab ===
						'recent'
							? 'border-primary-500 text-primary-600 dark:text-primary-500'
							: 'border-transparent text-surface-500 hover:text-surface-600 dark:hover:text-surface-400'}"
					>
						Recent ({recentSelections.length})
					</Button>
				{/if}
			</div>

			<!-- Library selector (only for search tab) -->
			{#if activeTab === 'search'}
				<div
					class="border-b border-surface-500/30 p-4 dark:text-surface-50"
					transition:slide={{ duration: prefersReducedMotion ? 0 : 200 }}
				>
					<Select
						bind:value={selectedLibrary}
						onchange={() => {
							fetchIconLibraries();
							handleLibraryChange();
						}}
						label="Icon Library"
						placeholder="All Libraries (Global Search)"
						allowEmptySelection={true}
						disabled={isLoadingLibraries}
						options={
							!librariesLoaded
								? [{ value: DEFAULT_LIBRARY, label: 'Loading libraries...' }]
								: sortedLibraries.map(([prefix, library]) => ({
										value: prefix,
										label: `${library.name} (${prefix}) — ${formatNumber(library.total)} icons`
									}))
						}
					/>
				</div>
			{/if}

			<!-- Content -->
			<div class="{listHeightClass} overflow-y-auto p-3" onscroll={handleScroll}>
				{#if isLoading && icons.length === 0}
					<!-- Loading state (initial) -->
					<div
						class="flex justify-center py-12"
						in:fade={{ duration: prefersReducedMotion ? 0 : 200 }}
					>
						<div class="flex flex-col items-center gap-3">
							<div
								class="h-10 w-10 animate-spin rounded-full border-4 border-tertiary-500 dark:border-primary-500 border-t-transparent"
							></div>
							<p class="text-sm text-surface-600 dark:text-surface-50">Loading icons...</p>
						</div>
					</div>
				{:else if displayIcons.length > 0}
					<!-- Icon grid -->
					<div
						bind:this={gridRef}
						class="grid grid-cols-6 gap-2 sm:grid-cols-8 md:grid-cols-10"
						role="listbox"
						aria-label="Available icons"
						in:fade={{ duration: prefersReducedMotion ? 0 : 300 }}
					>
						{#each displayIcons as icon, index (icon)}
							{const fullIconName = $derived(
								icon.includes(':') ? icon : `${selectedLibrary}:${icon}`
							)}
							{const isSelectedIcon = $derived(iconselected === fullIconName)}
							<div
								onclick={() => selectIcon(icon)}
								onkeydown={(e) => {
									if (e.target !== e.currentTarget) return;
									if (e.key === 'Enter' || e.key === ' ') {
										e.preventDefault();
										selectIcon(icon);
									}
								}}
								role="option"
								aria-selected={isSelectedIcon || index === selectedIndex}
								tabindex="0"
								class="group relative flex cursor-pointer items-center justify-center rounded p-2.5 transition-all duration-150 hover:scale-105 hover:bg-tertiary-500/10 dark:hover:bg-primary-500/10 focus:outline-none focus:ring-2 focus:ring-primary-500 active:scale-95 {isSelectedIcon
									? 'bg-primary-500/10 text-tertiary-500 ring-1 ring-tertiary-500 dark:text-primary-400 dark:ring-primary-500'
									: 'text-(--admin-text-body)'} {index === selectedIndex && !isSelectedIcon
									? 'ring-2 ring-primary-500'
									: ''}"
								id={`icon-option-${index}`}
								aria-label={`Select icon ${fullIconName}`}
							>
								<iconify-icon
									icon={fullIconName}
									width="22"
									aria-hidden="true"
									class="transition-colors duration-150 group-hover:text-tertiary-500 dark:group-hover:text-primary-400"
								></iconify-icon>

								{#if activeTab === 'favorites'}
									<Button
										variant="ghost"
										onclick={(e: MouseEvent) => {
											e.stopPropagation();
											toggleFavorite(icon);
										}}
										class="absolute inset-e-0 top-0 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100 p-0! min-w-0"
										aria-label="Remove from favorites"
									>
										<iconify-icon
											icon="mdi:close-circle"
											width="16"
											class="text-error-500"
										></iconify-icon>
									</Button>
								{/if}
							</div>
						{/each}

						<!-- Infinite Scroll Loading Indicator -->
						{#if isLoading}
							<div class="col-span-full py-4 text-center">
								<iconify-icon
									icon="eos-icons:loading"
									class="animate-spin text-surface-400"
									width="24"
								></iconify-icon>
							</div>
						{/if}

						<!-- Sentinel for IntersectionObserver (infinite scroll) -->
						{#if activeTab === 'search' && !isLoading}
							<div class="col-span-full h-4" {@attach intersectionObserverAction}></div>
						{/if}
					</div>
				{:else if hasSearchQuery && activeTab === 'search'}
					<!-- No results -->
					<div
						class="flex flex-col items-center gap-3 py-12 text-center"
						in:fade={{ duration: prefersReducedMotion ? 0 : 200 }}
					>
						<iconify-icon
							icon="mdi:magnify-close"
							width="48"
							class="text-surface-400"
							aria-hidden="true"
						></iconify-icon>
						<p class="text-surface-600 dark:text-surface-50">
							No icons found for "<span class="font-medium">{searchQuery}</span>"
						</p>
					</div>
				{:else}
					<!-- Empty state -->
					<div
						class="flex flex-col items-center gap-3 py-12 text-center"
						in:fade={{ duration: prefersReducedMotion ? 0 : 200 }}
					>
						<iconify-icon
							icon={
								activeTab === 'favorites'
									? 'mdi:heart-outline'
									: activeTab === 'recent'
										? 'mdi:history'
										: 'mdi:magnify'
							}
							width="48"
							class="text-surface-400"
							aria-hidden="true"
						></iconify-icon>
						<p class="text-surface-600 dark:text-surface-50">
							{#if activeTab === 'favorites'}
								No favorite icons yet
							{:else if activeTab === 'recent'}
								No recent selections
							{:else}
								Start typing to search icons
							{/if}
						</p>
					</div>
				{/if}
			</div>
		</div>
	{/if}
</div>
