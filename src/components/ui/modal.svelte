<!--
@file src/components/ui/modal.svelte
@component
**SveltyCMS Modal Dialog — WCAG 3.0 Ready**

Native `<dialog>` modal with backdrop blur, zoom-in animation, configurable size,
color themes, header/footer snippet slots, and full focus management via `useDialog`.

### Props
- `open` (boolean): Bindable open state.
- `title` (string): Header title (used if no header snippet). Also sets `aria-label`.
- `size` ('sm' | 'md' | 'lg' | 'xl' | '2xl' | 'editor' | 'fullscreen'): Modal width.
- `color` ('surface' | 'primary' | 'secondary' | 'tertiary' | 'success' | 'warning' | 'error'): Theme.
- `header` / `footer` / `children` (Snippet): Content slots.
- `closeOnEsc` (boolean): Allow Escape to close (default: true).
- `closeOnOuterClick` (boolean): Allow backdrop click to close (default: true).
- `onopen` / `onclose` (function): Lifecycle callbacks.
- `class` (string): Additional CSS classes on the card shell.
- `dialogClass` (string): Additional CSS classes on the `<dialog>` element.
- `contentClass` (string): Additional CSS classes on the scrollable body.
- `headerClass` (string): Additional CSS classes on the header bar.

### Features:
- native `<dialog>` with backdrop blur and fade animation
- zoom-in entrance animation with spring easing
- focus trapping (Tab cycles within modal), focus restoration on close
- WCAG 3.0: aria-modal, role="dialog", aria-label, Escape key
- full Svelte 5 runes: $props, $bindable, $derived, $state
-->

<script lang="ts">
	import { cn } from '@utils/cn';
	import type { Snippet } from 'svelte';
	import Portal from './portal.svelte';
	import { useDialog } from '@utils/use-dialog.svelte.ts';

	interface Props {
		open?: boolean;
		title?: string;
		size?: 'sm' | 'md' | 'lg' | 'xl' | '2xl' | 'editor' | 'fullscreen';
		color?: 'surface' | 'primary' | 'secondary' | 'tertiary' | 'success' | 'warning' | 'error';
		class?: string;
		dialogClass?: string;
		contentClass?: string;
		headerClass?: string;
		header?: Snippet;
		footer?: Snippet;
		children?: Snippet;
		closeOnEsc?: boolean;
		closeOnOuterClick?: boolean;
		dirty?: boolean;
		dirtyConfirmMessage?: string;
		beforeClose?: () => boolean;
		onopen?: () => void;
		onclose?: () => void;
		[key: string]: any;
	}

	let {
		open = $bindable(false),
		title,
		size = 'md',
		color = 'surface',
		class: className,
		dialogClass,
		contentClass,
		headerClass,
		header,
		footer,
		children,
		closeOnEsc = true,
		closeOnOuterClick = true,
		dirty = false,
		dirtyConfirmMessage = 'You have unsaved changes. Discard them and close?',
		beforeClose,
		onopen,
		onclose,
		...rest
	}: Props = $props();

	const uid = $props.id();
	const titleId = $derived(title && !header ? `${uid}-title` : undefined);

	function requestClose(): void {
		if (beforeClose && beforeClose() === false) return;
		if (dirty && typeof window !== 'undefined' && !window.confirm(dirtyConfirmMessage)) return;
		open = false;
	}

	const dialog = useDialog({
		open: () => open,
		onClose: requestClose,
		ariaLabel: () => (titleId ? undefined : title),
		ariaLabelledBy: () => titleId,
		closeOnEsc: () => closeOnEsc,
		closeOnOuterClick: () => closeOnOuterClick,
		// svelte-ignore state_referenced_locally
		onopen,
		// svelte-ignore state_referenced_locally
		onclose
	});

	const isFullscreen = $derived(size === 'fullscreen');
	const isEditorShell = $derived(size === 'editor');
	const isExpandedBody = $derived(isFullscreen || isEditorShell);

	const sizeClasses: Record<string, string> = {
		sm: 'max-w-md',
		md: 'max-w-3xl',
		lg: 'max-w-5xl',
		xl: 'max-w-6xl',
		'2xl': 'max-w-7xl',
		editor:
			'w-[min(96vw,82rem)] min-w-[min(96vw,82rem)] max-w-[min(96vw,82rem)] h-[min(90dvh,52rem)] min-h-[min(90dvh,52rem)] max-h-[90dvh] max-md:w-full max-md:min-w-full max-md:max-w-none max-md:h-full max-md:min-h-full max-md:max-h-none m-auto max-md:m-0 shrink-0 max-md:shrink max-md:grow grow-0 max-md:grow overflow-hidden rounded-none border-0',
		fullscreen: 'h-[100dvh] max-h-[100dvh] w-full max-w-none rounded-none border-0 m-0'
	};

	// `surface` is the default and by far the most used. It reads the shared overlay
	// tokens rather than hardcoding surface-100/900 so a modal matches the cards on
	// the page behind it — including under a custom theme, which the hardcoded pair
	// could never follow. The semantic colours keep their explicit ramps.
	const colorClasses: Record<string, string> = {
		surface: 'bg-(--admin-bg-overlay) border-(--admin-border-default)',
		primary:
			'bg-[color-mix(in_srgb,var(--color-primary-500)_10%,var(--admin-bg-overlay))] border-primary-500/30 dark:border-primary-500/40',
		secondary:
			'bg-[color-mix(in_srgb,var(--color-secondary-500)_10%,var(--admin-bg-overlay))] border-secondary-500/30 dark:border-secondary-500/40',
		tertiary:
			'bg-[color-mix(in_srgb,var(--color-tertiary-500)_10%,var(--admin-bg-overlay))] border-tertiary-500/30 dark:border-tertiary-500/40',
		success:
			'bg-[color-mix(in_srgb,var(--color-success-500)_10%,var(--admin-bg-overlay))] border-success-500/30 dark:border-success-500/40',
		warning:
			'bg-[color-mix(in_srgb,var(--color-warning-500)_10%,var(--admin-bg-overlay))] border-warning-500/30 dark:border-warning-500/40',
		error:
			'bg-[color-mix(in_srgb,var(--color-error-500)_10%,var(--admin-bg-overlay))] border-error-500/30 dark:border-error-500/40'
	};
</script>

<Portal>
	<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
	<dialog
		bind:this={dialog.dialogEl}
		onclick={dialog.onBackdropClick}
		onkeydown={dialog.onKeydown}
		oncancel={dialog.onCancel}
		data-fullscreen={isFullscreen ? 'true' : undefined}
		data-editor={isEditorShell ? 'true' : undefined}
		class={cn(
			'fixed inset-0 z-101 bg-transparent border-0 backdrop:bg-(--admin-bg-backdrop) backdrop:backdrop-blur-sm',
			isFullscreen
				? 'open:flex m-0 h-dvh max-h-dvh w-full max-w-none overflow-hidden p-0'
				: isEditorShell
					? 'open:flex m-auto max-md:m-0 max-md:h-dvh max-md:max-h-dvh max-md:w-full max-md:max-w-none max-md:items-stretch max-md:justify-stretch items-center justify-center overflow-visible p-0 max-md:p-0'
					: 'open:flex m-0 h-dvh max-h-dvh w-full max-w-none items-center justify-center p-0 md:p-6',
			dialogClass
		)}
		{...dialog.dialogAria}
		aria-modal="true"
		{...rest}
	>
		<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
		<div
			data-dialog-content
			class={cn(
				!isEditorShell && 'card',
				!isEditorShell && 'shadow-2xl transition-all duration-300 transform scale-100 opacity-100',
				'flex flex-col overflow-hidden',
				'w-full',
				// `max-h-full` alone does not constrain the card: the <dialog> is auto-height
				// (UA max-height only), so the percentage never resolves, the card grows past
				// the viewport and the footer (Cancel/Save) can never be scrolled into view.
				// An explicit viewport cap makes the body (`overflow-y-auto`) the scroller.
				isExpandedBody
					? 'h-full min-h-0'
					: 'h-full max-h-dvh rounded-none border-0 md:m-auto md:h-auto md:max-h-[calc(100dvh-4rem)] md:rounded md:border',
				sizeClasses[size],
				isEditorShell ? 'text-white border-0 ring-0 outline-none' : colorClasses[color],
				className
			)}
			tabindex="-1"
		>
			<!-- Header -->
			{#if header || title}
				<header
					class={cn(
						'flex items-center justify-between border-b border-(--admin-border-default) p-4 shrink-0',
						headerClass
					)}
				>
					{#if header}
						{@render header()}
					{:else}
						<h3 id={titleId} class="h4 font-bold tracking-tight text-(--admin-text-body)">
							{title}
						</h3>
					{/if}

					<button
						type="button"
						onclick={requestClose}
						class="inline-flex size-10 md:size-8 shrink-0 items-center justify-center rounded-full border border-surface-500/30 bg-surface-500/10 text-(--admin-text-muted) transition-colors hover:bg-surface-500/20 hover:text-(--admin-text-body) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--admin-focus-ring)"
						aria-label="Close modal"
					>
						<iconify-icon icon="mingcute:close-line" class="text-xl"></iconify-icon>
					</button>
				</header>
			{/if}

			<!-- Body -->
			<div
				class={cn(
					'flex-1 min-h-0',
					isExpandedBody
						? 'flex h-full flex-col overflow-hidden p-0'
						: 'overflow-y-auto p-4 sm:p-6',
					contentClass
				)}
			>
				{#if children}
					{@render children()}
				{/if}
			</div>

			<!-- Footer -->
			{#if footer}
				<footer
					class="p-4 pb-[max(1rem,env(safe-area-inset-bottom,0px))] bg-(--admin-bg-page) border-t border-(--admin-border-default) flex justify-end gap-3 shrink-0"
				>
					{@render footer()}
				</footer>
			{/if}
		</div>
	</dialog>
</Portal>

<style>
	dialog::backdrop {
		animation: fade-in 0.3s ease-out forwards;
	}

	/* Prevent scroll chaining — scrolling past modal bounds stays inside modal */
	dialog {
		overscroll-behavior: contain;
	}

	dialog[data-fullscreen='true'][open] > div,
	dialog[data-editor='true'][open] > div {
		animation: none;
	}

	@keyframes fade-in {
		from {
			opacity: 0;
		}
		to {
			opacity: 1;
		}
	}

	@keyframes zoom-in {
		from {
			opacity: 0;
			transform: scale(0.95);
		}
		to {
			opacity: 1;
			transform: scale(1);
		}
	}

	dialog[open] > div {
		animation: zoom-in 0.3s cubic-bezier(0.34, 1.56, 0.64, 1) forwards;
	}

	@media (prefers-reduced-motion: reduce) {
		dialog::backdrop,
		dialog[open] > div {
			animation: none;
		}
	}

	dialog:focus {
		outline: none;
	}

	:global(dialog[data-editor='true'] > [data-dialog-content]) {
		border: none !important;
		border-radius: 0 !important;
		outline: none !important;
		box-shadow: none !important;
		background-clip: border-box;
		isolation: isolate;
	}

	@media (max-width: 767px) {
		:global(dialog[data-editor='true']) {
			align-items: stretch !important;
			justify-content: stretch !important;
			inset: 0 !important;
			width: 100vw !important;
			min-width: 100vw !important;
			max-width: 100vw !important;
			height: 100dvh !important;
			max-height: 100dvh !important;
			margin: 0 !important;
			padding: 0 !important;
			background: var(--admin-bg-overlay) !important;
			overflow: hidden !important;
		}

		:global(dialog[data-editor='true']::backdrop) {
			background: var(--admin-bg-overlay);
			backdrop-filter: none;
		}

		:global(dialog[data-editor='true'] > [data-dialog-content]) {
			width: 100% !important;
			min-width: 100% !important;
			max-width: none !important;
			height: 100dvh !important;
			min-height: 100dvh !important;
			max-height: 100dvh !important;
			margin: 0 !important;
			border-radius: 0 !important;
		}
	}
</style>
