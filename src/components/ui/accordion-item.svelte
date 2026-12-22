<!--
@file src/components/ui/accordion-item.svelte
@component
**SveltyCMS AccordionItem Primitive**

### Props
- `id` (string): Unique identifier for the accordion item.
- `title` (string): Title text displayed on the header.
- `icon` (string): Iconify-icon name.
- `disabled` (boolean): Disable item expansion.
- `open` (boolean): Bindable expansion state.
- `class` (string): Additional CSS classes.
- `children` (Snippet): Content panel inside accordion item.

### Features:
- WCAG 3.0 compliant accordion item
- Avoids nested interactive controls by utilizing Collapsible's role="button"
- Dynamic context-aware state sync with parent Accordion
-->

<script lang="ts">
	import { getContext } from 'svelte';
	import { cn } from '@utils/cn';
	import Collapsible from './collapsible.svelte';

	interface Props {
		id?: string;
		title: string;
		icon?: string;
		disabled?: boolean;
		open?: boolean;
		class?: string;
		children: import('svelte').Snippet;
	}

	const uid = $props.id();
	let {
		id = uid,
		title,
		icon,
		disabled = false,
		open = $bindable(false),
		class: className,
		children
	}: Props = $props();

	const context = getContext<{
		activeId: string | null;
		setActive: (id: string | null) => void;
		autoclose: boolean;
	}>('accordion');

	// Sync from context (parent accordion) to open state
	$effect(() => {
		if (context && context.activeId === id) {
			open = true;
		} else if (context && context.autoclose && context.activeId !== id) {
			open = false;
		}
	});

	// Sync from open state to context (parent accordion)
	$effect(() => {
		if (open) {
			if (context && context.activeId !== id) {
				context.setActive(id);
			}
		} else {
			if (context && context.activeId === id) {
				context.setActive(null);
			}
		}
	});
</script>

<div class={cn('w-full', className)}>
	<Collapsible bind:open {disabled} class="w-full">
		{#snippet trigger()}
			<div
				class={cn(
					'flex items-center justify-between w-full p-4 text-start transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--admin-focus-ring)',
					open ? 'bg-(--admin-bg-card)/50' : 'hover:bg-surface-500/10 dark:hover:bg-surface-800/20',
					disabled ? 'opacity-50 cursor-not-allowed' : ''
				)}
			>
				<div class="flex items-center gap-3">
					{#if icon}
						<iconify-icon
							{icon}
							width="20"
							class="text-tertiary-500 dark:text-primary-500"
						></iconify-icon>
					{/if}
					<span class="font-bold text-(--admin-text-body)">{title}</span>
				</div>
				<iconify-icon
					icon="mdi:chevron-down"
					width="24"
					class={cn('transition-transform duration-300 opacity-50', open && 'rotate-180')}
				></iconify-icon>
			</div>
		{/snippet}

		<div class="p-4 bg-(--admin-bg-page)/50">
			{@render children()}
		</div>
	</Collapsible>
</div>
