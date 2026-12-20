<!--
@file src/routes/(app)/config/collectionbuilder/[action]/[...contentPath]/tabs/collection-widget/widget.svelte
@component
**The Widget component is used to display the widget form used in the CollectionWidget component**
-->
<script lang="ts">
	import { ui } from '@src/stores/ui-store.svelte';
	import {
		builder_tip_drag_reorder,
		button_edit,
		button_previous,
		button_save,
		collection_widgetfield_addFields,
		collection_widgetfield_addrequired,
		collection_widgetfield_drag,
		collection_widgetfield_collection_inputs,
		collection_widgetfield_drag_aria,
		collection_widgetfield_field_aria,
		collection_widgetfield_field_list_aria
	} from '@src/paraglide/messages';
	import {
		collections,
		setCollectionValue,
		setTargetWidget
	} from '@src/stores/collection-store.svelte';
	import { getWidgetFunction } from '@src/stores/widget-store.svelte.ts';
	// Native UI Components
	import { modalState } from '@utils/modal.svelte';
	// Using iconify-icon web component
	import { getGuiFields } from '@utils/schema/field-utils';
	import { attachDraggable, attachDroppable } from '@thisux/sveltednd';
	import type { DragDropState } from '@thisux/sveltednd';
	import { untrack } from 'svelte';
	// Stores
	import { page } from '$app/state';
	import ModalSelectWidget from './modal-select-widget.svelte';
	import ModalWidgetForm from './modal-widget-form.svelte';
	import Button from '@components/ui/button.svelte';

	interface Props {
		'on:save'?: () => void;
	}

	// Field interface
	interface Field {
		db_fieldName?: string;
		icon?: string;
		id: number;
		label: string;
		permissions: Record<string, Record<string, boolean>>;
		widget: {
			Name: string;
			key?: string;
			GuiFields?: Record<string, unknown>;
		};
		[key: string]: unknown;
	}

	const { 'on:save': onSave = () => {} }: Props = $props() as Props;

	// Extract the collection name from the URL (route param [...contentPath])
	const contentTypes = page.params.contentPath ?? '';

	// Fields state with proper typing
	let fields = $state<Field[]>(
		((collections.activeValue.fields as any[]) || []).map((field, index) => {
			const baseField = {
				id: index + 1,
				label: field.label || '',
				widget: field.widget || { Name: '', key: '' },
				permissions: field.permissions || {}
			};
			return { ...field, ...baseField };
		})
	);

	// Effect to update fields when collection value changes
	$effect.root(() => {
		fields = ((collections.activeValue.fields as any[]) || []).map((field, index) => {
			const baseField = {
				id: index + 1,
				label: field.label || '',
				widget: field.widget || { Name: '', key: '' },
				permissions: field.permissions || {}
			};
			return { ...field, ...baseField };
		});
	});

	const handleFieldDrop = (state: DragDropState<Field>) => {
		const dragged = state.draggedItem;
		if (!dragged) return;

		const fromIndex = fields.findIndex(
			(f) =>
				(f.id !== undefined && f.id === dragged.id) ||
				(Boolean(f.label) && f.label === dragged.label)
		);
		if (fromIndex < 0) return;

		// Find target item via DOM data attribute
		const targetEl = state.targetElement?.closest('[data-field-label]') as HTMLElement | null;
		const targetLabel = targetEl?.dataset?.fieldLabel;

		let targetIndex: number;
		if (targetLabel) {
			targetIndex = fields.findIndex((f) => f.label === targetLabel);
			if (targetIndex >= 0 && state.dropPosition === 'after') targetIndex++;
		} else {
			targetIndex = fields.length;
		}
		if (targetIndex < 0) targetIndex = fields.length;
		targetIndex = Math.max(0, Math.min(targetIndex, fields.length));

		if (fromIndex === targetIndex) return;

		fields = untrack(() => {
			const newFields = [...fields];
			const [movedItem] = newFields.splice(fromIndex, 1);
			const adjusted = fromIndex < targetIndex ? targetIndex - 1 : targetIndex;
			newFields.splice(adjusted, 0, movedItem);
			return newFields;
		});

		// Persist to store
		setCollectionValue({
			...collections.activeValue,
			fields
		});
	};

	// Modal 2 to Edit a selected widget
	function uniqueDbFieldName(base: string, existing: readonly string[]): string {
		const taken = new Set(existing);
		const root = base.trim() || 'field';
		let candidate = `${root}_copy`;
		let suffix = 2;
		while (taken.has(candidate)) {
			candidate = `${root}_copy_${suffix}`;
			suffix++;
		}
		return candidate;
	}

	function modalWidgetForm(selectedWidget: Field): void {
		if (selectedWidget.permissions === undefined) {
			selectedWidget.permissions = {};
		}
		setTargetWidget(selectedWidget);
		modalState.trigger(
			ModalWidgetForm as any,
			{
				title: 'Define your Widget',
				body: 'Setup your widget and then press Save.',
				value: selectedWidget
			},
			(r: Field | null) => {
				if (!r) {
					return;
				}

				// The editor signals removal/duplication with action flags. Without these
				// branches the flags were merged back into the field, so Delete kept
				// the field and Duplicate overwrote the original.
				if (r.__delete === true) {
					const remaining = fields
						.filter((widget) => widget.id !== r.id)
						.map((widget, index) => ({ ...widget, id: index + 1 }));
					fields = remaining;
					setCollectionValue({ ...collections.activeValue, fields: remaining });
					return;
				}

				if (r.__duplicate === true) {
					const sourceIndex = fields.findIndex((widget) => widget.id === r.id);
					const source = sourceIndex >= 0 ? (fields[sourceIndex] ?? r) : r;
					const copy: Field = {
						...source,
						id: fields.length + 1,
						label: `${source.label || 'Field'} (copy)`,
						db_fieldName: uniqueDbFieldName(
							String(source.db_fieldName ?? ''),
							fields.map((widget) => String(widget.db_fieldName ?? ''))
						),
						widget: {
							...source.widget,
							GuiFields: { ...source.widget.GuiFields }
						},
						permissions: { ...source.permissions }
					};
					const next = [...fields, copy];
					fields = next;
					setCollectionValue({ ...collections.activeValue, fields: next });
					return;
				}

				// Find the index of the existing widget based on its ID
				const existingIndex = fields.findIndex((widget) => widget.id === r.id);

				if (existingIndex !== -1) {
					// If the existing widget is found, update its properties
					const updatedField = { ...fields[existingIndex], ...r };
					fields = [
						...fields.slice(0, existingIndex),
						updatedField,
						...fields.slice(existingIndex + 1)
					];
					setCollectionValue({
						...collections.activeValue,
						fields
					});
				} else {
					// If the existing widget is not found, add it as a new widget
					const newField = { ...r, id: fields.length + 1 };
					fields = [...fields, newField];
					setCollectionValue({
						...collections.activeValue,
						fields
					});
				}
			}
		);
	}

	// Modal 1 to choose a widget
	function modalSelectWidget(selected?: Field): void {
		modalState.trigger(
			ModalSelectWidget as any,
			{
				title: 'Select a Widget',
				body: 'Select your widget and then press submit.',
				value: selected
			},
			(r: { selectedWidget: string } | null) => {
				if (!r) {
					return;
				}
				const { selectedWidget } = r;
				const widget = {
					widget: { key: selectedWidget, Name: selectedWidget },
					permissions: {}
				};
				setTargetWidget(widget as any);
				modalWidgetForm(widget as Field);
			}
		);
	}

	// Function to save data by sending a POST request
	async function handleCollectionSave() {
		fields = fields.map((field) => {
			const widgetInstance = getWidgetFunction(field.widget.Name);
			const guiSchema = widgetInstance?.GuiSchema;
			if (!guiSchema) {
				return field;
			}

			// Preserve existing non-primitive GuiFields content — rebuilding from an
			// empty getGuiFields() and copying only primitives silently drops any
			// array/object options stored by a widget (latent data loss).
			const previousGuiFields = field.widget.GuiFields ?? {};
			const GUI_FIELDS = getGuiFields({ key: field.widget.Name }, guiSchema as any);
			for (const [property, value] of Object.entries(field)) {
				if (typeof value !== 'object' && property !== 'id') {
					GUI_FIELDS[property] = value;
				}
			}
			// Re-merge previously stored non-primitive options (arrays, nested objects).
			for (const [property, value] of Object.entries(previousGuiFields)) {
				if (typeof value === 'object' && value !== null && GUI_FIELDS[property] === undefined) {
					GUI_FIELDS[property] = value;
				}
			}
			field.widget.GuiFields = GUI_FIELDS;
			return field;
		});

		// Update the collection fields
		setCollectionValue({
			...collections.activeValue,
			fields
		});

		onSave();
	}
</script>

<div class="flex flex-col">
	<div
		class="border border-tertiary-500/30 rounded-t-md p-2 text-center dark:border-primary-500/40"
	>
		<p>
			{collection_widgetfield_addrequired()}
			<span class="text-tertiary-500 dark:text-primary-500">{contentTypes}</span>
			{collection_widgetfield_collection_inputs()}
		</p>
		<p class="mb-2">{collection_widgetfield_drag()}</p>
	</div>
	<div
		style="max-height: 55vh !important;"
		class="overflow-y-auto"
		role="table"
		aria-label={collection_widgetfield_field_list_aria()}
	>
		<section class="my-1 w-full" role="list" aria-label={collection_widgetfield_field_list_aria()}>
			{#each fields as field (field.id)}
				<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
				<div
					{@attach attachDraggable(() => ({
						container: 'widget-fields',
						dragData: field,
						handle: '.field-drag-handle',
						keyboard: true
					}))}
					{@attach attachDroppable(() => ({
						container: 'widget-fields',
						callbacks: {
							onDrop: (s) => handleFieldDrop(s as DragDropState<Field>)
						},
						direction: 'vertical' as const,
						attributes: { dragOverClass: 'bg-secondary-200' }
					}))}
					data-field-label={field.label}
					class="border border-surface-500/30 my-2 grid w-full grid-cols-6 items-center rounded p-1 text-start text-(--admin-text-body) hover:bg-surface-500/10 dark:border-surface-500/40"
					role="listitem"
					tabindex="0"
					aria-label={collection_widgetfield_field_aria({ label: field.label })}
				>
					<div class="flex items-center gap-1" role="cell">
						<Button
							type="button"
							variant="transparent"
							size="sm"
							data-testid={`collection-field-drag-${field.id}`}
							class="field-drag-handle h-auto! min-w-0! cursor-grab p-1! text-(--admin-text-muted) active:cursor-grabbing hover:text-(--admin-text-muted) dark:hover:text-(--admin-text-muted)"
							aria-label={collection_widgetfield_drag_aria({ label: field.label })}
							title={builder_tip_drag_reorder()}
						>
							<iconify-icon icon="mdi:drag" width="20"></iconify-icon>
						</Button>
						<div
							class="inline-flex items-center justify-center font-bold uppercase tracking-wider text-[10px] h-8 w-8 rounded-full bg-tertiary-500/10 text-tertiary-500 dark:bg-primary-500/20 dark:text-primary-400"
						>
							{field.id}
						</div>
					</div>

					<div role="cell" class="flex justify-center">
						<iconify-icon
							icon={field.icon}
							width="24"
							class="text-tertiary-500 dark:text-primary-500"
						></iconify-icon>
					</div>
					<div class="font-bold text-(--admin-text-body) dark:text-primary-500" role="cell">
						{field.label}
					</div>
					<div class=" " role="cell">{field?.db_fieldName ? field.db_fieldName : '-'}</div>
					<div class=" " role="cell">{field.widget?.key}</div>

					<div role="cell" class="flex justify-end">
						<Button
							variant="ghost"
							type="button"
							onclick={() => modalWidgetForm(field)}
							data-testid={`collection-field-edit-${field.id}`}
							aria-label={button_edit()}
							class="p-0! min-w-0 ms-auto"
						>
							<iconify-icon icon="ic:baseline-edit" width={24}></iconify-icon>
						</Button>
					</div>
				</div>
			{/each}
		</section>
	</div>
	<div>
		<div class="mt-2 flex items-center justify-center gap-3">
			<Button
				variant="tertiary"
				onclick={() => modalSelectWidget()}
				data-testid="collection-field-add"
			>
				{collection_widgetfield_addFields()}
			</Button>
		</div>
		<div class=" flex items-center justify-between">
			<Button
				variant="secondary"
				type="button"
				onclick={() => (ui.wizard.tabSetState = 1)}
				class="mt-2 justify-end"
			>
				{button_previous()}
			</Button>
			<Button
				variant="tertiary"
				type="button"
				onclick={handleCollectionSave}
				data-testid="collection-field-save"
				class="mt-2 justify-end"
			>
				{button_save()}
			</Button>
		</div>
	</div>
</div>
