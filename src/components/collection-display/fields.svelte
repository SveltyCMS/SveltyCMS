<!--
@file src/components/collection-display/fields.svelte
@component
**Fields is a core component that renders collection fields for data entry and provides revision history.**

### Features:
- **Widget Rendering**: Automatically loads and renders appropriate widgets for each field.
- **Reactivity**: Binds form data to the `collectionValue` store with real-time sync.
- **Revision History**: Displays entry revisions with compare and revert functionality.
- **Validation**: Performs field-level validation based on schema constraints.
- **Per-Field Localization**: Each translated field stores a `Record<Locale, string>`, with inline locale switching and AI translation per field.
- **AI Translation**: One-click AI translation button per field using the `/api/ai/translate` endpoint.

### Props
- `fields` (Array): The array of field instances from the collection schema.
- `revisions` (Array): Historical snapshot data for the current entry.
- `contentLanguage` (String): The language for data entry (GUI remains in systemLanguage).

### Keyboard Shortcuts
- `Alt + S`: Save currently edited entry (if focused)
-->
<script lang="ts">
	import { tick, untrack } from 'svelte';
	import AdminCard from '@components/admin-card.svelte';
	import Button from '@components/ui/button.svelte';
	import Badge from '@components/ui/badge.svelte';
	import Input from '@components/ui/input.svelte';
	import Loader from '@components/ui/loader.svelte';
	import Select from '@components/ui/select.svelte';
	import { logger } from '@utils/logger';
	import { clientJsonHeaders } from '@utils/security/client-csrf';
	import { getFieldName } from '@utils/schema/field-utils';
	import { formatDateTime, formatDate } from '@utils/format-date';
	import { isFieldRequired, isFieldVisible } from '@src/widgets/desugar-field';

	// Auth & Page data
	import { page } from '$app/state';

	const user = $derived(page.data?.user);
	const tenantId = $derived(page.data?.tenantId);
	// ENTRY-13: fields the actor may read but not write. The server load computes
	// the same predicate the write guard enforces; a denied field is disabled
	// instead of looking editable (the server would reject the save anyway).
	const fieldWriteDenied = $derived(
		new Set<string>(
			Array.isArray(page.data?.fieldWriteDenied) ? (page.data.fieldWriteDenied as string[]) : []
		)
	);

	import Tabs from '@components/ui/tabs';
	import Tooltip from '@components/ui/tooltip.svelte';
	import SystemTooltip from '@src/components/system/system-tooltip.svelte';
	import HelpIcon from '@src/components/ui/help-icon.svelte';
	import {
		applayout_version,
		button_edit,
		Fields_no_widgets_found,
		validation_fix_before_save
	} from '@src/paraglide/messages';
	import type { Locale } from '@src/paraglide/runtime';
	// Stores
	import { setCollectionValue, collections } from '@src/stores/collection-store.svelte';
	import { contentLanguage, translationProgress } from '@src/stores/locale-store.svelte';
	import type { Schema } from '@src/content/types';
	import { publicEnv } from '@src/stores/global-settings.svelte';
	import { validationStore } from '@src/stores/validation-store.svelte';
	import { toast } from '@src/stores/toast.svelte.ts';
	import { widgets } from '@src/stores/widget-store.svelte';
	import { collaborationService } from '@src/services/collaboration/collaboration-service.svelte';
	import { showConfirm } from '@utils/modal.svelte';
	import {
		getCachedWidgetInputLoader,
		prefetchWidgetLoaders
	} from '@widgets/widget-loader-registry';
	import { memoizeLazyLoader, type LazyComponent } from '@utils/lazy-module';
	import WidgetLoader from './widget-loader.svelte';
	import { CONTENT_PADDING } from './content-classes';
	import { buildFieldSkeleton } from './field-skeleton';

	import Portal from '@components/ui/portal.svelte';
	const loadRevisionDiffModal = memoizeLazyLoader(() => import('./revision-diff-modal.svelte'));

	let isDiffModalOpen = $state(false);

	// Plugin Slot System
	import { slotRegistry } from '@src/plugins/slot-registry.svelte.ts';
	import { activeInput } from '@src/stores/active-input-store.svelte';
	import { insertTokenAtSelection } from '@src/services/token/insert-token';

	// Token Picker
	function openTokenPicker(field: any, e: MouseEvent) {
		e.preventDefault();
		e.stopPropagation();

		const fieldName = getFieldName(field, false);
		const id = field.db_fieldName || fieldName;
		const container = document.getElementById(`field-container-${fieldName}`);
		const el =
			(document.getElementById(id) as HTMLInputElement | HTMLTextAreaElement | null) ??
			(container?.querySelector('input:not([type="hidden"]), textarea') as
				| HTMLInputElement
				| HTMLTextAreaElement
				| null);

		const selection = el ? { start: el.selectionStart, end: el.selectionEnd } : null;
		// The picker is a modal: read the field's text now, splice on insert.
		const baseValue = el?.value ?? '';

		if (el) {
			el.focus();
		}

		activeInput.set({
			element: el,
			field,
			onInsert: (tokenValue: string) => {
				const next = insertTokenAtSelection(baseValue, tokenValue, selection).value;
				if (field.translated) {
					const targetLocale = fieldLocaleOverrides.get(fieldName) ?? currentContentLanguage;
					const existing = currentCollectionValue[fieldName];
					const record = isLocaleRecord(existing) ? { ...existing } : {};
					record[targetLocale] = next;
					currentCollectionValue[fieldName] = record;
				} else {
					currentCollectionValue[fieldName] = next;
				}
				if (el) {
					el.value = next;
					el.dispatchEvent(new Event('input', { bubbles: true }));
					el.dispatchEvent(new Event('change', { bubbles: true }));
				}
				syncFieldToStore(fieldName);
			}
		});
	}
	let widgetFunctions = $derived(widgets.widgetFunctions);

	/** Field icon, or fall back to the registered widget factory Icon. */
	function resolveFieldIcon(field: {
		icon?: string;
		widget?: { Name?: string; Icon?: string };
	}): string | undefined {
		if (field.icon) return field.icon;
		if (field.widget?.Icon) return field.widget.Icon;
		const name = field.widget?.Name;
		if (!name) return undefined;
		return (widgetFunctions[name] as { Icon?: string } | undefined)?.Icon;
	}

	// --- 1. RECEIVE DATA AS PROPS ---
	let {
		collection: propCollection = null,
		fields,
		revisions = []
		// contentLanguage prop received but not directly used - widgets access contentLanguage store
	}: {
		collection?: Schema | null;
		fields?: Schema['fields'];
		revisions?: any[];
		contentLanguage?: string; // Passed for documentation, widgets use store directly
	} = $props();

	const activeCollection = $derived(propCollection ?? collections.active);

	// Get available languages (declared before the skeleton so translated fields
	// seed a defined value for every switchable locale before first render).
	let availableLanguages = $derived.by<Locale[]>(() => {
		// Wait for publicEnv to be initialized
		const languages = publicEnv?.AVAILABLE_CONTENT_LANGUAGES;
		if (!(languages && Array.isArray(languages))) {
			return ['en'] as Locale[];
		}
		return languages as Locale[];
	});

	// --- 2. SIMPLIFIED STATE ---
	let localTabSet = $state('0');
	let apiUrl = $state('');

	/**
	 * Seed every declared field before the first render.
	 *
	 * Widgets that declare a prop fallback (`value = $bindable([])`, e.g. Tags)
	 * throw `props_invalid_value` when the parent binds `undefined`. A create
	 * session starts from an empty store, so the skeleton must be built
	 * synchronously here — the effects below run after the first mount, which is
	 * too late for a freshly created `<Fields>` (SPA "Create" click).
	 */
	const initialFieldList: readonly unknown[] = untrack(
		() => fields ?? propCollection?.fields ?? []
	);
	const initialEntryValue = untrack(() => collections.activeValue) as
		| Record<string, unknown>
		| undefined;

	// This is form state, not fetched data, so it remains.
	let currentCollectionValue = $state<Record<string, any>>(
		buildFieldSkeleton(initialEntryValue, initialFieldList, {
			locale: untrack(() => contentLanguage.value) as string,
			locales: untrack(() => {
				const langs = new Set<string>(availableLanguages);
				langs.add(contentLanguage.value);
				return [...langs];
			}),
			isNewEntry: !initialEntryValue?._id
		})
	);

	// Revisions State (now simpler)
	let selectedRevisionId = $state('');

	/** Revision rows are persisted `content_revisions` documents (plus legacy aliases). */
	type RevisionRecord = Record<string, unknown>;

	/** One field-level entry inside a persisted revision diff. */
	type RevisionDiffChange = {
		status?: 'modified' | 'added' | 'deleted' | string;
		old?: unknown;
		new?: unknown;
		value?: unknown;
	};

	function revisionText(value: unknown): string {
		return typeof value === 'string' ? value : '';
	}

	/** `authorId` is the persisted column; `revision_by` is the legacy payload name. */
	function revisionAuthor(revision: RevisionRecord): string {
		return revisionText(revision.authorId) || revisionText(revision.revision_by);
	}

	/** `createdAt` is the persisted column; `revision_at` is the legacy payload name. */
	function revisionTimestamp(revision: RevisionRecord): string | undefined {
		return revisionText(revision.createdAt) || revisionText(revision.revision_at) || undefined;
	}

	const revisionOptions = $derived(
		revisions.map((revision: unknown) => {
			const row = (revision ?? {}) as RevisionRecord;
			const author = revisionAuthor(row);
			return {
				value: String(row._id ?? ''),
				label: `${formatDateTime(revisionTimestamp(row))} by ${author.substring(0, 8)}...`
			};
		})
	);

	// Track the last entry ID to detect when switching entries
	let lastEntryId = $state<string | undefined>(undefined);
	/** Last `collections.valueRevision` this form pulled, so a draft restore re-pulls. */
	let lastRevision = 0;

	// Track current content language for reactivity
	let currentContentLanguage = $state<Locale>(contentLanguage.value as Locale);

	// --- PER-FIELD LOCALE STATE ---
	// Maps field dbFieldName -> currently displayed locale for that field
	let fieldLocaleOverrides = $state(new Map<string, Locale>());
	// Tracks which fields have been manually overridden by the user
	let manuallyOverridden = $state(new Set<string>());
	// AI translate loading state per field
	let aiTranslatingFields = $state(new Set<string>());

	/**
	 * AI-translates a field's value from source locale to target locale.
	 */
	async function aiTranslateField(
		field: any,
		fieldName: string,
		sourceLocale: Locale,
		targetLocale: Locale
	) {
		if (aiTranslatingFields.has(fieldName)) return;
		const currentValue = currentCollectionValue[fieldName];
		let sourceText = '';
		if (typeof currentValue === 'object' && currentValue !== null && !Array.isArray(currentValue)) {
			sourceText = (currentValue as Record<string, string>)[sourceLocale] || '';
		} else if (typeof currentValue === 'string') {
			sourceText = currentValue;
		}
		if (!sourceText.trim()) {
			toast.warning(`No source text in ${sourceLocale.toUpperCase()} to translate from`);
			return;
		}

		aiTranslatingFields.add(fieldName);
		try {
			const res = await fetch('/api/ai/translate', {
				method: 'POST',
				headers: clientJsonHeaders(),
				body: JSON.stringify({
					text: sourceText,
					sourceLang: sourceLocale,
					targetLang: targetLocale,
					field: field.label || fieldName,
					collection: activeCollection?.name || 'unknown'
				})
			});
			if (!res.ok) {
				const errData = await res.json().catch(() => ({}));
				toast.error(errData.message || `Translation failed (${res.status})`);
				return;
			}
			const data = await res.json();
			if (data.translatedText) {
				// Update the per-field locale value
				let fieldValue = currentCollectionValue[fieldName];
				if (typeof fieldValue === 'object' && fieldValue !== null && !Array.isArray(fieldValue)) {
					fieldValue = { ...(fieldValue as Record<string, string>) };
				} else {
					fieldValue = { [sourceLocale]: typeof fieldValue === 'string' ? fieldValue : '' };
				}
				(fieldValue as Record<string, string>)[targetLocale] = data.translatedText;
				currentCollectionValue[fieldName] = fieldValue;
				// Update store and track translation progress
				setCollectionValue({ ...currentCollectionValue });
				const fieldPath = `${activeCollection?.name}.${fieldName}`;
				translationProgress.markFieldTranslated(targetLocale, fieldPath);
				toast.success(`Translated to ${targetLocale.toUpperCase()}`);
			} else {
				toast.warning(data.message || 'AI translation unavailable');
			}
		} catch (err) {
			logger.error('[AI Translate] Error:', err);
			toast.error('AI translation failed. Check if Ollama is running.');
		} finally {
			aiTranslatingFields.delete(fieldName);
		}
	}

	// React to contentLanguage store changes and update local state
	// This ensures widgets remount with the correct language
	$effect(() => {
		const newLang = contentLanguage.value as Locale;
		if (currentContentLanguage !== newLang) {
			currentContentLanguage = newLang;
			for (const [fieldName] of fieldLocaleOverrides) {
				if (!manuallyOverridden.has(fieldName)) {
					fieldLocaleOverrides.set(fieldName, newLang);
				}
			}
		}
	});

	// --- 3. DERIVED STATE FROM PROPS ---
	let selectedRevision = $derived(
		Array.isArray(revisions)
			? revisions.find((r: any) => r._id === selectedRevisionId) || null
			: null
	);

	// --- 4. SIMPLIFIED LOGIC ---
	let derivedFields = $derived(fields || activeCollection?.fields || []);

	function ensureFieldProperties(field: any) {
		if (!field) {
			return null;
		}
		const widgetName = field.widget?.Name || field.widget?.__widgetName || field.type || 'Input';
		return {
			...field,
			db_fieldName: field.db_fieldName || getFieldName(field, true),
			widget: { ...field.widget, Name: widgetName },
			permissions: field.permissions || {}
		};
	}

	/** Field names visible on the previous pass — used to clear stale required errors. */
	let previouslyVisibleFieldNames = new Set<string>();

	let filteredFields = $derived(
		derivedFields
			.map(ensureFieldProperties)
			.filter(Boolean)
			.filter((field: any) => {
				if (!field.permissions || page.data?.isAdmin || !user?.role) {
					return true;
				}
				const rolePermissions = field.permissions[user.role];
				return !rolePermissions || rolePermissions.read !== false;
			})
	);

	/**
	 * A native `input`/`change` event means the user touched a control. Widgets that
	 * write normalised defaults on mount do not fire one, which is exactly the
	 * distinction the dirty check needs (AUD-016): the store only turns dirty when a
	 * value differs *and* the user has interacted.
	 */
	function markUserInteraction(event: Event) {
		const target = event.target as HTMLElement | null;
		if (target?.closest('input, textarea, select, [contenteditable="true"]')) {
			collections.markInteracted();
		}
	}

	/** Field-level store patch — avoids full-object JSON.stringify on every keystroke. */
	function syncFieldToStore(fieldName: string) {
		// Build from the local (normalised) form, not the raw entry: the change
		// baseline is the normalised object, so a patch built from the raw entry
		// differed from it on mount and reported "Unsaved changes" before the
		// user typed anything (AUD-016).
		const patch = { ...currentCollectionValue };
		setCollectionValue(patch);
		collections.compareWithCurrent(patch);
		if (collaborationService.isCollaborative) {
			collaborationService.updateField(fieldName, currentCollectionValue[fieldName]);
		}
	}

	// Pull global store → local only when entry identity changes (not on every edit)
	// Also normalizes legacy plain-string values for translated fields — the
	// migration previously ran INSIDE the template (state writes in template
	// expressions are forbidden by Svelte: they cause unstable re-renders that
	// end in effect_update_depth_exceeded).
	//
	// The change-tracking baseline is the NORMALISED object, not the raw entry:
	// widgets write defaults back on mount, so a raw snapshot made a freshly
	// opened entry differ from its own form and the status panel said "Unsaved
	// changes" before anyone typed (AUD-016).
	$effect(() => {
		const global = collections.activeValue as Record<string, unknown> | undefined;
		const globalId = global?._id as string | undefined;
		// A wholesale replacement (draft restore) keeps the same id, so the effect
		// must also re-pull when the store says its value was replaced.
		const revision = collections.valueRevision;

		if (globalId && (globalId !== lastEntryId || revision !== lastRevision)) {
			const normalized = applyFieldDefaults({ ...global }, false);
			currentCollectionValue = normalized;
			lastEntryId = globalId;
			lastRevision = revision;
			collections.setInitialSnapshot(normalized);
			return;
		}

		if (!(globalId || lastEntryId) && global && Object.keys(global).length > 0) {
			const normalized = applyFieldDefaults({ ...global }, true);
			currentCollectionValue = normalized;
			lastRevision = revision;
			collections.setInitialSnapshot(normalized);
		}
	});

	/**
	 * Render-safe check: translated field values must be plain records before
	 * the template chains into `[fieldLocale]` (guards against uninitialized or
	 * legacy-string values on the first render).
	 */
	function isLocaleRecord(value: unknown): value is Record<string, unknown> {
		return typeof value === 'object' && value !== null && !Array.isArray(value);
	}

	/** Calculates the translation completion percentage for a field across all available languages. */
	function getFieldTranslationPercentage(fieldName: string): number {
		const langs = availableLanguages;
		if (!langs || langs.length === 0) return 0;
		let filled = 0;
		for (const l of langs) {
			if (hasTranslation(fieldName, l as Locale)) {
				filled++;
			}
		}
		return Math.round((filled / langs.length) * 100);
	}

	/** Recursive check whether a value contains actual user content (ignores empty HTML tags/blank strings). */
	function isValueNonEmpty(val: unknown): boolean {
		if (val === null || val === undefined) return false;
		if (typeof val === 'string') {
			return (
				val
					.replace(/<[^>]*>/g, '')
					.replace(/&nbsp;/g, ' ')
					.trim().length > 0
			);
		}
		if (typeof val === 'number' || typeof val === 'boolean') return true;
		if (Array.isArray(val)) {
			return val.some(isValueNonEmpty);
		}
		if (typeof val === 'object') {
			const values = Object.values(val as Record<string, unknown>);
			if (values.length === 0) return false;
			return values.some(isValueNonEmpty);
		}
		return false;
	}

	/** Non-empty value for a locale — drives the per-field translation status dot. */
	function hasTranslation(fieldName: string, locale: Locale): boolean {
		const record = currentCollectionValue[fieldName];
		if (!isLocaleRecord(record)) return false;
		return isValueNonEmpty(record[locale]);
	}

	/**
	 * Migrate legacy plain-string values for translated fields into locale
	 * records ({ [locale]: value }) and, for a new entry, seed schema defaults
	 * (e.g. Select `default: "static"`). Runs outside the render path so the
	 * writes cannot re-trigger a render (see state_unsafe_mutation docs).
	 * Idempotent: only fills missing values, never overwrites user input.
	 */
	function applyFieldDefaults(data: Record<string, any>, isNewEntry: boolean): Record<string, any> {
		for (const field of filteredFields) {
			const fieldName = getFieldName(field, false);
			const value = data[fieldName];
			const defaultValue = (field as { default?: unknown }).default;

			if (field.translated) {
				if (typeof value === 'string') {
					data[fieldName] = { [currentContentLanguage]: value };
				} else if (value === null || value === undefined) {
					data[fieldName] = {
						[currentContentLanguage]: isNewEntry && defaultValue !== undefined ? defaultValue : ''
					};
				} else if (typeof value === 'object' && !Array.isArray(value)) {
					// ENTRY-09: every switchable locale needs a defined slot. Binding
					// `record[fieldLocale]` = undefined to a widget with a `$bindable`
					// fallback (Markdown's `$bindable(null)`) throws `props_invalid_value`
					// when the editor switches to a language the entry has not used yet.
					const record = value as Record<string, unknown>;
					const next: Record<string, unknown> = { ...record };
					let added = false;
					for (const lang of availableLanguages) {
						if (next[lang] === undefined) {
							next[lang] = '';
							added = true;
						}
					}
					if (next[currentContentLanguage] === undefined) {
						next[currentContentLanguage] = '';
						added = true;
					}
					if (added) data[fieldName] = next;
				}
				continue;
			}

			if (isNewEntry && (value === null || value === undefined) && defaultValue !== undefined) {
				data[fieldName] = defaultValue;
			} else if (value === undefined) {
				// Same invariant as buildFieldSkeleton(): a declared field must never
				// reach a `bind:value` as `undefined` (props_invalid_value).
				data[fieldName] = null;
			}
		}
		return data;
	}

	function normalizeTranslatedValues() {
		untrack(() => {
			applyFieldDefaults(currentCollectionValue, !currentCollectionValue?._id);
		});
	}

	/**
	 * The widget registry can populate `filteredFields` AFTER the entry loads
	 * (plugin/widget lazy init). Re-run the missing-record normalization when
	 * the field list changes so the translated bind below never chains into an
	 * uninitialized record. Idempotent and cheap — no-op once records exist.
	 */
	$effect(() => {
		if (filteredFields.length === 0) return;
		const anyEntry = Boolean(
			currentCollectionValue &&
			(currentCollectionValue?._id || Object.keys(currentCollectionValue).length > 0)
		);
		if (!anyEntry) return;
		normalizeTranslatedValues();
	});

	// --- 4b. PLUGIN SLOT LOADERS (memoized) ---
	// slot.component() must not be called inline inside {#await}: it returns a
	// fresh promise per call, so any parent re-render while a plugin tab is open
	// destroys + remounts the plugin component (effect_update_depth_exceeded).
	const slotLoaders = new Map<string, () => Promise<LazyComponent>>();
	function componentLoader(slot: {
		id: string;
		component: () => Promise<LazyComponent>;
	}): Promise<LazyComponent> {
		let loader = slotLoaders.get(slot.id);
		if (!loader) {
			loader = memoizeLazyLoader(slot.component);
			slotLoaders.set(slot.id, loader);
		}
		return loader();
	}

	// Collaboration session lifecycle — keyed on stable identity ONLY.
	// Reading entry *content* here would re-run the effect on every collab
	// write-back (yMap observer → collectionValue), and the old cleanup
	// destroyed the session on each re-run, resetting the service's idempotency
	// guard → destroy()/init() churn → effect_update_depth_exceeded.
	// `collabSessionKey` is intentionally a plain `let` (not $state) so the
	// memo write cannot re-trigger this effect.
	let collabSessionKey = '';
	$effect(() => {
		if (localTabSet !== '0') {
			if (collabSessionKey) {
				collabSessionKey = '';
				collaborationService.destroy();
			}
			return;
		}
		const coll = activeCollection;
		const entryId = collections.activeValue?._id ?? 'new';
		const key = `${coll?._id ?? ''}:${entryId}`;
		if (key === collabSessionKey) return;
		collabSessionKey = key;
		collaborationService.destroy();
		if (coll) {
			void collaborationService.init(coll, collections.activeValue ?? {});
		}
	});

	let lastPrefetchKey = $state('');
	$effect(() => {
		if (!widgets.isLoaded || filteredFields.length === 0) return;
		const key = `${lastEntryId ?? 'new'}:${filteredFields.length}`;
		if (key === lastPrefetchKey) return;
		lastPrefetchKey = key;
		const nameSet = new Set<string>();
		for (const field of filteredFields) {
			const widgetName = (field as { widget?: { Name?: string } }).widget?.Name;
			if (typeof widgetName === 'string') nameSet.add(widgetName);
		}
		const names = [...nameSet];
		prefetchWidgetLoaders(names, widgetFunctions);
	});

	// --- 5. REFACTORED REVISION LOGIC ---
	function handleRevert() {
		if (!selectedRevision?.data) {
			return;
		}
		showConfirm({
			title: 'Confirm Revert',
			body: 'Are you sure you want to revert to this version? Any unsaved changes will be lost.',
			confirmText: 'Revert',
			onConfirm: () => {
				const revertData = {
					...selectedRevision.data,
					_id: collections.activeValue?._id
				};
				// A revision may predate the current schema — stale error keys for
				// removed/renamed fields would otherwise block Save forever
				// (header-edit disables Save when ANY error key exists).
				validationStore.clearAllErrors();
				setCollectionValue(revertData);
				currentCollectionValue = revertData; // also update local state
				toast.info('Content reverted. Please save your changes.');
				localTabSet = '0';
			}
		});
	}

	// --- 6. VALIDATION LOGIC (derived required checks; widget-loader handles Valibot) ---
	const requiredFieldErrors = $derived.by(() => {
		const errors: Record<string, string> = {};
		const values = currentCollectionValue;
		for (const field of filteredFields) {
			if (!isFieldVisible(field, values)) continue;
			if (!isFieldRequired(field, values)) continue;
			const fieldName = getFieldName(field, false);
			const value = values[fieldName];
			const isEmpty =
				value === null ||
				value === undefined ||
				(typeof value === 'string' && value.trim() === '') ||
				(Array.isArray(value) && value.length === 0);
			if (isEmpty) {
				errors[fieldName] = `${field.label || fieldName} is required`;
			}
		}
		return errors;
	});

	/**
	 * Every failing field, whatever widget rendered it.
	 *
	 * Required-field errors land in `validationStore`, but only the core Input
	 * widget renders them. SEO, rich-text and Select fields therefore blocked
	 * Save with no visible reason — this summary is the shared surface, and the
	 * sidebar's disabled Save points at it via `aria-describedby`.
	 */
	const validationIssues = $derived.by(() => {
		const issues: Array<{ field: string; text: string }> = [];
		for (const [fieldName, message] of Object.entries(validationStore.errors)) {
			if (!message) continue;
			const field = filteredFields.find((f) => getFieldName(f, false) === fieldName);
			const label = field?.label || field?.db_fieldName || fieldName;
			// Required errors already name the field (`Title is required`).
			const text = message.toLowerCase().includes(label.toLowerCase())
				? message
				: `${label}: ${message}`;
			issues.push({ field: fieldName, text });
		}
		return issues;
	});

	$effect(() => {
		const errors = requiredFieldErrors;
		const fields = filteredFields;
		untrack(() => {
			const visibleNames = new Set<string>();
			for (const field of fields) {
				if (!isFieldVisible(field, currentCollectionValue)) continue;
				const fieldName = getFieldName(field, false);
				visibleNames.add(fieldName);
				if (errors[fieldName]) {
					if (validationStore.getError(fieldName) !== errors[fieldName]) {
						validationStore.setError(fieldName, errors[fieldName]);
					}
				} else if (validationStore.hasError(fieldName)) {
					validationStore.clearError(fieldName);
				}
			}
			// A field hidden by `showIf` (or no longer required by `requiredIf`) must
			// not keep a stale error that blocks save. Track the previous visible set
			// instead of reading the error store reactively (avoids clearing loops).
			for (const fieldName of previouslyVisibleFieldNames) {
				if (!visibleNames.has(fieldName) && validationStore.hasError(fieldName)) {
					validationStore.clearError(fieldName);
				}
			}
			previouslyVisibleFieldNames = visibleNames;
		});
	});

	$effect(() => {
		if (collections.activeValue?._id) {
			// The dispatcher exposes the plural `collections` namespace only; a
			// singular `/api/collection/...` is unmapped and fails closed (403).
			apiUrl = `${location.origin}/api/collections/${activeCollection?._id}/${collections.activeValue._id}`;
		}
	});

	// visual edit click-to-edit event handler
	$effect(() => {
		const handleFocusField = async (e: Event) => {
			const customEvent = e as CustomEvent<{ fieldName: string }>;
			const fieldName = customEvent.detail?.fieldName;
			if (!fieldName) return;

			// 1. Switch back to the edit tab (tab "0")
			localTabSet = '0';

			// 2. Wait for Svelte to flush DOM updates, then wait for browser paint
			await tick();
			await new Promise((resolve) => requestAnimationFrame(resolve));
			const inputEl = document.getElementById(fieldName) as HTMLElement | null;
			if (inputEl) {
				inputEl.focus();
				inputEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
			} else {
				// Fallback: search by name attribute if ID matches db_fieldName
				// Field names come from the collection schema: escape before they are
				// interpolated into an attribute selector (a name with `"` or `]`
				// would otherwise break out of the value).
				const inputByName = document.querySelector(
					`[name="${CSS.escape(fieldName)}"]`
				) as HTMLElement | null;
				if (inputByName) {
					inputByName.focus();
					inputByName.scrollIntoView({ behavior: 'smooth', block: 'center' });
				}
			}
		};

		window.addEventListener('svelty:focus-field', handleFocusField);
		return () => window.removeEventListener('svelty:focus-field', handleFocusField);
	});

	// Bidirectional live preview: merge edits from iframe back into the form
	$effect(() => {
		const handlePreviewUpdate = (e: Event) => {
			const customEvent = e as CustomEvent<{
				data: Record<string, unknown>;
				source?: string;
			}>;
			const merged = customEvent.detail?.data;
			if (!merged || typeof merged !== 'object') return;

			currentCollectionValue = { ...currentCollectionValue, ...merged };
			setCollectionValue({ ...(collections.activeValue as Record<string, unknown>), ...merged });
			collections.compareWithCurrent({
				...(collections.activeValue as Record<string, unknown>),
				...merged
			});
		};

		window.addEventListener('svelty:preview-update', handlePreviewUpdate);
		return () => window.removeEventListener('svelty:preview-update', handlePreviewUpdate);
	});

	// --- 7. PLUGIN SLOTS ---
	const entryEditSlots = $derived.by(() => {
		void slotRegistry.version;
		return slotRegistry.getSlots('entry_edit').filter(
			(slot) =>
				!slot.condition ||
				slot.condition({
					collection: activeCollection,
					entry: collections.activeValue
				})
		);
	});
</script>

<svelte:document oninputcapture={markUserInteraction} onchangecapture={markUserInteraction} />

<h1 class="sr-only">
	{activeCollection?.name ? `Edit ${activeCollection.name} Entry` : 'Edit Entry'}
</h1>

{#if collaborationService.isCollaborative && collaborationService.activeUsers.length > 0}
	<div
		class="mb-2 flex flex-wrap items-center gap-2 {CONTENT_PADDING} rounded border border-tertiary-500/30 bg-tertiary-500/10 px-3 py-1.5 text-xs dark:border-primary-500/30 dark:bg-primary-500/10"
		role="status"
		aria-live="polite"
	>
		<iconify-icon icon="mdi:account-group" width="16" aria-hidden="true"></iconify-icon>
		<span class="font-semibold">Editing together:</span>
		{#each collaborationService.activeUsers as u (u.clientId)}
			<span
				class="rounded-full px-2 py-0.5 font-medium"
				style:background="{u.color}22"
				style:color={u.color}
			>
				{u.name}{u.activeField ? ` · ${u.activeField}` : ''}
			</span>
		{/each}
	</div>
{/if}

{#if !widgets.isLoaded}
	<div class="flex h-64 flex-col items-center justify-center gap-4">
		<Loader variant="circle" width="size-12" height="size-12" ariaLabel="Initializing widgets" />
		<p class="text-surface-500">Initializing widgets...</p>
	</div>
{:else}
	<Tabs
		value={localTabSet}
		onValueChange={(e) => (localTabSet = e.value)}
		class="flex flex-1 flex-col items-center {CONTENT_PADDING} w-full min-h-0"
	>
		<Tabs.List
			class="flex w-full shrink-0 flex-nowrap gap-1 overflow-x-auto overflow-y-clip md:justify-around"
		>
			<Tabs.Trigger value="0" class="shrink-0 px-2.5 text-xs sm:px-4 sm:text-sm md:flex-1">
				<iconify-icon icon="mdi:pen" width="18" height="18" aria-hidden="true"></iconify-icon>
				{button_edit()}
			</Tabs.Trigger>

			{#if activeCollection?.revision}
				<Tabs.Trigger value="1" class="shrink-0 px-2.5 text-xs sm:px-4 sm:text-sm md:flex-1">
					<iconify-icon icon="mdi:history" width="18" height="18" aria-hidden="true"></iconify-icon>
					{applayout_version()}
					<Badge variant="secondary">{revisions.length}</Badge>
				</Tabs.Trigger>
			{/if}

			{#if user?.isAdmin}
				<Tabs.Trigger value="3" class="shrink-0 px-2.5 text-xs sm:px-4 sm:text-sm md:flex-1">
					<iconify-icon icon="mdi:api" width="18" height="18" aria-hidden="true"></iconify-icon>
					API
				</Tabs.Trigger>
			{/if}

			<!-- Plugin Slots Triggers -->
			{#each entryEditSlots as slot (slot.id)}
				<Tabs.Trigger value={slot.id} class="shrink-0 px-2.5 text-xs sm:px-4 sm:text-sm md:flex-1">
					<iconify-icon
						icon={slot.props?.icon || 'mdi:puzzle-outline'}
						width="18"
						height="18"
						aria-hidden="true"
					></iconify-icon>
					{slot.props?.label || slot.id}
				</Tabs.Trigger>
			{/each}

			<Tabs.Indicator />
		</Tabs.List>

		<Tabs.Content value="0" class="w-full">
			<div
				class="rounded border-0 bg-transparent px-0 py-2 sm:border sm:border-(--admin-border-default) sm:bg-(--admin-bg-card) sm:px-3 sm:py-3"
			>
				<div class="flex w-full flex-col gap-2.5 sm:gap-3">
					{#if validationIssues.length > 0 && validationStore.surfaced}
						<!-- Shared error surface: required-field errors also reach widgets (SEO,
						     rich text, select) that do not render their own message. -->
						<div
							id="entry-validation-summary"
							role="alert"
							aria-live="polite"
							class="mb-2 rounded border border-error-500/30 bg-error-500/10 px-3 py-2 text-xs text-error-500 dark:border-error-500/40 dark:bg-error-900/20"
						>
							<p class="mb-1 flex items-center gap-1.5 font-semibold">
								<iconify-icon
									icon="mdi:alert-circle-outline"
									width="14"
									aria-hidden="true"
								></iconify-icon>
								{validation_fix_before_save()}
							</p>
							<ul class="list-disc space-y-0.5 ps-5">
								{#each validationIssues as issue (issue.field)}
									<li>{issue.text}</li>
								{/each}
							</ul>
						</div>
					{/if}
					{#each
						filteredFields as field (field.db_fieldName || field.id || field.label || field.name)
					}
						{#if field.widget && isFieldVisible(field, currentCollectionValue)}
							{const fieldIcon = $derived(resolveFieldIcon(field))}
							{const fieldName = $derived(getFieldName(field, false))}
							{const isRequired = $derived(isFieldRequired(field, currentCollectionValue))}
							<div
								class="w-full min-w-0 space-y-1 text-start"
								id="field-container-{fieldName}"
								data-field-name={fieldName}
							>
								<div class="flex items-center justify-between gap-1 px-0.5 text-start field-label">
									<!-- Field label: widget icon → label → tooltip → required marker -->
									<div class="flex min-w-0 items-center gap-1">
										{#if fieldIcon}
											<iconify-icon
												icon={fieldIcon}
												width="18"
												class="shrink-0 text-tertiary-500 dark:text-primary-500"
												aria-hidden="true"
											></iconify-icon>
										{/if}
										<p class="inline-block truncate font-semibold capitalize">
											{field.label || field.db_fieldName}
										</p>
										{#if field.helper}
											<SystemTooltip
												title={field.helper}
												ariaLabel={field.helper}
												positioning={{ placement: 'top' }}
											>
												<HelpIcon ariaLabel={field.helper} />
											</SystemTooltip>
										{/if}
										{#if isRequired}
											<span class="text-error-500" aria-hidden="true">*</span>
										{/if}
									</div>
									<div class="flex shrink-0 items-center gap-1">
										<!-- Per-Field Locale Badge + AI Translate (language first, then token) -->
										{#if field.translated}
											{const fieldName = $derived(getFieldName(field, false))}
											{const currentFieldLocale = $derived(
												(() => {
													// Per-field override, or the global content language.
													// Pure read — mutating the $state map here (inside a
													// derived during render) is a reactivity loop.
													return fieldLocaleOverrides.get(fieldName) ?? currentContentLanguage;
												})()
											)}
											{const sourceLocale = $derived(contentLanguage.value as Locale)}
											{const isTranslating = $derived(aiTranslatingFields.has(fieldName))}
											{const isTranslated = $derived(hasTranslation(fieldName, currentFieldLocale))}
											{const percent = $derived(getFieldTranslationPercentage(fieldName))}
											<div class="flex items-center gap-1">
												<!-- Locale indicator: icon + current locale + percentage wrapped in Tooltip (pure status indicator) -->
												<Tooltip
													title={
														isTranslated
															? `${currentFieldLocale.toUpperCase()} translation present (${percent}%)`
															: `${currentFieldLocale.toUpperCase()} translation missing (${percent}%)`
													}
													positioning={{ placement: 'top', gutter: 4 }}
												>
													{#snippet children()}
														<div
															role="status"
															class="flex h-7 items-center gap-1 px-1 text-xs font-medium text-black dark:text-white"
															aria-label="Translation status for {field.label ||
															fieldName}: {currentFieldLocale.toUpperCase()} ({percent}%, {isTranslated
																? 'present'
																: 'missing'})"
															data-testid="field-locale-status"
														>
															<iconify-icon
																icon="bi:translate"
																width="14"
																class="text-black dark:text-white"
																aria-hidden="true"
															></iconify-icon>
															<span class="font-semibold text-tertiary-600 dark:text-primary-500">
																{currentFieldLocale.toUpperCase()}
															</span>
															<span
																class="text-[11px] font-medium {percent === 100
																	? 'text-success-500'
																	: percent > 0
																		? 'text-warning-500'
																		: 'text-surface-400'}"
															>
																{percent}%
															</span>
														</div>
													{/snippet}
												</Tooltip>

												<!-- AI Translate button -->
												{#if availableLanguages.length > 1 && currentFieldLocale !== sourceLocale}
													<Button
														variant="ghost"
														class="flex h-7 items-center gap-1 rounded-full px-1 text-xs transition-colors hover:bg-tertiary-500/10 dark:hover:bg-primary-500/20"
														style="color: var(--color-tertiary-500)"
														onclick={() =>
															aiTranslateField(field, fieldName, sourceLocale, currentFieldLocale)
														}
														disabled={isTranslating}
														aria-label="AI translate {field.label ||
														fieldName} from {sourceLocale.toUpperCase()} to {currentFieldLocale.toUpperCase()}"
													>
														{#if isTranslating}
															<div
																class="h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent"
															></div>
														{:else}
															<iconify-icon
																icon="mdi:auto-fix"
																width="14"
																aria-hidden="true"
															></iconify-icon>
														{/if}
													</Button>
												{/if}
											</div>
										{/if}
										<div
											id="field-header-actions-{fieldName}"
											class="flex items-center gap-1"
										></div>
										<SystemTooltip title="Insert Token">
											<Button
												variant="transparent"
												size="sm"
												type="button"
												class="h-7 w-7 p-0"
												onclick={(e: MouseEvent) => openTokenPicker(field, e)}
												aria-label="Insert token into {field.label}"
												aria-haspopup="dialog"
												data-testid="insert-token-button"
											>
												<iconify-icon
													icon="mdi:code-braces"
													width="16"
													class="font-bold text-tertiary-500 dark:text-primary-500"
												></iconify-icon>
											</Button>
										</SystemTooltip>
									</div>
								</div>

								{#if field.widget}
									{const widgetName = $derived(field.widget.Name || 'Input')}

									{const loadedWidget = $derived(
										getCachedWidgetInputLoader(widgetName, widgetFunctions)
									)}

									{#if loadedWidget}
										{const fieldName = $derived(getFieldName(field, false))}
										{const isWriteDenied = $derived(fieldWriteDenied.has(fieldName))}
										{#if field.translated}
											<!-- Per-field localization: determine locale (pure read —
                           mutating the $state map during render is a reactivity loop) -->
											{const fieldLocale = $derived(
												(() => {
													return fieldLocaleOverrides.get(fieldName) ?? currentContentLanguage;
												})()
											)}
											<!-- Legacy plain-string values are normalized on entry load
                           in normalizeTranslatedValues() — never write state from
                           inside a template expression (forbidden: causes
                           effect_update_depth_exceeded). -->
											{#key fieldName + ':' + fieldLocale}
												<!-- Render-guard: the record may not exist yet on the
                             first render after fields register (normalization
                             runs in an effect, which is post-render). A chain
                             into an uninitialized record would throw
                             "Cannot read properties of undefined". The widget
                             mounts one flush later once the record is filled. -->
												{#if isLocaleRecord(currentCollectionValue[fieldName])}
													<!-- Widget remounts when per-field locale changes -->
													<fieldset
														disabled={isWriteDenied}
														class="contents"
														data-field-write-denied={isWriteDenied ? 'true' : undefined}
														title={
															isWriteDenied
																? 'Read-only: your role may not edit this field'
																: undefined
														}
													>
														<WidgetLoader
															loader={loadedWidget}
															field={{ ...field, translated: false }}
															requiredOverride={isRequired}
															WidgetData={{}}
															bind:value={currentCollectionValue[fieldName][fieldLocale]}
															onFieldSync={() => syncFieldToStore(fieldName)}
															{tenantId}
															collectionName={activeCollection?.name}
														/>
													</fieldset>
												{/if}
											{/key}
										{:else}
											<fieldset
												disabled={isWriteDenied}
												class="contents"
												data-field-write-denied={isWriteDenied ? 'true' : undefined}
												title={
													isWriteDenied ? 'Read-only: your role may not edit this field' : undefined
												}
											>
												<WidgetLoader
													loader={loadedWidget}
													{field}
													requiredOverride={isRequired}
													WidgetData={{}}
													bind:value={currentCollectionValue[fieldName]}
													onFieldSync={() => syncFieldToStore(fieldName)}
													{tenantId}
													collectionName={activeCollection?.name}
												/>
											</fieldset>
										{/if}
									{:else if widgets.loading}
										<div class="h-10 w-full animate-pulse rounded bg-surface-500/10"></div>
									{:else}
										<p class="text-error-500">
											{Fields_no_widgets_found({ name: widgetName })}
										</p>
									{/if}
									<!-- --- END PERFORMANCE FIX --- -->
								{/if}
							</div>
						{/if}
					{/each}
				</div>
			</div>
		</Tabs.Content>
		<Tabs.Content value="1" class="w-full">
			<div class="p-4">
				{#if revisions.length === 0}
					<p class="p-4 text-center text-surface-500">No revision history found for this entry.</p>
				{:else}
					<div class="mb-4 flex items-center justify-between gap-4">
						<Select
							bind:value={selectedRevisionId}
							options={revisionOptions}
							placeholder="Select a revision to compare"
							class="grow"
						/>
						<Button
							variant="tertiary"
							onclick={handleRevert}
							disabled={!selectedRevision?.data}
							aria-label="Revert revision"
						>
							<iconify-icon icon="mdi:restore" class="me-1"></iconify-icon>
							{applayout_version()}
						</Button>
						<Button
							variant="primary"
							onclick={() => (isDiffModalOpen = true)}
							disabled={!selectedRevision?.data}
							aria-label="Show diff"
						>
							<iconify-icon icon="mdi:compare" class="me-1"></iconify-icon>
							Compare
						</Button>
					</div>

					{#if isDiffModalOpen && selectedRevision}
						<Portal>
							<div
								class="fixed inset-0 z-1000 flex items-center justify-center bg-surface-900/60 p-4 backdrop-blur-sm"
								onclick={() => (isDiffModalOpen = false)}
								onkeydown={(e) => e.key === 'Escape' && (isDiffModalOpen = false)}
								role="button"
								tabindex="-1"
							>
								<div onclick={(e) => e.stopPropagation()} role="presentation">
									<svelte:boundary>
										{const { default: RevisionDiffModal } = await loadRevisionDiffModal()}
										<RevisionDiffModal
											oldData={selectedRevision.data}
											newData={currentCollectionValue}
											fields={filteredFields}
											oldLabel={`Revision (${formatDate(revisionTimestamp(selectedRevision))})`}
											newLabel="Current Content"
											close={() => (isDiffModalOpen = false)}
										/>
										{#snippet pending()}{/snippet}
									</svelte:boundary>
								</div>
							</div>
						</Portal>
					{/if}

					<div class="rounded border p-4 dark:text-surface-50">
						<h3 class="mb-3 text-lg font-bold">Quick Preview</h3>

						{#if selectedRevision}
							{const diffObject = $derived(selectedRevision?.diff || null)}
							{#if diffObject && Object.keys(diffObject).length > 0}
								<div class="space-y-3 font-mono text-sm">
									{#each Object.entries(diffObject) as [key, change] (key)}
										{const ch = $derived(change as RevisionDiffChange)}
										<div>
											<strong class="font-bold text-(--admin-text-muted)">{key}:</strong>
											{#if ch.status === 'modified'}
												<div class="mt-1 rounded border border-error-500/30 bg-error-500/10 p-2">
													<span class="text-error-600 dark:text-error-400">
														- {JSON.stringify(ch.old)}
													</span>
												</div>
												<div
													class="mt-1 rounded border border-success-500/30 bg-tertiary-500 dark:bg-primary-500/10 p-2"
												>
													<span class="text-success-600 dark:text-success-400">
														+ {JSON.stringify(ch.new)}
													</span>
												</div>
											{:else if ch.status === 'added'}
												<div
													class="mt-1 rounded border border-success-500/30 bg-tertiary-500 dark:bg-primary-500/10 p-2"
												>
													<span class="text-success-600 dark:text-success-400">
														+ {JSON.stringify(ch.value)}
													</span>
												</div>
											{:else if ch.status === 'deleted'}
												<div class="mt-1 rounded border border-error-500/30 bg-error-500/10 p-2">
													<span class="text-error-600 dark:text-error-400">
														- {JSON.stringify(ch.value)}
													</span>
												</div>
											{/if}
										</div>
									{/each}
								</div>
							{:else if selectedRevisionId}
								<p class="text-center text-surface-500">No differences found.</p>
							{:else}
								<p class="text-center text-surface-500">Select a revision to see what's changed.</p>
							{/if}
						{:else}
							<p class="text-center text-surface-500">Select a revision to see what's changed.</p>
						{/if}
					</div>
				{/if}
			</div>
		</Tabs.Content>
		<Tabs.Content value="3" class="w-full flex-1 flex flex-col min-h-0 pb-2">
			<AdminCard class="w-full flex-1 flex flex-col min-h-0 p-3 sm:p-4 gap-3">
				<div class="shrink-0">
					<label
						for="api-url-input"
						class="mb-1.5 block text-sm font-semibold text-tertiary-500 dark:text-primary-500"
					>
						API URL
					</label>
					<div class="flex items-center gap-2">
						<Input
							id="api-url-input"
							type="text"
							class="grow space-y-0"
							inputClass="font-mono text-xs text-tertiary-500 sm:text-sm dark:text-primary-500"
							readonly
							value={apiUrl}
							aria-label="API URL"
						/>
						<Button
							variant="outline"
							onclick={() => {
								navigator.clipboard.writeText(apiUrl);
								toast.success('API URL Copied');
							}}
							class="preset-outlined-surface-500 shrink-0"
						>
							Copy
						</Button>
					</div>
				</div>
				<div
					class="flex-1 min-h-0 rounded border border-(--admin-border-default) bg-surface-900/80 dark:bg-surface-900/80 p-3 font-mono text-xs sm:text-sm text-white overflow-auto"
				>
					<pre class="whitespace-pre-wrap wrap-break-word text-tertiary-500 dark:text-primary-500">{
						JSON.stringify(collections.activeValue, null, 2)
					}</pre>
				</div>
			</AdminCard>
		</Tabs.Content>

		<!-- Plugin Slots Content -->
		{#each entryEditSlots as slot (slot.id)}
			<Tabs.Content value={slot.id} class="w-full">
				{#if localTabSet !== slot.id}
					<div class="h-40" aria-hidden="true"></div>
				{:else}
					<svelte:boundary>
						{const Component = $derived(await componentLoader(slot))}
						{#if 'default' in Component}
							<Component.default
								collection={activeCollection}
								{currentCollectionValue}
								{user}
								{tenantId}
								contentLanguage={currentContentLanguage}
								active={localTabSet === slot.id}
								{...slot.props}
							/>
						{:else}
							<Component
								collection={activeCollection}
								{currentCollectionValue}
								{user}
								{tenantId}
								contentLanguage={currentContentLanguage}
								active={localTabSet === slot.id}
								{...slot.props}
							/>
						{/if}
						{#snippet pending()}
							<div class="flex h-40 items-center justify-center">
								<div
									class="h-10 w-10 animate-spin rounded-full border-4 border-surface-500/30 border-t-primary-500"
								></div>
							</div>
						{/snippet}
						{#snippet failed(error)}
							<div class="p-4">
								<div
									class="rounded border border-error-500/50 bg-error-500/10 p-4 text-error-600 dark:bg-error-900/10 dark:text-error-500"
								>
									<h3 class="mb-2 font-bold">Plugin Error ({slot.id})</h3>
									<p>{error instanceof Error ? error.message : String(error)}</p>
								</div>
							</div>
						{/snippet}
					</svelte:boundary>
				{/if}
			</Tabs.Content>
		{/each}
	</Tabs>
{/if}
