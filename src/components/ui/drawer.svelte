<!--
@file src/components/ui/drawer.svelte
@component
**SveltyCMS Drawer — WCAG 3.0 Ready**

Slide-out panel using native `<dialog>` with backdrop blur, fly transition,
configurable position, and full focus management via `useDialog`.

### Props
- `open` (boolean): Bindable open state.
- `position` ('left' | 'right' | 'top' | 'bottom'): Slide direction (default: 'right').
- `size` (string): CSS width/height override.
- `color` ('surface' | 'primary' | 'secondary' | 'tertiary'): Background theme.
- `title` (string): Header title. Also sets `aria-label`.
- `class` (string): Additional CSS classes.
- `children` / `footer` (Snippet): Content slots.
- `closeOnEsc` (boolean): Allow Escape to close (default: true).
- `closeOnOuterClick` (boolean): Allow backdrop click to close (default: true).
- `onopen` / `onclose` (function): Lifecycle callbacks.

### Features:
- native `<dialog>` with backdrop blur and fade animation
- fly transition matching slide direction
- focus trapping (Tab cycles within drawer), focus restoration on close
- WCAG 3.0: aria-modal, role="dialog", aria-label, Escape key
- full Svelte 5 runes: $props, $bindable, $derived, $state
-->

<script lang="ts">
	import { cn } from '@utils/cn';
	import type { Snippet } from 'svelte';
	import Portal from './portal.svelte';
	import { fly } from 'svelte/transition';
	import { useDialog } from '@utils/use-dialog.svelte.ts';

	interface Props {
		open?: boolean;
		position?: 'left' | 'right' | 'top' | 'bottom';
		size?: string;
		color?: 'surface' | 'primary' | 'secondary' | 'tertiary';
		title?: string;
		class?: string;
		children?: Snippet;
		footer?: Snippet;
		closeOnEsc?: boolean;
		closeOnOuterClick?: boolean;
		onopen?: () => void;
		onclose?: () => void;
		[key: string]: any;
	}

	let {
		open = $bindable(false),
		position = 'right',
		size,
		color = 'surface',
		title,
		class: className,
		children,
		footer,
		closeOnEsc = true,
		closeOnOuterClick = true,
		onopen,
		onclose,
		...rest
	}: Props = $props();

	const uid = $props.id();
	const titleId = $derived(title ? `${uid}-title` : undefined);

	const dialog = useDialog({
		open: () => open,
		onClose: () => (open = false),
		ariaLabel: () => (titleId ? undefined : title),
		ariaLabelledBy: () => titleId,
		closeOnEsc: () => closeOnEsc,
		closeOnOuterClick: () => closeOnOuterClick,
		// svelte-ignore state_referenced_locally
		onopen,
		// svelte-ignore state_referenced_locally
		onclose
	});

	const positionClasses: Record<string, string> = {
		left: 'inset-s-0 inset-e-auto h-full w-80 border-e',
		right: 'inset-e-0 inset-s-auto h-full w-80 border-s',
		top: 'top-0 bottom-auto w-full h-80 border-b',
		bottom: 'bottom-0 top-auto w-full h-80 border-t'
	};

	const flyParams = $derived.by(() => {
		const isRtl = typeof document !== 'undefined' && document.documentElement.dir === 'rtl';
		const dirSign = isRtl ? -1 : 1;
		switch (position) {
			case 'left':
				return { x: -320 * dirSign, duration: 300 };
			case 'right':
				return { x: 320 * dirSign, duration: 300 };
			case 'top':
				return { y: -320, duration: 300 };
			case 'bottom':
				return { y: 320, duration: 300 };
			default:
				return { x: 320 * dirSign, duration: 300 };
		}
	});

	const colorClasses: Record<string, string> = {
		surface: 'bg-(--admin-bg-overlay) border-(--admin-border-default)',
		primary:
			'bg-[color-mix(in_srgb,var(--color-primary-500)_10%,var(--admin-bg-overlay))] border-primary-500/30 dark:border-primary-500/40',
		secondary:
			'bg-[color-mix(in_srgb,var(--color-secondary-500)_10%,var(--admin-bg-overlay))] border-secondary-500/30 dark:border-secondary-500/40',
		tertiary:
			'bg-[color-mix(in_srgb,var(--color-tertiary-500)_10%,var(--admin-bg-overlay))] border-tertiary-500/30 dark:border-tertiary-500/40'
	};
</script>

<Portal>
	<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
	<dialog
		bind:this={dialog.dialogEl}
		onclick={dialog.onBackdropClick}
		onkeydown={dialog.onKeydown}
		oncancel={dialog.onCancel}
		class={cn(
			'fixed inset-0 z-101 bg-transparent border-0 p-0 overflow-hidden backdrop:bg-(--admin-bg-backdrop) backdrop:backdrop-blur-sm',
			'open:flex flex-col'
		)}
		{...dialog.dialogAria}
		aria-modal="true"
		{...rest}
	>
		{#if open}
			<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
			<div
				data-dialog-content
				class={cn(
					'fixed z-102 flex flex-col border-(--admin-border-default) shadow-2xl transition-all duration-300',
					colorClasses[color],
					positionClasses[position],
					size,
					className
				)}
				transition:fly={flyParams}
				tabindex="-1"
			>
				<!-- Header -->
				<header
					class="flex items-center justify-between p-4 border-b border-(--admin-border-default) shrink-0"
				>
					<div>
						{#if title}
							<h3 id={titleId} class="text-lg font-bold text-(--admin-text-body)">{title}</h3>
						{/if}
					</div>
					<button
						type="button"
						onclick={() => (open = false)}
						class="p-2 rounded-full hover:bg-surface-500/10 dark:hover:bg-surface-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--admin-focus-ring) transition-colors"
						aria-label="Close drawer"
					>
						<iconify-icon icon="mingcute:close-line" class="text-xl"></iconify-icon>
					</button>
				</header>

				<!-- Body -->
				<div class="flex-1 overflow-y-auto p-4 sm:p-6">
					{#if children}
						{@render children()}
					{/if}
				</div>

				<!-- Footer -->
				{#if footer}
					<footer
						class="p-4 bg-(--admin-bg-page) border-t border-(--admin-border-default) flex justify-end gap-3 shrink-0"
					>
						{@render footer()}
					</footer>
				{/if}
			</div>
		{/if}
	</dialog>
</Portal>

<style>
	dialog::backdrop {
		animation: fade-in 0.3s ease-out forwards;
	}

	@keyframes fade-in {
		from {
			opacity: 0;
		}
		to {
			opacity: 1;
		}
	}

	dialog:focus {
		outline: none;
	}
</style>
