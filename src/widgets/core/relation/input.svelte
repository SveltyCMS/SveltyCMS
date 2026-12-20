<!--
@file src/widgets/core/relation/input.svelte
@component
**Relation Widget Input Component**

Provides entry selection interface with modal-based browsing and relationship management.
Part of the Three Pillars Architecture for widget system.

@example
<RelationInput bind:value={relationId} field={fieldDefinition} />
Interactive selector with "Select" button and clear functionality

### Props
- `field: FieldType` - Widget field definition with collection and display field config
- `value: string | string[] | null | undefined` - Entry ID(s) for relations (bindable)
- `error?: string | null` - Validation error message for display

### Features
- **Modal Selection**: Native modal integration for entry browsing
- **Single/Multi Relations**: Handles both single and array-based relations
- **Async Entry Loading**: Fetches full entry data for display preview
- **Clear Functionality**: Easy removal of selected relations with × button
- **Multilingual Display**: Shows display field in current content language
- **Loading States**: Handles async data loading with proper UX
- **Error Handling**: Accessible error display with ARIA attributes
- **Collection Filtering**: Scoped to specific collection as configured
-->

<script lang="ts">
	import { logger } from '@utils/logger';
	import { builder_remove, widget_select_entry } from '@src/paraglide/messages';
	import { locale } from '@src/stores/locale-store.svelte';
	import { showModal } from '@utils/modal.svelte';
	import { memoizeLazyLoader } from '@utils/lazy-module';
	import Button from '@components/ui/button.svelte';
	import Badge from '@components/ui/badge.svelte';
	import type { FieldType } from './';
	import { fetchRelatedEntries } from './fetch-related';

	// The picker only exists while the modal is open — keep it out of the entry bundle.
	const loadRelationModal = memoizeLazyLoader(() => import('./relation-modal.svelte'));

	let {
		field,
		value = $bindable(),
		error
	}: {
		field: FieldType;
		value: string | string[] | null | undefined;
		error?: string | null;
	} = $props();

	// Local state for the resolved entry's display text.
	let selectedEntries = $state<Record<string, any>[]>([]);
	const lang = $derived(locale.contentLanguage);

	// Stub function for fetching entry data - implement with your API
	// Fetches full entry data for display preview.
	async function fetchEntryData(ids: string[]): Promise<Record<string, any>[]> {
		if (!field.collection) return [];
		try {
			// CollectionPicker config has no typed schema output — the runtime value
			// is the target collection name (string).
			return await fetchRelatedEntries(String(field.collection), ids);
		} catch (e) {
			logger.error('[RelationInput] Failed to fetch entries:', e);
			return [];
		}
	}

	// Fetch the full entry data when the ID `value` changes.
	$effect(() => {
		const ids = Array.isArray(value) ? value : value ? [value] : [];
		if (ids.length > 0) {
			fetchEntryData(ids).then((entries) => (selectedEntries = entries));
		} else {
			selectedEntries = [];
		}
	});

	// Function to open the selection/creation modal. The dialog manager renders
	// the component slot, so a string id would never resolve (Svelte 5 dynamic
	// components must be component functions).
	async function openRelationModal() {
		const { default: RelationModal } = await loadRelationModal();
		showModal({
			component: RelationModal,
			props: {
				collectionID: String(field.collection),
				displayField: String(field.displayField || 'title'),
				multiple: Boolean(field.multiple),
				selectedIds: Array.isArray(value) ? value : value ? [value] : []
			},
			// `modalState.close(result)` resolves this callback.
			response: (selected: string[] | undefined) => {
				if (!selected) return;
				value = field.multiple ? selected : (selected[0] ?? null);
			}
		});
	}

	function removeItem(id: string) {
		if (Array.isArray(value)) {
			value = value.filter((v) => v !== id);
		} else if (value === id) {
			value = null;
		}
	}
</script>

<div class={['relation-container', error && 'invalid']}>
	<div class="flex flex-wrap gap-2">
		{#each selectedEntries as entry (entry._id)}
			<Badge variant="surface" class="flex items-center gap-2 p-2">
				<span>
					{entry[field.displayField as string]?.[lang] ||
						entry[field.displayField as string] ||
						'...'}
				</span>
				<Button
					variant="ghost"
					onclick={() => removeItem(entry._id)}
					type="button"
					aria-label={builder_remove()}
					class="p-0! min-w-0 rounded-full w-4 h-4 bg-error-500/20 text-error-500 hover:bg-error-500 hover:text-white"
				>
					<iconify-icon icon="mdi:close" width="12"></iconify-icon>
				</Button>
			</Badge>
		{/each}
	</div>

	<div class="actions mt-2">
		<Button
			onclick={openRelationModal}
			onpointerenter={() => void loadRelationModal()}
			onfocus={() => void loadRelationModal()}
			variant="primary"
			size="sm"
			leadingIcon="mdi:plus"
			aria-label={widget_select_entry()}
		>
			{field.multiple
				? 'Add Entries'
				: selectedEntries.length > 0
					? 'Change Selection'
					: 'Select Entry'}
		</Button>
	</div>

	{#if error}
		<p class="text-error-500 text-sm mt-1" role="alert">{error}</p>
	{/if}
</div>
