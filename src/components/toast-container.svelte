<!--
@file src/components/toast-container.svelte
@component
**Responsive toast container with screen-aware positioning**

### Features:
- Responsive positioning based on screen size
- Swipe-to-dismiss on touch devices
- Rich color mode for vibrant success/error
- onDismiss/onAutoClose lifecycle callbacks
- Promise toast auto-transitions (loading→success/error)
- ARIA alert, high-contrast, RTL support
- Alt+T hotkey to focus toast region
- Per-toast position override
- Pause-on-hover, timer bar, flash messages
-->

<script lang="ts">
	import { browser } from '$app/env';
	import { screen } from '@src/stores/screen-size-store.svelte';
	import { toast } from '@src/stores/toast.svelte.ts';
	import { ui } from '@src/stores/ui-store.svelte.ts';
	import { flip } from 'svelte/animate';
	import { fade, fly } from 'svelte/transition';
	import { onMount } from 'svelte';
	import type { ToastPosition, ToastType } from '@src/stores/toast.svelte.ts';

	// Restricted DOMPurify config for toast messages — inline formatting only.
	// Using explicit ALLOWED_TAGS/ALLOWED_ATTR avoids CVE-2026-65902 (hook mutation
	// on defaults) and reduces attack surface vs. DOMPurify's default allowlist.
	const TOAST_SANITIZE_CONFIG = {
		ALLOWED_TAGS: ['b', 'strong', 'i', 'em', 'u', 'br', 'code', 'a'],
		ALLOWED_ATTR: ['href', 'title', 'rel', 'target']
	};

	// Fail closed: until DOMPurify is loaded the message is rendered as text, never
	// injected raw (the identity fallback allowed markup injection before init).
	let sanitizeHtml = $state<((str: string) => string) | null>(null);

	onMount(async () => {
		const { default: DOMPurify } = await import('dompurify');
		sanitizeHtml = (str: string) => DOMPurify.sanitize(str, TOAST_SANITIZE_CONFIG);
	});

	interface Props {
		/** Default position - 'responsive' adapts to screen size */
		position?: ToastPosition;
		/** Custom responsive breakpoints */
		responsive?: {
			mobile?: Exclude<ToastPosition, 'responsive'>;
			tablet?: Exclude<ToastPosition, 'responsive'>;
			desktop?: Exclude<ToastPosition, 'responsive'>;
		};
		limit?: number;
		/** Use vibrant colors for error/success (sonner-style) */
		richColors?: boolean;
	}

	let { position = 'responsive', responsive = {}, limit = 5, richColors = false }: Props = $props();

	// Merge custom responsive config with defaults
	$effect(() => {
		toast.setResponsiveConfig({
			mobile: responsive.mobile ?? 'bottom-center',
			tablet: responsive.tablet ?? 'bottom-right',
			desktop: responsive.desktop ?? 'bottom-right'
		});
	});

	// Reactive position based on screen size
	const effectivePosition = $derived(toast.getEffectivePosition(position));

	// Position CSS classes (safe-area aware for notched/mobile viewports)
	const positionClasses: Record<Exclude<ToastPosition, 'responsive'>, string> = {
		'top-left': 'top-[calc(1rem+env(safe-area-inset-top))] start-4 items-start',
		'top-right': 'top-[calc(1rem+env(safe-area-inset-top))] end-4 items-end',
		'top-center': 'top-[calc(1rem+env(safe-area-inset-top))] inset-x-0 mx-auto w-fit items-center',
		'bottom-left': 'bottom-[calc(1rem+env(safe-area-inset-bottom))] start-4 items-start',
		'bottom-right': 'bottom-[calc(1rem+env(safe-area-inset-bottom))] end-4 items-end',
		'bottom-center':
			'bottom-[calc(1rem+env(safe-area-inset-bottom))] inset-x-0 mx-auto w-fit items-center'
	};

	// Keep bottom toasts clear of the mobile FloatingNav FAB (12..52px) and the sticky action bar.
	const bottomOffsetStyle = $derived.by(() => {
		if (!effectivePosition.startsWith('bottom')) return undefined;
		if (ui.stickyActionContent && screen.isMobile) {
			return 'bottom: calc(8.25rem + env(safe-area-inset-bottom));';
		}
		if (ui.stickyActionContent) {
			return 'bottom: calc(4.5rem + env(safe-area-inset-bottom));';
		}
		if (screen.isMobile) {
			return 'bottom: calc(4.25rem + env(safe-area-inset-bottom));';
		}
		return undefined;
	});

	let regionEl = $state<HTMLElement | null>(null);
	$effect(() => {
		if (!browser || toast.toasts.length === 0 || !regionEl) return;
		if (typeof regionEl.showPopover === 'function') {
			try {
				if (!regionEl.matches(':popover-open')) regionEl.showPopover();
			} catch {
				// catch-allow: older browsers or detached nodes may reject showPopover
			}
		}
	});

	// Animation directions based on position and RTL
	const isRTL = $derived(browser && document ? document.documentElement.dir === 'rtl' : false);
	const directions = $derived.by(() => {
		const pos = effectivePosition;
		const xOffset = isRTL ? -20 : 20; // Flip X direction in RTL
		return {
			'top-left': { x: -xOffset, y: 0 },
			'top-right': { x: xOffset, y: 0 },
			'top-center': { x: 0, y: -20 },
			'bottom-left': { x: -xOffset, y: 0 },
			'bottom-right': { x: xOffset, y: 0 },
			'bottom-center': { x: 0, y: 20 }
		}[pos];
	});

	// Toast styling
	const styles: Record<ToastType, string> = $derived(
		richColors
			? {
					success: 'bg-success-600 text-white border-success-500',
					error: 'bg-error-600 text-white border-error-500',
					warning: 'bg-warning-500 text-surface-950 border-warning-500',
					info: 'bg-tertiary-600 text-white border-tertiary-500',
					loading: 'bg-surface-700 text-white border-surface-500'
				}
			: {
					success: 'bg-primary-500 text-surface-950',
					error: 'bg-error-500 text-white',
					warning: 'bg-warning-500 text-surface-950',
					// The theme has no `info` ramp; tertiary keeps info distinct from warning.
					info: 'bg-tertiary-500 text-white',
					loading: 'bg-surface-600 text-white'
				}
	);
	const isLightToast = (type: ToastType) =>
		type === 'warning' || (!richColors && type === 'success');

	const icons: Record<ToastType, string> = {
		success: 'mdi:check-circle',
		error: 'mdi:alert-circle',
		warning: 'mdi:alert',
		info: 'mdi:information',
		loading: 'mdi:loading'
	};

	// Get per-toast position or fall back to container position
	function getToastPosition(
		toastPosition: ToastPosition | undefined = undefined
	): Exclude<ToastPosition, 'responsive'> {
		return toast.getEffectivePosition(toastPosition ?? position);
	}

	// Reactive pause state check
	const isToastPaused = (id: string) => toast.pausedIds.has(id);

	const visibleToasts = $derived(toast.sortedToasts.slice(0, limit));

	function handleMouseEnter(id: string) {
		toast.pause(id);
	}

	function handleMouseLeave(id: string) {
		toast.resume(id);
	}

	// Swipe-to-dismiss state
	let swipingId = $state<string | null>(null);
	let swipeX = $state(0);

	function handleTouchStart(e: TouchEvent, id: string) {
		swipingId = id;
		swipeX = e.touches[0].clientX;
	}

	function handleTouchMove(e: TouchEvent) {
		if (!swipingId) return;
		const delta = e.touches[0].clientX - swipeX;
		const el = document.querySelector(`[data-toast-id="${CSS.escape(swipingId)}"]`) as HTMLElement;
		if (el) {
			el.style.transform = `translateX(${delta}px)`;
			el.style.opacity = String(Math.max(0, 1 - Math.abs(delta) / 150));
		}
	}

	function handleTouchEnd(e: TouchEvent, id: string) {
		if (swipingId !== id) return;
		const delta = (e.changedTouches[0]?.clientX ?? swipeX) - swipeX;
		const el = document.querySelector(`[data-toast-id="${CSS.escape(id)}"]`) as HTMLElement;
		if (el) {
			el.style.transform = '';
			el.style.opacity = '';
		}
		if (Math.abs(delta) > 80) {
			toast.close(id);
		}
		swipingId = null;
	}

	// Hotkey: Alt+T to focus toast region
	function handleGlobalKeydown(e: KeyboardEvent) {
		if (e.altKey && e.code === 'KeyT') {
			e.preventDefault();
			toast.focusFirst();
		}
	}
</script>

<svelte:window onkeydown={handleGlobalKeydown} />

{#if toast.toasts.length > 0}
	<div
		bind:this={regionEl}
		popover="manual"
		data-toast-region
		class="fixed inset-auto z-9999 m-0 flex flex-col gap-2 border-0 bg-transparent p-0 text-inherit {positionClasses[
			effectivePosition
		]} pointer-events-none w-full sm:w-auto px-4 sm:px-0"
		style={bottomOffsetStyle}
		role="region"
		aria-label="Notifications"
		aria-live="polite"
		aria-atomic="false"
	>
		{#each visibleToasts as t (t.id)}
			{const toastPos = $derived(getToastPosition(t.position))}
			{const animDir = $derived(directions)}

			<div
				data-toast-id={t.id}
				data-testid="app-toast"
				data-toast-type={t.type}
				animate:flip={{ duration: 300 }}
				in:fly={{ ...animDir, duration: 300 }}
				out:fade={{ duration: 200 }}
				class={[
					'pointer-events-auto w-full sm:w-80 shadow-lg rounded overflow-hidden border',
					styles[t.type],
					toastPos.includes('top') && 'mt-2',
					toastPos.includes('bottom') && 'mb-2'
				]}
				onmouseenter={() => handleMouseEnter(t.id)}
				onmouseleave={() => handleMouseLeave(t.id)}
				ontouchstart={(e) => handleTouchStart(e, t.id)}
				ontouchmove={handleTouchMove}
				ontouchend={(e) => handleTouchEnd(e, t.id)}
				role="alert"
				aria-atomic="true"
				style="touch-action: pan-y; transition: transform 0.15s ease-out, opacity 0.15s ease-out;"
			>
				<div class="p-3 sm:p-4">
					<div class="flex items-start gap-3">
						<iconify-icon
							icon={icons[t.type]}
							class="shrink-0 text-lg sm:text-xl {t.type === 'loading' ? 'animate-spin' : ''}"
						></iconify-icon>

						<div class="flex-1 min-w-0">
							{#if t.title}
								<h3 class="font-semibold text-sm mb-0.5">{t.title}</h3>
							{/if}
							<p class="text-xs sm:text-sm opacity-90 wrap-break-word">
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
							onclick={() => toast.close(t.id)}
							class="inline-flex size-7 shrink-0 items-center justify-center rounded-full border transition-colors active:scale-90 focus-visible:outline-none focus-visible:ring-2 {isLightToast(
								t.type
							)
								? 'border-surface-950/25 bg-surface-900/10 text-surface-950 hover:bg-surface-900/20 focus-visible:ring-surface-950'
								: 'border-white/25 bg-white/15 text-white hover:bg-white/25 focus-visible:ring-white'}"
							aria-label="Dismiss notification"
						>
							<iconify-icon icon="mdi:close" class="text-base"></iconify-icon>
						</button>
					</div>

					{#if t.action || t.secondaryAction}
						<div class="mt-3 flex flex-wrap items-center justify-end gap-2">
							{#if t.secondaryAction}
								<button
									type="button"
									onclick={() => {
										t.secondaryAction?.onClick();
										if (!t.secondaryAction?.keepOpen) toast.close(t.id);
									}}
									class="inline-flex h-8 items-center justify-center rounded border px-3 text-xs font-semibold transition-colors active:scale-95 focus-visible:outline-none focus-visible:ring-2 {isLightToast(
										t.type
									)
										? 'border-surface-950/30 bg-white/85 text-surface-950 hover:bg-white focus-visible:ring-surface-950'
										: 'border-white/40 bg-white/15 text-white hover:bg-white/25 focus-visible:ring-white'}"
								>
									{t.secondaryAction.label}
								</button>
							{/if}
							{#if t.action}
								<button
									type="button"
									onclick={() => {
										t.action?.onClick();
										if (!t.action?.keepOpen) toast.close(t.id);
									}}
									class="inline-flex h-8 items-center justify-center rounded border px-3 text-xs font-semibold transition-colors active:scale-95 focus-visible:outline-none focus-visible:ring-2 {isLightToast(
										t.type
									)
										? 'border-black/90 bg-black/85 text-white hover:bg-black focus-visible:ring-black'
										: 'border-white bg-white text-surface-950 hover:bg-white/90 focus-visible:ring-white'}"
								>
									{t.action.label}
								</button>
							{/if}
						</div>
					{/if}
				</div>

				{#if t.duration !== Infinity}
					<div class="h-1 bg-black/20 pointer-events-none">
						<div
							class="h-full origin-left rtl:origin-right {isLightToast(t.type)
								? 'bg-surface-900/35'
								: 'bg-white/40'}"
							style="animation: shrink {t.remainingTime}ms linear forwards; animation-play-state: {isToastPaused(
								t.id
							)
								? 'paused'
								: 'running'}"
						></div>
					</div>
				{/if}
			</div>
		{/each}
	</div>
{/if}

<style>
	@keyframes shrink {
		from {
			transform: scaleX(1);
		}
		to {
			transform: scaleX(0);
		}
	}

	@media (prefers-contrast: high) {
		div[role='alert'] {
			border: 2px solid currentColor;
			outline: 2px solid transparent;
			outline-offset: 2px;
		}
	}

	@media (prefers-reduced-motion: reduce) {
		div[role='alert'] {
			animation: none !important;
			transition: none !important;
		}
		.origin-left {
			display: none; /* Hide progress bar if reduced motion is preferred */
		}
	}
</style>
