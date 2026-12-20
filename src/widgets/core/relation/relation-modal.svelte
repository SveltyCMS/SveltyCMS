<!-- 
@file src/widgets/core/relation/relation-modal.svelte
@component
**Premium Relation Selection Modal**

Provides a sleek, searchable, and deduplicated UI for selecting related entries.
Optimized with Svelte 5 runes for sub-millisecond reactivity.

### Props
- `collectionID` (string): The target collection to select from.
- `displayField` (string): The field to show as the label for entries.
- `multiple` (boolean): Whether to allow multiple selection.
- `selectedIds` (string[]): Currently selected IDs.
-->

<script lang="ts">
	import Button from '@components/ui/button.svelte';
	import { adminFade, adminSlide } from '@utils/admin-transitions';
	import { modalState } from '@utils/modal.svelte';
	import FloatingInput from '@components/ui/floating-input.svelte';
	import {
		button_cancel,
		button_retry,
		button_save,
		widget_relation_collection_label,
		widget_relation_fetching,
		widget_relation_filter_placeholder,
		widget_relation_no_entries,
		widget_relation_select_title,
		widget_relation_selected_count
	} from '@src/paraglide/messages';
	import { toast } from '@src/stores/toast.svelte.ts';
	import { createAsyncResource } from '@utils/async-resource.svelte';
	import { SvelteSet } from 'svelte/reactivity';

	interface RelationEntry {
		_id?: string;
		id?: string;
		[key: string]: unknown;
	}

	interface Props {
		collectionID: string;
		displayField: string;
		multiple?: boolean;
		selectedIds?: string[];
	}

	let { collectionID, displayField, multiple = false, selectedIds = [] }: Props = $props();

	// State
	let searchQuery = $state('');
	const selected = new SvelteSet<string>();

	// Sync initial selection
	$effect(() => {
		selected.clear();
		for (const id of selectedIds) selected.add(id);
	});

	// Controlled Async Svelte resource: auto-aborts on unmount or collectionID change
	const entriesResource = createAsyncResource(
		() => collectionID,
		async (colId, signal): Promise<RelationEntry[]> => {
			const res = await fetch(`/api/collections/${encodeURIComponent(colId)}?limit=100`, {
				signal
			});
			const result = (await res.json()) as {
				success?: boolean;
				data?: RelationEntry[];
				message?: string;
			};
			if (res.ok && result.success) {
				return result.data ?? [];
			}
			throw new Error(result.message || 'Failed to load entries');
		},
		{
			initialData: [],
			onError: (err) => {
				const msg = err instanceof Error ? err.message : 'An error occurred while fetching entries';
				toast.error({ description: msg });
			}
		}
	);

	const entries = $derived(entriesResource.data ?? []);
	const loading = $derived(entriesResource.loading);
	const error = $derived(
		entriesResource.error
			? entriesResource.error instanceof Error
				? entriesResource.error.message
				: 'An error occurred while fetching entries'
			: null
	);

	// Deduplicated and Filtered Entries (single pass)
	const filteredEntries = $derived.by(() => {
		const seen = new Set<string>();
		const result: RelationEntry[] = [];
		const term = searchQuery.toLowerCase().trim();

		for (const entry of entries) {
			const id = entry._id ?? entry.id;
			if (!id) continue;
			const idStr = String(id);
			if (seen.has(idStr)) continue;
			seen.add(idStr);

			const label = entry[displayField] ?? idStr;
			if (!term || String(label).toLowerCase().includes(term)) {
				result.push(entry);
			}
		}
		return result;
	});

	function fetchEntries() {
		entriesResource.refresh();
	}

	function toggleSelection(id: string) {
		const idStr = String(id);
		if (multiple) {
			if (selected.has(idStr)) {
				selected.delete(idStr);
			} else {
				selected.add(idStr);
			}
		} else if (selected.has(idStr)) {
			selected.clear();
		} else {
			selected.clear();
			selected.add(idStr);
		}
	}

	function handleSave() {
		const result = Array.from(selected);
		modalState.close(result);
	}

	function handleCancel() {
		modalState.close();
	}
</script>

<div
	class="relation-modal flex flex-col gap-6 p-2 text-surface-900 dark:text-white max-h-[80vh] w-full max-w-2xl overflow-hidden"
	in:adminFade={{ duration: 200 }}
>
	<!-- Header -->
	<header class="flex items-center justify-between border-b border-surface-500/20 pb-4">
		<div class="flex flex-col gap-1">
			<h3 class="text-xl font-bold tracking-tight">{widget_relation_select_title()}</h3>
			<p class="text-sm opacity-60">
				{widget_relation_collection_label()}
				<span class="font-mono text-tertiary-500 dark:text-primary-500">{collectionID}</span>
			</p>
		</div>
		<div class="hidden sm:flex items-center gap-2">
			{#if selected.size > 0}
				<span class="preset-tonal-tertiary" transition:adminSlide={{ duration: 200, distance: 24 }}>
					{widget_relation_selected_count({ count: selected.size })}
				</span>
			{/if}
		</div>
	</header>

	<!-- Search -->
	<div class="search-area">
		<FloatingInput
			type="text"
			label="Search entries..."
			bind:value={searchQuery}
			icon="mdi:magnify"
			placeholder={widget_relation_filter_placeholder()}
			textColor="text-surface-600 dark:text-white"
		/>
	</div>

	<!-- List -->
	<div
		class="list-container relative flex-1 min-h-75 overflow-y-auto rounded border border-surface-500/20 bg-surface-500/50 p-2 dark:bg-surface-900/50"
	>
		{#if loading}
			<div class="flex h-full items-center justify-center py-12" in:adminFade>
				<div class="flex flex-col items-center gap-4">
					<iconify-icon
						icon="line-md:loading-twotone-loop"
						width="48"
						class="text-tertiary-500 dark:text-primary-500"
					></iconify-icon>
					<span class="text-sm font-medium animate-pulse">{widget_relation_fetching()}</span>
				</div>
			</div>
		{:else if error}
			<div class="flex h-full items-center justify-center py-12 text-error-500">
				<div class="flex flex-col items-center gap-2">
					<iconify-icon icon="mdi:alert-circle" width="48"></iconify-icon>
					<p>{error}</p>
					<Button variant="error" onclick={fetchEntries} size="sm" class="mt-4">
						{button_retry()}
					</Button>
				</div>
			</div>
		{:else if filteredEntries.length === 0}
			<div class="flex h-full items-center justify-center py-12 opacity-40">
				<div class="flex flex-col items-center gap-2">
					<iconify-icon icon="mdi:database-search" width="48"></iconify-icon>
					<p>{widget_relation_no_entries()}</p>
				</div>
			</div>
		{:else}
			<div class="grid grid-cols-1 gap-2 p-1">
				{#each filteredEntries as entry (entry._id || entry.id)}
					{const id = $derived(entry._id || entry.id || '')}
					{const idStr = $derived(String(id))}
					{const isSelected = $derived(selected.has(idStr))}
					<Button
						variant="outline"
						type="button"
						class="flex w-full items-center gap-3 rounded p-3 text-start transition-all duration-200 hover:bg-surface-200 dark:hover:bg-surface-800 focus-visible:ring-2 focus-visible:ring-primary-500 {isSelected
							? 'bg-tertiary-500 dark:bg-primary-500 dark:text-surface-950 text-white'
							: ''}"
						onclick={() => toggleSelection(idStr)}
					>
						<div
							class="flex h-6 w-6 items-center justify-center rounded border border-surface-500/30 bg-white/10"
						>
							{#if isSelected}
								<iconify-icon icon="fa:check" width="14" transition:adminFade></iconify-icon>
							{/if}
						</div>

						<div class="flex flex-col overflow-hidden">
							<span class="truncate font-medium">{entry[displayField] || idStr}</span>
							<span class={['truncate text-xs opacity-50 font-mono', isSelected && 'text-white']}>
								{idStr}
							</span>
						</div>
					</Button>
				{/each}
			</div>
		{/if}
	</div>

	<!-- Footer -->
	<footer class="flex items-center justify-between border-t border-surface-500/20 pt-4">
		<Button variant="outline" type="button" onclick={handleCancel}>
			{button_cancel()}
		</Button>

		<div class="flex items-center gap-3">
			<Button variant="tertiary" type="button" onclick={handleSave}>
				<iconify-icon icon="mdi:check" class="me-1"></iconify-icon>
				{button_save()}
			</Button>
		</div>
	</footer>
</div>

<style>
	.relation-modal {
		backdrop-filter: blur(16px);
	}

	/* Smooth scrollbar for the list */
	.list-container::-webkit-scrollbar {
		width: 6px;
	}
	.list-container::-webkit-scrollbar-track {
		background: transparent;
	}
	.list-container::-webkit-scrollbar-thumb {
		background: rgba(var(--color-surface-500) / 0.2);
		border-radius: 10px;
	}
	.list-container::-webkit-scrollbar-thumb:hover {
		background: rgba(var(--color-surface-500) / 0.4);
	}
</style>
