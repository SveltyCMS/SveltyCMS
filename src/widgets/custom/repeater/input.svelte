<!--
@file src/widgets/custom/repeater/input.svelte
@component
**Repeater Input Component**

Renders a list of forms, one for each item in the array. Supports Drag-and-Drop reordering.

@features
- **Accessible DnD**: Uses `svelte-dnd-action` for keyboard and mouse reordering.
- **Dynamic Fields**: Renders nested widgets for each item.
- **Collapsible Items**: items can be collapsed to save space.
-->

<script lang="ts">
	import WidgetLoader from '@src/components/collection-display/widget-loader.svelte';
	import {
		common_drag_reorder,
		widget_repeater_items,
		widget_repeater_remove_item,
		widget_repeater_widget_not_found
	} from '@src/paraglide/messages';
	import { widgets } from '@src/stores/widget-store.svelte';
	import { getCachedWidgetInputLoader } from '@widgets/widget-loader-registry';
	import { getFieldName } from '@utils/schema/field-utils';
	import { locale } from '@src/stores/locale-store.svelte';
	import { flip } from 'svelte/animate';
	import { untrack } from 'svelte';
	import { attachLiftAndCarry } from '@utils/media/media-lift-drag';
	import { attachDroppable } from '@thisux/sveltednd';
	import type { DragDropState } from '@thisux/sveltednd';
	import { generateUUID } from '@utils/native-utils';
	const uuidv4 = () => generateUUID();
	import type { FieldType } from './index';
	import Button from '@components/ui/button.svelte';

	interface Props {
		collectionName?: string;
		field: FieldType;
		tenantId?: string | null;
		value: Record<string, unknown>[] | null | undefined;
	}

	interface RepeaterSubField {
		db_fieldName?: string;
		label?: string;
		widget?: { Name?: string };
		type?: string;
		default?: unknown;
		width?: string;
		translated?: boolean;
	}

	interface RepeaterFieldConfig {
		fields?: RepeaterSubField[] | Record<string, RepeaterSubField>;
		addLabel?: string;
	}

	function isRepeaterSubField(value: unknown): value is RepeaterSubField {
		return Boolean(value) && typeof value === 'object';
	}

	let { field, value = $bindable([]), tenantId, collectionName }: Props = $props();
	const repeaterField = $derived(field as unknown as RepeaterFieldConfig);

	function subFieldsOf(config: RepeaterFieldConfig | undefined): RepeaterSubField[] {
		let raw = config?.fields;
		// The Collection Builder (and older presets) may persist the JSON widget
		// value as a string — parse it instead of rendering an empty row.
		if (typeof raw === 'string') {
			try {
				const parsed: unknown = JSON.parse(raw);
				raw = parsed as RepeaterFieldConfig['fields'];
			} catch {
				return [];
			}
		}
		if (Array.isArray(raw)) return raw.filter(isRepeaterSubField);
		if (raw && typeof raw === 'object') {
			return Object.values(raw).filter(isRepeaterSubField);
		}
		return [];
	}

	// Ensure value is an array and handle null/undefined safely
	$effect(() => {
		if (value === null || value === undefined || !Array.isArray(value)) {
			value = [];
		}
	});

	function getWidgetLoader(widgetName: string) {
		return getCachedWidgetInputLoader(widgetName, widgets.widgetFunctions);
	}

	// --- DnD Logic ---
	let items = $state<{ id: string; data: Record<string, unknown> }[]>([]);

	// Sync value to items
	$effect(() => {
		const safeValue = value || [];
		if (safeValue.length !== items.length) {
			items = safeValue.map((item) => ({
				id: (item._dndId as string) || uuidv4(),
				data: item
			}));
		}
	});

	// Sync items back to value
	function updateValue() {
		if (!value) return;
		value = items.map((i) => i.data);
	}

	function handleRepeaterDrop(state: DragDropState<{ id: string; data: Record<string, unknown> }>) {
		const dragged = state.draggedItem;
		if (!dragged) return;
		const fromIndex = items.findIndex((i) => i.id === dragged.id);
		if (fromIndex < 0) return;

		const targetEl = state.targetElement?.closest('[data-item-id]') as HTMLElement | null;
		const targetItemId = targetEl?.dataset?.itemId;

		if (targetItemId && targetItemId === dragged.id) return;

		let targetIndex: number;
		if (targetItemId) {
			targetIndex = items.findIndex((i) => i.id === targetItemId);
			if (targetIndex >= 0 && state.dropPosition === 'after') targetIndex++;
		} else {
			targetIndex = items.length;
		}
		if (targetIndex < 0) targetIndex = items.length;
		targetIndex = Math.max(0, Math.min(targetIndex, items.length));

		if (fromIndex === targetIndex) return;
		const newItems = untrack(() => {
			const copy = [...items];
			const [movedItem] = copy.splice(fromIndex, 1);
			const adjusted = fromIndex < targetIndex ? targetIndex - 1 : targetIndex;
			copy.splice(adjusted, 0, movedItem);
			return copy;
		});
		items = newItems;
		updateValue();
	}

	function addItem() {
		const newItemId = uuidv4();
		const newItemData: Record<string, unknown> = { _dndId: newItemId };

		// Initialize fields with defaults if possible, safely skipping malformed sub-fields
		for (const f of subFieldsOf(repeaterField)) {
			const name = f.db_fieldName || getFieldName(f as Parameters<typeof getFieldName>[0]);
			if (!name) continue;
			const initial = f.default !== undefined ? f.default : '';
			// A translated sub-field binds a locale record (the Input reads
			// `value[locale]`); seeding a scalar hides the default and leaves the
			// new row looking empty until typed into.
			newItemData[name] = f.translated
				? { [locale.contentLanguage]: initial }
				: f.default !== undefined
					? f.default
					: null;
		}

		items = [...items, { id: newItemId, data: newItemData }];
		updateValue();
	}

	function removeItem(id: string) {
		items = items.filter((i) => i.id !== id);
		updateValue();
	}

	function moveItem(index: number, direction: -1 | 1) {
		const targetIndex = index + direction;
		if (targetIndex < 0 || targetIndex >= items.length) return;
		const copy = [...items];
		const [movedItem] = copy.splice(index, 1);
		copy.splice(targetIndex, 0, movedItem);
		items = copy;
		updateValue();
	}

	// Helper specific to formatting labels for collapsed items (e.g. show first field)
	function getItemLabel(itemData: Record<string, unknown>, index: number) {
		const fields = subFieldsOf(repeaterField);
		if (fields.length > 0) {
			// Try to find a title/name field
			const titleField = fields.find(
				(f) =>
					typeof f.label === 'string' &&
					(f.label.toLowerCase().includes('title') || f.label.toLowerCase().includes('name'))
			);
			const targetField = titleField || fields[0];
			const fieldName =
				targetField?.db_fieldName ||
				getFieldName(targetField as Parameters<typeof getFieldName>[0]);
			const val = fieldName ? itemData[fieldName] : undefined;
			if (val && typeof val === 'string') {
				return val;
			}
		}
		return `Item ${index + 1}`;
	}

	let collapsedItems = $state<Record<string, boolean>>({});

	function toggleCollapse(id: string) {
		collapsedItems[id] = !collapsedItems[id];
	}
</script>

<div class="w-full space-y-2">
	<div
		{@attach attachDroppable<{ id: string; data: Record<string, unknown> }>(() => ({
			container: 'repeater',
			callbacks: { onDrop: handleRepeaterDrop },
			direction: 'vertical' as const,
			attributes: { dragOverClass: 'bg-secondary-200' }
		}))}
		class="flex flex-col gap-2"
		role="list"
		aria-label={widget_repeater_items()}
	>
		{#each items as item, index (item.id)}
			<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
			<div
				class="rounded border border-surface-500/30 bg-surface-500/10 dark:border-surface-500/40 dark:bg-surface-800"
				style="touch-action: pan-y;"
				animate:flip={{ duration: 300 }}
				{@attach attachLiftAndCarry(() => ({
					container: 'repeater',
					dragData: item,
					keyboard: true,
					handle: '.repeater-drag-handle'
				}))}
				data-item-id={item.id}
				role="listitem"
				tabindex="0"
			>
				<!-- Header / Handle -->
				<header
					class="flex items-center justify-between border-b border-surface-500/30 p-2 dark:border-surface-500/40"
				>
					<div class="flex items-center gap-2">
						<!-- Drag Handle -->
						<button
							type="button"
							class="repeater-drag-handle min-h-6 min-w-6 cursor-grab touch-none active:cursor-grabbing p-1 inline-flex items-center justify-center text-surface-400 hover:text-primary-500 dark:hover:text-primary-400 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 rounded"
							aria-label={common_drag_reorder()}
							title={common_drag_reorder()}
						>
							<iconify-icon icon="mdi:drag" width={20}></iconify-icon>
						</button>

						<Button
							variant="ghost"
							onclick={() => toggleCollapse(item.id)}
							class="flex items-center gap-2 text-sm font-semibold"
						>
							<iconify-icon
								icon={collapsedItems[item.id] ? 'mdi:chevron-right' : 'mdi:chevron-down'}
								width="16"
							></iconify-icon>
							{getItemLabel(item.data, index)}
						</Button>
					</div>

					<div class="flex items-center gap-1">
						{#if items.length > 1}
							<Button
								variant="ghost"
								onclick={() => moveItem(index, -1)}
								disabled={index === 0}
								class="min-h-6 min-w-6 p-1 text-surface-500 hover:text-primary-500 disabled:opacity-30"
								aria-label="Move item up"
								title="Move item up"
							>
								<iconify-icon icon="mdi:arrow-up" width="16"></iconify-icon>
							</Button>
							<Button
								variant="ghost"
								onclick={() => moveItem(index, 1)}
								disabled={index === items.length - 1}
								class="min-h-6 min-w-6 p-1 text-surface-500 hover:text-primary-500 disabled:opacity-30"
								aria-label="Move item down"
								title="Move item down"
							>
								<iconify-icon icon="mdi:arrow-down" width="16"></iconify-icon>
							</Button>
						{/if}
						<Button
							variant="ghost"
							onclick={() => removeItem(item.id)}
							class="min-h-6 min-w-6 text-error-500 hover:text-error-600 p-1"
							aria-label={widget_repeater_remove_item()}
							title={widget_repeater_remove_item()}
						>
							<iconify-icon icon="mdi:delete" width="18"></iconify-icon>
						</Button>
					</div>
				</header>

				<!-- Body -->
				{#if !collapsedItems[item.id]}
					<div class="p-4 grid grid-cols-1 lg:grid-cols-2 gap-4">
						{#if repeaterField.fields}
							{#each
								subFieldsOf(repeaterField) as subField (subField.db_fieldName ?? subField.label)
							}
								{const subFieldName = $derived(
									subField.db_fieldName ||
										getFieldName(subField as Parameters<typeof getFieldName>[0])
								)}
								{const widgetName = $derived(subField.widget?.Name || subField.type || 'Input')}
								{const widgetLoader = $derived(getWidgetLoader(widgetName))}

								<div
									class="col-span-1 {subField.width ? `lg:col-span-${subField.width}` : ''} w-full"
								>
									{#if widgetLoader}
										{const subFieldLabel = $derived(
											subField.label || subFieldName.replace(/_/g, ' ')
										)}
										{#if subFieldLabel}
											<span class="mb-1 block text-xs font-medium text-(--admin-text-muted)">
												{subFieldLabel}
											</span>
										{/if}
										<!-- Bind to item.data[subFieldName] directly? item.data is reactive? Svelte 5 state needed? -->
										<!-- items is $state, so items[index].data is reactive -->
										<WidgetLoader
											loader={widgetLoader}
											field={subField as unknown as FieldType}
											bind:value={item.data[subFieldName]}
											{tenantId}
											{collectionName}
										/>
									{:else}
										<div class="text-error-500 text-xs">
											{widget_repeater_widget_not_found({ name: widgetName })}
										</div>
									{/if}
								</div>
							{/each}
						{/if}
					</div>
				{/if}
			</div>
		{/each}
	</div>

	<Button onclick={addItem} variant="primary" class="w-full sm:w-auto" leadingIcon="mdi:plus">
		{repeaterField.addLabel || 'Add Item'}
	</Button>
</div>
