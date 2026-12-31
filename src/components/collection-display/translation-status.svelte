<!--
@file src/components/translation-status.svelte
@component
**Translation status component for displaying translation progress per language.**

FIXES:
1. Multi-field support - tracks all translatable fields in a collection
2. Widget-aware - properly handles widgets with multiple inputs (like SEO)
3. Field-level granularity - individual field progress tracking
4. Per-field locale records - supports `Record<Locale, string>` format with legacy string migration

@example
<TranslationStatus />
-->

<script lang="ts">
	import Button from '@components/ui/button.svelte';
	// Native UI Components
	import Dropdown from '@components/ui/dropdown.svelte';
	// Components
	import Progress from '@components/ui/progress.svelte';
	// Paraglide Messages
	import { applayout_contentlanguage, translationsstatus_completed } from '@src/paraglide/messages';
	import type { Locale } from '@src/paraglide/runtime';
	import { collections } from '@src/stores/collection-store.svelte';
	import { publicEnv } from '@src/stores/global-settings.svelte';
	import {
		contentLanguage,
		isLanguageProgress,
		translationProgress
	} from '@src/stores/locale-store.svelte';
	import { getLanguageName } from '@utils/language-utils';
	import { logger } from '@utils/logger';
	import { getFieldName } from '@utils/schema/field-utils';
	import { untrack } from 'svelte';
	import { SvelteSet } from 'svelte/reactivity';
	import { navigateSafely } from '@utils/navigation';
	import { page } from '$app/state';
	import { memoizeLazyLoader } from '@utils/lazy-module';

	// Loaded on demand: the cockpit pulls the translation workspace and is only
	// mounted after a user opens it, keeping it out of the entry-list chunk.
	const loadTranslationCockpit = memoizeLazyLoader(() => import('./translation-cockpit.svelte'));

	// State
	let isInitialized = $state(false);
	let isCockpitOpen = $state(false);
	let completionTotals = $state({ total: 0, translated: 0 });

	// Derived values
	const availableLanguages = $derived.by(() => {
		const languages = publicEnv?.AVAILABLE_CONTENT_LANGUAGES;
		if (!(languages && Array.isArray(languages))) {
			return ['en'] as Locale[];
		}
		return languages as Locale[];
	});

	const currentLanguage = $derived(contentLanguage.value);
	const currentMode = $derived(collections.mode);
	const isViewMode = $derived(currentMode === 'view');

	// Logic: In View Mode, only show *other* languages (switcher style). In Edit Mode, show all (status style).
	const dropdownLanguages = $derived.by(() => {
		if (isViewMode) {
			return availableLanguages.filter((l) => l !== currentLanguage);
		}
		return availableLanguages;
	});

	const overallPercentage = $derived.by(() => {
		const { total, translated } = completionTotals;
		return total > 0 ? Math.round((translated / total) * 100) : 0;
	});

	const showProgress = $derived(translationProgress.value?.show || completionTotals.total > 0);

	// Calculate language-specific progress
	const languageProgress = $derived.by(() => {
		const progress: Record<string, number> = {};
		const currentProgress = translationProgress.value;

		for (const lang of availableLanguages) {
			const langProgress = currentProgress?.[lang as Locale];
			if (isLanguageProgress(langProgress) && langProgress.total.size > 0) {
				progress[lang] = Math.round((langProgress.translated.size / langProgress.total.size) * 100);
			} else {
				progress[lang] = 0;
			}
		}

		return progress;
	});

	// Helper functions
	function getProgressVariant(value: number): 'primary' | 'warning' | 'error' {
		if (value >= 80) {
			return 'primary';
		}
		if (value >= 40) {
			return 'warning';
		}
		return 'error';
	}

	function getTextColor(value: number): string {
		return `text-${getProgressVariant(value)}-500`;
	}

	/**
	 * Handles complex widgets like SEO with nested language objects
	 */
	function isFieldTranslated(value: unknown): boolean {
		if (value === null || value === undefined) {
			return false;
		}

		// Handle string values (simple fields)
		if (typeof value === 'string') {
			return value.trim() !== '';
		}

		// Handle object values (complex widgets like SEO)
		// For complex widgets, value might be an object with language keys
		if (typeof value === 'object' && !Array.isArray(value)) {
			const obj = value as Record<string, any>;

			// Check if this is a language-keyed object (SEO widget pattern)
			// Look for language codes as keys (en, de, fr, etc.)
			const hasLanguageKeys = availableLanguages.some((lang) => lang in obj);

			if (hasLanguageKeys) {
				// For language-keyed objects, check if the current language has content
				const langData = obj[currentLanguage as string];
				if (!langData) {
					return false;
				}

				// Check if any required field in the language data has content
				// For SEO: check title and description
				if ('title' in langData && typeof langData.title === 'string') {
					return langData.title.trim() !== '';
				}
				if ('description' in langData && typeof langData.description === 'string') {
					return langData.description.trim() !== '';
				}
			}

			// For other objects, check if they have any meaningful content
			return Object.values(obj).some((v) => {
				if (typeof v === 'string') {
					return v.trim() !== '';
				}
				if (typeof v === 'number') {
					return true;
				}
				if (Array.isArray(v)) {
					return v.length > 0;
				}
				return false;
			});
		}

		// Handle arrays and other types
		if (Array.isArray(value)) {
			return value.length > 0;
		}
		return Boolean(value);
	}

	/**
	 * FIXED: Widget-aware field name generation
	 * Handles both simple and complex (multi-input) widgets
	 */
	type TranslatableField = {
		translated?: boolean;
		label: string;
		widget?: {
			translated?: boolean;
			getTranslatablePaths?: (baseName: string) => string[];
		};
	};

	// Updated to handle both generic widgets with simple values and multi-field widgets
	function getTranslatableFieldPath(collectionName: string, field: TranslatableField): string[] {
		const baseName = `${collectionName}.${getFieldName(field as unknown as Parameters<typeof getFieldName>[0])}`;
		// Check if widget has a custom path definition (Generic Architecture)
		if (field.widget?.getTranslatablePaths) {
			return field.widget.getTranslatablePaths(baseName);
		}

		// Fallback for simple widgets
		return [baseName];
	}

	// Initialize translation progress
	function initializeTranslationProgress(currentCollection: {
		fields: unknown[];
		name?: unknown;
		_id?: string;
	}): void {
		const newProgress: typeof translationProgress.value = { show: false };

		for (const lang of availableLanguages) {
			newProgress[lang] = {
				total: new SvelteSet<string>(),
				translated: new SvelteSet<string>()
			};
		}

		let hasTranslatableFields = false;

		// Iterate through all fields
		for (const field of currentCollection.fields as TranslatableField[]) {
			if (field.translated) {
				hasTranslatableFields = true;

				// Get all trackable paths for this field
				const fieldPaths = getTranslatableFieldPath(currentCollection.name as string, field);

				// Add each path to all languages
				for (const lang of availableLanguages) {
					const langEntry = newProgress[lang];
					if (isLanguageProgress(langEntry)) {
						fieldPaths.forEach((path) => {
							langEntry.total.add(path);
						});
					}
				}
			}
		}

		newProgress.show = hasTranslatableFields;
		translationProgress.value = newProgress;
	}

	/**
	 * Properly handles complex widgets with nested language data
	 */
	function updateTranslationProgressFromFields(
		currentCollection: { fields: unknown[]; name?: unknown },
		currentCollectionValue: Record<string, unknown>
	): void {
		const newProgress = { ...translationProgress.value };
		let hasUpdates = false;

		for (const lang of availableLanguages) {
			const originalLangProgress = newProgress[lang];
			if (!isLanguageProgress(originalLangProgress)) {
				continue;
			}

			const newTranslatedSet = new SvelteSet(originalLangProgress.translated);
			let langHasUpdates = false;

			for (const field of currentCollection.fields as TranslatableField[]) {
				if (field.translated) {
					const dbFieldName = getFieldName(
						field as unknown as Parameters<typeof getFieldName>[0],
						false
					);
					const fieldValue = currentCollectionValue[dbFieldName];

					// Get all trackable paths for this field
					const fieldPaths = getTranslatableFieldPath(currentCollection.name as string, field);

					// Check translation status for each path
					fieldPaths.forEach((fullPath) => {
						// Extract sub-field name if present (e.g., "title" from "seo.title")
						const pathParts = fullPath.split('.');
						const subFieldName = pathParts.length > 2 ? pathParts.at(-1) : null;

						let valueToCheck: unknown;

						if (subFieldName && fieldValue && typeof fieldValue === 'object') {
							// For complex widgets, check the language-specific sub-field
							const langData = (fieldValue as Record<string, unknown>)[lang];
							valueToCheck =
								langData && typeof langData === 'object'
									? (langData as Record<string, unknown>)[subFieldName]
									: undefined;
						} else if (fieldValue && typeof fieldValue === 'object' && !Array.isArray(fieldValue)) {
							// Per-field locale record: { en: "Hello", de: "Hallo" }
							const localeRecord = fieldValue as Record<string, unknown>;
							// Check if this looks like a locale-keyed object
							const hasLocaleKeys = availableLanguages.some((l) => l in localeRecord);
							if (hasLocaleKeys) {
								valueToCheck = localeRecord[lang];
							} else {
								// Non-locale object (e.g., complex widget data)
								valueToCheck = fieldValue;
							}
						} else if (typeof fieldValue === 'string') {
							// Legacy format: plain string → only translated for the first locale
							valueToCheck = lang === availableLanguages[0] ? fieldValue : '';
						} else {
							valueToCheck = fieldValue;
						}

						const isTranslated = isFieldTranslated(valueToCheck);
						const wasTranslated = originalLangProgress.translated.has(fullPath);

						if (isTranslated && !wasTranslated) {
							newTranslatedSet.add(fullPath);
							langHasUpdates = true;
						} else if (!isTranslated && wasTranslated) {
							newTranslatedSet.delete(fullPath);
							langHasUpdates = true;
						}
					});
				}
			}

			if (langHasUpdates) {
				newProgress[lang] = {
					...originalLangProgress,
					translated: newTranslatedSet
				};
				hasUpdates = true;
			}
		}

		if (hasUpdates) {
			translationProgress.value = newProgress;
			calculateCompletionTotals();
		}
	}

	// Calculate overall completion totals
	function calculateCompletionTotals(): void {
		const progress = translationProgress.value;
		let total = 0;
		let translated = 0;

		if (!progress) {
			completionTotals = { total, translated };
			return;
		}

		for (const lang of availableLanguages) {
			const langProgress = progress[lang as Locale];
			if (!isLanguageProgress(langProgress)) {
				continue;
			}
			translated += langProgress.translated.size;
			total += langProgress.total.size;
		}

		completionTotals = { total, translated };
	}

	// Dropdown positioning handled by UI Menu
	function handleLanguageChange(selectedLanguage: Locale): void {
		logger.debug(
			'[TranslationStatus] Language change:',
			contentLanguage.value,
			'→',
			selectedLanguage
		);
		contentLanguage.set(selectedLanguage);

		// Handle View Mode Navigation (previously handleViewModeLanguageChange)
		if (isViewMode) {
			const currentCollectionId = collections.active?._id;
			const currentSearch = page.url.search;

			if (currentCollectionId) {
				const newPath = `/${selectedLanguage}/${currentCollectionId}${currentSearch}`;
				navigateSafely(newPath, { replace: false, refreshAll: true });
			} else {
				const currentPath = page.url.pathname;
				const pathParts = currentPath.split('/').filter(Boolean);
				if (pathParts.length > 0) {
					pathParts[0] = selectedLanguage;
					const newPath = `/${pathParts.join('/')}${currentSearch}`;
					navigateSafely(newPath, { replace: false, refreshAll: true });
				}
			}
			return;
		}

		if (typeof window !== 'undefined') {
			const currentPath = window.location.pathname;
			const pathParts = currentPath.split('/').filter(Boolean);

			if (pathParts.length > 0) {
				pathParts[0] = selectedLanguage;
				const newPath = `/${pathParts.join('/')}${window.location.search}`;
				window.history.replaceState({}, '', newPath);
				logger.debug('[TranslationStatus] Updated URL to:', newPath);
			}

			const customEvent = new CustomEvent('languageChanged', {
				detail: { language: selectedLanguage },
				bubbles: true
			});
			window.dispatchEvent(customEvent);
			logger.debug('[TranslationStatus] Dispatched languageChanged event');
		}
	}

	// Effects
	let lastEntryId = $state<string | undefined>(undefined);
	let lastCollectionId = $state<string | undefined>(undefined);

	$effect(() => {
		const currentCollection = collections.active;
		const currentEntry = collections.activeValue as { _id?: string } | undefined;
		const entryId = currentEntry?._id;
		const collectionId = currentCollection?._id;

		const collectionChanged = collectionId !== lastCollectionId;
		const entryChanged = entryId !== lastEntryId;

		if (currentCollection?.fields && (collectionChanged || entryChanged)) {
			logger.debug('[TranslationStatus] Initializing translation progress', {
				collectionId,
				entryId,
				collectionChanged,
				entryChanged,
				mode: entryId ? 'edit' : 'create'
			});

			untrack(() => {
				isInitialized = false;
				initializeTranslationProgress(currentCollection);

				if (entryId && currentEntry && Object.keys(currentEntry).length > 0) {
					updateTranslationProgressFromFields(currentCollection, currentEntry);
				} else {
					calculateCompletionTotals();
				}

				isInitialized = true;
				lastEntryId = entryId;
				lastCollectionId = collectionId;
			});
		}
	});

	let lastCollectionValueStr = $state<string>('');
	$effect(() => {
		const currentCollection = collections.active;
		const currentCollectionValue = collections.activeValue as Record<string, unknown>;

		if (
			currentCollection?.fields &&
			currentCollectionValue &&
			Object.keys(currentCollectionValue).length > 0 &&
			isInitialized
		) {
			const currentStr = JSON.stringify(currentCollectionValue);
			if (currentStr !== lastCollectionValueStr) {
				logger.debug('[TranslationStatus] Collection value changed, updating progress');
				updateTranslationProgressFromFields(currentCollection, currentCollectionValue);
				lastCollectionValueStr = currentStr;
			}
		}
	});
</script>

<div class="translation-status-container relative inline-flex items-center text-start">
	<Dropdown position="bottom-start" class={showProgress && !isViewMode ? 'w-72' : 'w-56'}>
		{#snippet trigger()}
			<button
				type="button"
				aria-label={`Toggle language menu — ${getLanguageName(currentLanguage)}`}
				aria-haspopup="menu"
				class="flex h-10 items-center justify-center gap-1 rounded-(--admin-radius-input) border border-(--admin-border-default) bg-transparent px-2.5 text-sm text-surface-600 transition-colors hover:bg-surface-500/10 dark:text-surface-400"
			>
				<span class="font-medium lg:hidden">{currentLanguage.toUpperCase()}</span>
				<span class="font-medium hidden lg:inline">{getLanguageName(currentLanguage)}</span>
				<iconify-icon
					icon="mdi:chevron-down"
					class="h-4 w-4 transition-transform duration-200"
					aria-hidden="true"
				></iconify-icon>
			</button>
		{/snippet}

		<div
			class="px-3 py-2 text-xs font-bold text-tertiary-500 dark:text-primary-500 uppercase tracking-wider text-center border-b border-surface-500/30 dark:border-surface-50 mb-1"
		>
			{applayout_contentlanguage()}
		</div>

		{#each dropdownLanguages as lang (lang)}
			{const percentage = $derived(languageProgress[lang] || 0)}
			{const isActive = $derived(currentLanguage === lang)}

			<Button
				variant="ghost"
				class="w-full text-start p-2 flex items-center gap-2 rounded-(--admin-radius-input) transition-colors {isActive
					? 'bg-tertiary-500 dark:bg-primary-500/10 text-tertiary-500 dark:text-primary-500 font-bold'
					: 'hover:bg-surface-200/50 dark:hover:bg-surface-800/50 text-(--admin-text-muted)'}"
				onclick={() => handleLanguageChange(lang as Locale)}
				aria-label="Switch language to {getLanguageName(lang)}"
			>
				<div class="flex w-full items-center justify-between gap-2">
					<span
						class="font-medium transition-colors duration-200 {isActive
							? 'text-tertiary-500 dark:text-primary-500'
							: ''}"
					>
						<span class="md:hidden">{lang.toUpperCase()}</span>
						<span class="hidden md:inline">{getLanguageName(lang)}</span>
					</span>

					<div class="flex items-center gap-2">
						{#if !isViewMode && showProgress && translationProgress.value?.[lang as Locale]}
							<div class="flex w-32 items-center gap-2">
								<div class="flex-1">
									<Progress value={percentage} color={getProgressVariant(percentage)} />
								</div>
								<span class="min-w-8 text-end text-sm font-semibold">{percentage}%</span>
							</div>
						{:else}
							<span
								class="hidden text-xs font-normal text-tertiary-500 dark:text-primary-500 md:inline"
							>
								{lang.toUpperCase()}
							</span>
						{/if}

						{#if isActive}
							<span class="text-xs" aria-label="Current language">●</span>
						{/if}
					</div>
				</div>
			</Button>
		{/each}

		{#if !isViewMode && showProgress}
			<div class="border-t border-surface-500/30 dark:border-surface-50 my-1"></div>
			<div class="px-2 py-1.5">
				<div class="mb-1 text-center text-xs font-medium text-tertiary-500 dark:text-primary-500">
					{translationsstatus_completed()}
				</div>
				<div class="flex items-center justify-between gap-3">
					{#if overallPercentage}
						<div class="flex-1">
							<Progress
								value={overallPercentage}
								color={getProgressVariant(overallPercentage)}
								height="h-1.5"
							/>
						</div>
					{/if}
					<span class="min-w-10 text-end text-sm font-bold {getTextColor(overallPercentage)}">
						{overallPercentage}%
					</span>
				</div>
			</div>
		{/if}

		{#if !isViewMode}
			<div class="border-t border-surface-500/30 dark:border-surface-50 my-1"></div>
			<div class="px-2 py-1.5">
				<Button
					variant="outline"
					size="sm"
					class="w-full flex items-center justify-center gap-2 text-xs"
					onpointerenter={() => void loadTranslationCockpit()}
					onclick={() => {
						isCockpitOpen = true;
					}}
				>
					<iconify-icon icon="mdi:translate" width="16"></iconify-icon>
					<span>Translation Cockpit</span>
				</Button>
			</div>
		{/if}
	</Dropdown>

	{#if isCockpitOpen}
		<svelte:boundary>
			{const { default: TranslationCockpit } = await loadTranslationCockpit()}
			<TranslationCockpit bind:open={isCockpitOpen} />
			{#snippet pending()}{/snippet}
		</svelte:boundary>
	{/if}
</div>
