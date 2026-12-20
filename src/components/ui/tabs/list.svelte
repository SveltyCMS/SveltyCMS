<!--
@file src/components/ui/tabs/list.svelte
@component
**SveltyCMS Tabs List — WCAG 3.0 Ready**

Horizontal scrollable tab list container with `role="tablist"` and hidden
scrollbar for clean overflow handling.

### Props
- `children` (Snippet): Tab Trigger children.
- `class` (string): Additional CSS classes.

### Features:
- WCAG 3.0 ready with `role="tablist"` and keyboard navigation (Arrow / Home / End, roving tabindex)
- horizontal scroll with hidden scrollbar for narrow containers
- full Svelte 5 runes: $props
-->
<script lang="ts">
	import { cn } from '@utils/cn';
	import type { Snippet } from 'svelte';
	import { TAB_STRIP } from './chrome';

	interface Props {
		children?: Snippet;
		class?: string;
		ariaLabel?: string;
		'aria-label'?: string;
	}

	let {
		children,
		class: className = '',
		ariaLabel = 'Tabs',
		'aria-label': ariaLabelAttr
	}: Props = $props();

	/**
	 * Roving-tabindex keyboard navigation — skips disabled tabs and flips
	 * ArrowLeft/ArrowRight in RTL.
	 */
	function handleKeyDown(event: KeyboardEvent) {
		if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key)) return;
		const list = event.currentTarget as HTMLElement;
		const tabs = Array.from(list.querySelectorAll<HTMLElement>('[role="tab"]')).filter(
			(tab) => !tab.hasAttribute('disabled') && tab.getAttribute('aria-disabled') !== 'true'
		);
		if (tabs.length === 0) return;
		const focused = tabs.indexOf(document.activeElement as HTMLElement);
		const current =
			focused === -1
				? tabs.findIndex((tab) => tab.getAttribute('aria-selected') === 'true')
				: focused;
		if (current === -1) return;
		event.preventDefault();
		const isRtl = getComputedStyle(list).direction === 'rtl';
		const forwardKey = isRtl ? 'ArrowLeft' : 'ArrowRight';
		const next =
			event.key === 'Home'
				? 0
				: event.key === 'End'
					? tabs.length - 1
					: event.key === forwardKey
						? (current + 1) % tabs.length
						: (current - 1 + tabs.length) % tabs.length;
		tabs[next]?.focus();
		tabs[next]?.click();
	}
</script>

<div
	class={cn(
		// Same chrome as the array-driven `ui/tabs.svelte` and the hand-rolled
		// admin strips; see `./chrome.ts`. The rule is an inset shadow so the
		// horizontal scroller below cannot clip the active underline.
		TAB_STRIP,
		'mb-4',
		className
	)}
	role="tablist"
	aria-label={ariaLabelAttr ?? ariaLabel}
	tabindex="-1"
	onkeydown={handleKeyDown}
>
	{@render children?.()}
</div>
