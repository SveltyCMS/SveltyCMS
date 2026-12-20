<!--
@file src/components/ui/toast.svelte
@component
**SveltyCMS Toast Notification — WCAG 3.0 Ready**

Animated notification toast with success/error/warning/info/loading variants,
dismiss button, action button, shrink timer bar, and pause-on-hover.

### Props
- `toast` (Toast): Toast object from `@src/stores/toast.svelte.ts`.
- `onClose` (function): Dismiss callback.
- `onPause` (function): Pause timer on hover.
- `onResume` (function): Resume timer on leave.

### Features:
- WCAG 3.0 ready with `role="alert"` and `aria-atomic="true"`
- fly-in/fade-out svelte transitions
- shrink animation timer bar with pause-on-hover
- optional action button within the toast
- sanitized HTML message rendering
- full Svelte 5 runes: $props, $derived
-->

<script lang="ts">
	import { cn } from '@utils/cn';
	import { fade, fly } from 'svelte/transition';
	import { onMount } from 'svelte';
	import type { Toast } from '@src/stores/toast.svelte.ts';

	interface Props {
		toast: Toast;
		index: number; // track position in stack
		count: number; // determine reverse order
		onClose: (id: string) => void;
		onPause: (id: string) => void;
		onResume: (id: string) => void;
	}

	// Destructure the new positioning props
	let { toast: t, index, count, onClose, onPause, onResume }: Props = $props();

	// Restricted DOMPurify config for toast messages — inline formatting only.
	// Using explicit ALLOWED_TAGS/ALLOWED_ATTR avoids CVE-2026-65902 (hook mutation
	// on defaults) and reduces attack surface vs. DOMPurify's default allowlist.
	const TOAST_SANITIZE_CONFIG = {
		ALLOWED_TAGS: ['b', 'strong', 'i', 'em', 'u', 'br', 'code', 'a'],
		ALLOWED_ATTR: ['href', 'title', 'rel', 'target']
	};

	// Fail closed: until DOMPurify is loaded, the message is rendered as TEXT instead
	// of injected as HTML. The old identity fallback meant markup present between the
	// toast appearing and the dynamic import resolving was rendered raw.
	let sanitizeHtml = $state<((str: string) => string) | null>(null);

	onMount(async () => {
		const { default: DOMPurify } = await import('dompurify');
		sanitizeHtml = (str: string) => DOMPurify.sanitize(str, TOAST_SANITIZE_CONFIG);
	});

	// Calculate the item's distance from the top foreground item
	// This assumes the newest toast is at the end of your store array
	const reverseIndex = $derived(count - 1 - index);

	const styles = {
		success: 'preset-filled-success-500 text-white shadow-success-500/20',
		error: 'preset-filled-error-500 text-white shadow-error-500/20',
		warning: 'preset-filled-warning-500 text-surface-950 shadow-warning-500/20',
		info: 'preset-filled-info-500 text-white shadow-info-500/20',
		loading: 'preset-filled-surface-500 text-white shadow-surface-500/20'
	};

	// Action buttons must stay readable on every fill: warning is bright amber with dark
	// text, so it gets a dark button; every other type gets a white-tinted one.
	const isWarning = $derived(t.type === 'warning');
	const primaryActionClass = $derived(
		isWarning
			? 'bg-surface-500/10 text-warning-400 border-surface-950 hover:bg-surface-900'
			: 'bg-white/25 text-white border-white/40 hover:bg-white/35'
	);
	const secondaryActionClass = $derived(
		isWarning
			? 'bg-transparent text-surface-950 border-surface-950/60 hover:bg-surface-900/10'
			: 'bg-transparent text-white border-white/50 hover:bg-white/15'
	);
	const closeClass = $derived(
		isWarning ? 'text-surface-950 hover:bg-surface-900/15' : 'text-white hover:bg-white/20'
	);

	const icons = {
		success: 'mdi:check-circle',
		error: 'mdi:alert-circle',
		warning: 'mdi:alert',
		info: 'mdi:information',
		loading: 'mdi:loading'
	};
</script>

<!-- Only visually render the top 3 items to avoid off-screen overflow clutter -->
{#if reverseIndex < 3}
	<div
		in:fly={{ y: 20, duration: 400 }}
		out:fade={{ duration: 200 }}
		class={cn(
			'absolute inset-e-0 bottom-0 pointer-events-auto w-full sm:w-80 shadow-2xl rounded-(--admin-radius-card) overflow-hidden transition-all duration-300 ease-out',
			'border border-white/10 backdrop-blur-md',
			styles[t.type]
		)}
		style:transform="translateY(-{reverseIndex * 12}px) scale({1 - reverseIndex * 0.05})"
		style:z-index={100 - reverseIndex}
		style:opacity={1 - reverseIndex * 0.25}
		onmouseenter={() => onPause(t.id)}
		onmouseleave={() => onResume(t.id)}
		role="alert"
		aria-atomic="true"
	>
		<div class="p-4 sm:p-5">
			<div class="flex items-start gap-4">
				<iconify-icon
					icon={icons[t.type]}
					class={cn('shrink-0 text-2xl', t.type === 'loading' && 'animate-spin')}
				></iconify-icon>

				<div class="flex-1 min-w-0">
					{#if t.title}
						<h3 class="font-bold text-sm mb-1 tracking-tight">{t.title}</h3>
					{/if}
					<p class="text-xs sm:text-sm font-medium opacity-95 wrap-break-word leading-relaxed">
						<!-- eslint-disable-next-line svelte/no-at-html-tags -->
						{#if sanitizeHtml}
							{@html sanitizeHtml(t.message)}
						{:else}
							{t.message}
						{/if}
					</p>

					{#if t.action || t.secondaryAction}
						<div class="mt-3 flex flex-wrap items-center gap-2">
							{#if t.action}
								<button
									type="button"
									onclick={() => {
										t.action?.onClick();
										if (!t.action?.keepOpen) onClose(t.id);
									}}
									class={cn(
										'text-xs font-bold px-3 py-1.5 rounded transition-all duration-200 border active:scale-95',
										primaryActionClass
									)}
								>
									{t.action.label}
								</button>
							{/if}
							{#if t.secondaryAction}
								<button
									type="button"
									onclick={() => {
										t.secondaryAction?.onClick();
										if (!t.secondaryAction?.keepOpen) onClose(t.id);
									}}
									class={cn(
										'text-xs font-bold px-3 py-1.5 rounded transition-all duration-200 border active:scale-95',
										secondaryActionClass
									)}
								>
									{t.secondaryAction.label}
								</button>
							{/if}
						</div>
					{/if}
				</div>

				<button
					onclick={() => onClose(t.id)}
					class={cn(
						'shrink-0 rounded-full p-1.5 -me-2 -mt-2 transition-colors active:scale-90',
						closeClass
					)}
					aria-label="Dismiss notification"
				>
					<iconify-icon icon="mingcute:close-line" class="text-xl"></iconify-icon>
				</button>
			</div>
		</div>

		{#if t.duration !== Infinity}
			<div class="h-1 bg-black/10">
				<div
					class="h-full bg-white/30 origin-left"
					style="animation: toast-shrink {t.remainingTime}ms linear forwards"
				></div>
			</div>
		{/if}
	</div>
{/if}

<style>
	@keyframes toast-shrink {
		from {
			transform: scaleX(1);
		}
		to {
			transform: scaleX(0);
		}
	}
</style>
