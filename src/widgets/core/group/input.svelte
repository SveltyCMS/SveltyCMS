<!--
@file src/widgets/core/group/input.svelte
@component
**Group Widget Input Component**

Renders a group of fields, allowing for nested data structures.

@example
<GroupInput {field} bind:value={groupData} />

#### Props
- `field: FieldType` - The group field configuration (must contain `fields` array)
- `value: GroupWidgetData | null | undefined` - The group data object
-->

<script lang="ts">
	import Button from '@components/ui/button.svelte';
	import WidgetLoader from '@src/components/collection-display/widget-loader.svelte';
	import {
		Fields_no_widgets_found,
		widget_group_no_fields,
		widget_group_value_missing
	} from '@src/paraglide/messages';
	import { widgets } from '@src/stores/widget-store.svelte';
	import { getCachedWidgetInputLoader } from '@widgets/widget-loader-registry';
	import { getFieldName } from '@utils/schema/field-utils';
	import type { FieldType } from './';

	interface Props {
		collectionName?: string;
		field: FieldType;
		tenantId?: string | null;
		value: Record<string, any> | null | undefined;
	}

	let { field, value = $bindable({}), tenantId, collectionName }: Props = $props();

	// Ensure value is an object
	$effect(() => {
		if (!value || typeof value !== 'object') {
			value = {};
		}
	});

	const fieldName = $derived(getFieldName(field));
	const normalizeFieldName = (f: any) => f.db_fieldName || getFieldName(f, true);

	function getWidgetLoader(widgetName: string) {
		return getCachedWidgetInputLoader(widgetName, widgets.widgetFunctions);
	}

	// Variant classes (matching Display.svelte for consistency)
	const variantClasses = {
		default: {
			container: '',
			header: 'border-b border-surface-500/30 bg-transparent dark:border-surface-500/40',
			content: 'bg-transparent pt-3'
		},
		card: {
			container:
				'rounded border border-surface-500/30 bg-white shadow-sm dark:border-surface-500/40 dark:bg-surface-800',
			header:
				'rounded-t border-b border-surface-500/30 bg-surface-500/10 dark:border-surface-600 dark:bg-surface-700',
			content: 'p-4'
		},
		bordered: {
			container: 'rounded border border-surface-500/30 dark:border-surface-600',
			header:
				'rounded-t border-b border-surface-500/30 bg-surface-500/10 dark:border-surface-600 dark:bg-surface-700',
			content: 'rounded-b bg-white p-4 dark:bg-surface-800'
		}
	};

	const variant = $derived(
		variantClasses[(field as any).variant as keyof typeof variantClasses] || variantClasses.default
	);

	// Collapsible state with manual override
	let manualCollapsed = $state<boolean | null>(null);
	let isCollapsed = $derived(manualCollapsed ?? (field as any).collapsed ?? false);

	function toggleCollapse() {
		if ((field as any).collapsible) {
			manualCollapsed = !isCollapsed;
		}
	}
</script>

<div class="mb-4 w-full {variant.container}">
	<!-- Header -->
	{#if (field as any).groupTitle || (field as any).collapsible}
		<Button
			variant="outline"
			type="button"
			onclick={toggleCollapse}
			disabled={!(field as any).collapsible}
			aria-expanded={!isCollapsed}
			aria-controls="{fieldName}-content"
			class="flex w-full items-center justify-between p-3 {variant.header} {(field as any)
				.collapsible
				? 'hover:bg-black/5 dark:hover:bg-white/5'
				: ''}"
		>
			<h4 class="text-base font-semibold">{(field as any).groupTitle || field.label}</h4>
			{#if (field as any).collapsible}
				<iconify-icon
					icon="mdi:chevron-down"
					width="20"
					class="transition-transform duration-200 {isCollapsed ? 'rotate-180' : ''}"
				></iconify-icon>
			{/if}
		</Button>
	{/if}

	<!-- Content -->
	<div
		id="{fieldName}-content"
		class="{variant.content} transition-all duration-200 {isCollapsed ? 'hidden' : 'block'}"
	>
		{#if (field as any).fields && (field as any).fields.length > 0}
			<div class="grid grid-cols-1 gap-4 lg:grid-cols-2">
				{#each
					(field as any).fields as subField, index (subField.db_fieldName || subField.name || index)
				}
					{const subFieldName = $derived(normalizeFieldName(subField))}
					{const widgetName = $derived(
						(subField as any).widget?.Name || (subField as any).type || 'Input'
					)}
					{const widgetLoader = $derived(getWidgetLoader(widgetName))}

					<div
						class="col-span-1 {(subField as any).width
							? `lg:col-span-${(subField as any).width}`
							: ''} w-full"
					>
						{#if widgetLoader && value}
							<WidgetLoader
								loader={widgetLoader}
								field={subField as any}
								bind:value={value[subFieldName]}
								{tenantId}
								{collectionName}
							/>
						{:else if !value}
							<p class="text-error-500">{widget_group_value_missing()}</p>
						{:else}
							<div class="rounded border border-error-500 p-2 text-error-500">
								{Fields_no_widgets_found({ name: widgetName })}
							</div>
						{/if}
					</div>
				{/each}
			</div>
		{:else}
			<p class="text-sm italic text-(--admin-text-muted)">{widget_group_no_fields()}</p>
		{/if}
	</div>
</div>
