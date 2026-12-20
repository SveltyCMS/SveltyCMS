<!--
@file src/widgets/core/group/display.svelte
@component
**Group Widget Display Component**

Renders grouped content in a read-only display format with collapsible functionality.

@example
<GroupDisplay {field} {value} {children} />

#### Props
- `field: FieldType` - The group field configuration
- `value: GroupWidgetData | null | undefined` - The group data
- `children?: any` - Rendered child widgets to display

#### Features
- Visual grouping with clean separation
- Collapsible display functionality
- Multiple styling variants (default, card, bordered)
- Responsive design
- Accessible with ARIA attributes
- Keyboard navigation support
- Nested content support
-->

<script lang="ts">
	import Button from '@components/ui/button.svelte';
	import { widget_group_no_content } from '@src/paraglide/messages';
	import { getFieldName } from '@utils/schema/field-utils';
	import type { FieldType, GroupWidgetData } from './';

	interface Props {
		children?: any;
		field: FieldType;
		value: GroupWidgetData | null | undefined;
	}

	const { field, value, children }: Props = $props();

	const fieldName = $derived(getFieldName(field));

	// Variant classes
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
		variantClasses[field.variant as keyof typeof variantClasses] || variantClasses.default
	);

	// State for collapsible functionality
	let localIsCollapsed = $state<boolean | undefined>(undefined);
	let isCollapsed = {
		get value() {
			return localIsCollapsed ?? (field.collapsed as boolean);
		},
		set value(v: boolean) {
			localIsCollapsed = v;
		}
	};

	/**
	 * Toggle collapse state
	 */
	function toggleCollapse(): void {
		if (field.collapsible) {
			isCollapsed.value = !isCollapsed.value;
		}
	}

	/**
	 * Handle keyboard navigation
	 */
	function handleKeyDown(event: KeyboardEvent): void {
		if (event.key === 'Enter' || event.key === ' ') {
			event.preventDefault();
			toggleCollapse();
		}
	}
</script>

<div class="mb-4 w-full {variant.container}">
	<!-- Group Header -->
	{#if field.groupTitle || field.collapsible}
		{#if field.collapsible}
			<Button
				variant="outline"
				type="button"
				class="flex w-full items-center justify-between p-3 transition-colors duration-200 {variant.header} {field.collapsible
					? 'hover:bg-surface-500/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 focus-visible:ring-offset-2 dark:hover:bg-surface-700'
					: ''}"
				aria-expanded={!isCollapsed.value}
				aria-controls={`${fieldName}-content`}
				onclick={toggleCollapse}
				onkeydown={handleKeyDown}
			>
				{#if field.groupTitle}
					<h4 class="m-0 text-base font-semibold text-(--admin-text-body) dark:text-surface-100">
						{field.groupTitle}
					</h4>
				{/if}

				<div
					class="transition-transform duration-200 ease-in-out {isCollapsed.value
						? 'rotate-180'
						: ''}"
				>
					<iconify-icon icon="mdi:chevron-down" width={18}></iconify-icon>
				</div>
			</Button>
		{:else}
			<div class="flex items-center justify-between p-3 {variant.header}">
				{#if field.groupTitle}
					<h4 class="m-0 text-base font-semibold text-(--admin-text-body) dark:text-surface-100">
						{field.groupTitle}
					</h4>
				{/if}
			</div>
		{/if}
	{/if}

	<!-- Group Content -->
	<div
		id={field.collapsible ? `${fieldName}-content` : undefined}
		class="overflow-hidden transition-all duration-200 ease-in-out {variant.content} {isCollapsed.value
			? 'max-h-0 opacity-0'
			: 'max-h-screen opacity-100'}"
	>
		{#if children}
			{@render children()}
		{:else if value && Object.keys(value).length > 0}
			<div
				class="rounded border border-surface-500/30 bg-surface-500/10 p-4 dark:border-surface-500/40 dark:bg-surface-900"
			>
				<pre class="whitespace-pre-wrap font-mono text-sm text-(--admin-text-body)">{JSON.stringify(
						value,
						null,
						2
					)}</pre>
			</div>
		{:else}
			<div class="flex items-center justify-center px-4 py-6">
				<p class="text-center text-sm italic text-(--admin-text-muted)">
					{widget_group_no_content()}
				</p>
			</div>
		{/if}
	</div>
</div>
