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
		paused?: boolean;
		onClose: (id: string) => void;
		onPause: (id: string) => void;
		onResume: (id: string) => void;
	}

	// Destructure the new positioning props
	let { toast: t, index, count, paused = false, onClose, onPause, onResume }: Props = $props();
	let isHoveredOrFocused = $state(false);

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
	const isPersistent = $derived(t.duration === Infinity || Boolean(t.persistent));
	const visualIndex = $derived(Math.min(reverseIndex, 2));
	const isTimerPaused = $derived(paused || isHoveredOrFocused);

	const styles = {
		success: 'preset-filled-success-500 shadow-success-500/20',
		error: 'preset-filled-error-500 text-white shadow-error-500/20',
		warning: 'preset-filled-warning-500 text-surface-950 shadow-warning-500/20',
		info: 'preset-filled-info-500 shadow-info-500/20',
		loading: 'preset-filled-surface-500 text-white shadow-surface-500/20'
	};

	const isLightFill = $derived(t.type === 'warning' || t.type === 'success' || t.type === 'info');
	const primaryActionClass = $derived(
		isLightFill
			? 'bg-black/85 text-white border-black/90 hover:bg-black focus-visible:ring-black'
			: 'bg-white text-surface-950 border-white hover:bg-white/90 focus-visible:ring-white'
	);
	const secondaryActionClass = $derived(
		isLightFill
			? 'bg-white/85 text-surface-950 border-surface-950/30 hover:bg-white focus-visible:ring-surface-950'
			: 'bg-white/15 text-white border-white/40 hover:bg-white/25 focus-visible:ring-white'
	);
	const closeClass = $derived(
		isLightFill
			? 'bg-surface-900/10 border-surface-950/25 text-surface-950 hover:bg-surface-900/20 focus-visible:ring-surface-950'
			: 'bg-white/15 border-white/25 text-white hover:bg-white/25 focus-visible:ring-white'
	);

	const icons = {
		success: 'mdi:check-circle',
		error: 'mdi:alert-circle',
		warning: 'mdi:alert',
		info: 'mdi:information',
		loading: 'mdi:loading'
	};
</script>

<!-- Keep top 3 visible, plus any persistent/Infinity toast -->
{#if reverseIndex < 3 || isPersistent}
	<div
		in:fly={{ y: 20, duration: 400 }}
		out:fade={{ duration: 200 }}
		class={cn(
			'absolute inset-e-0 bottom-0 pointer-events-auto w-full sm:w-80 shadow-2xl rounded-(--admin-radius-card) overflow-hidden transition-all duration-300 ease-out',
			'border border-white/10 backdrop-blur-md',
			styles[t.type]
		)}
		style:transform="translateY(-{visualIndex * 12}px) scale({1 - visualIndex * 0.05})"
		style:z-index={100 - visualIndex}
		style:opacity={isPersistent && reverseIndex >= 2 ? 0.9 : 1 - visualIndex * 0.25}
		onmouseenter={() => {
			isHoveredOrFocused = true;
			onPause(t.id);
		}}
		onmouseleave={() => {
			isHoveredOrFocused = false;
			onResume(t.id);
		}}
		onfocusin={() => {
			isHoveredOrFocused = true;
			onPause(t.id);
		}}
		onfocusout={() => {
			isHoveredOrFocused = false;
			onResume(t.id);
		}}
		role={t.type === 'error' || t.type === 'warning' ? 'alert' : 'status'}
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
				</div>

				<button
					type="button"
					onclick={() => onClose(t.id)}
					class={cn(
						'inline-flex size-7 shrink-0 items-center justify-center rounded-full border transition-colors active:scale-90 focus-visible:outline-none focus-visible:ring-2',
						closeClass
					)}
					aria-label="Dismiss notification"
				>
					<iconify-icon icon="mingcute:close-line" class="text-base"></iconify-icon>
				</button>
			</div>

			{#if t.action || t.secondaryAction}
				<div class="mt-3 flex flex-wrap items-center justify-end gap-2">
					{#if t.secondaryAction}
						<button
							type="button"
							onclick={() => {
								t.secondaryAction?.onClick();
								if (!t.secondaryAction?.keepOpen) onClose(t.id);
							}}
							class={cn(
								'inline-flex h-8 items-center justify-center rounded border px-3 text-xs font-semibold transition-colors active:scale-95 focus-visible:outline-none focus-visible:ring-2',
								secondaryActionClass
							)}
						>
							{t.secondaryAction.label}
						</button>
					{/if}
					{#if t.action}
						<button
							type="button"
							onclick={() => {
								t.action?.onClick();
								if (!t.action?.keepOpen) onClose(t.id);
							}}
							class={cn(
								'inline-flex h-8 items-center justify-center rounded border px-3 text-xs font-semibold transition-colors active:scale-95 focus-visible:outline-none focus-visible:ring-2',
								primaryActionClass
							)}
						>
							{t.action.label}
						</button>
					{/if}
				</div>
			{/if}
		</div>

		{#if t.duration !== Infinity}
			<div class="h-1 bg-black/10">
				<div
					class={cn(
						'toast-progress h-full origin-left rtl:origin-right',
						isLightFill ? 'bg-surface-900/35' : 'bg-white/30'
					)}
					style="animation: toast-shrink {t.remainingTime}ms linear forwards; animation-play-state: {isTimerPaused
						? 'paused'
						: 'running'}"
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

	@media (prefers-reduced-motion: reduce) {
		.toast-progress {
			display: none;
		}
	}
</style>
