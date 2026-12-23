<!--
@file src/components/ui/tooltip.svelte
@component
**SveltyCMS Tooltip — WCAG 3.0 Ready**

Self-positioning tooltip using the `useFloating` rune (CSS Anchor Positioning
with JS fallback). Shows on hover/focus, hides on leave/blur/Escape. Delayed
reveal after position calculation prevents layout flash.

### Props
- `title` (string): Tooltip text (used if no content snippet).
- `positioning` ({ placement, gutter }): Placement options (default: top, 8px).
- `triggerClass` (string): CSS class for the trigger wrapper.
- `class` (string): Additional CSS classes on the tooltip.
- `disabled` (boolean): Never show the tooltip (e.g. a tile too small for the hint).
- `content` / `children` (Snippet): Custom tooltip/trigger content.

### Features:
- CSS Anchor Positioning (compositor-level) in Chrome 143+ / Firefox 147+
- JS fallback with flip + shift for Safari and older browsers
- show on mouseenter/focus, hide on mouseleave/blur/Escape
- Escape handled by one shared window listener while open (no per-instance global listener)
- delayed visibility until position calculated (opacity-0 trick)
- arrow anchor delegated to `useFloating` (resolved placement, flip/shift, resize-aware)
- portals into the enclosing modal `<dialog>` so it renders above the top layer
- WCAG 3.0: role="tooltip", aria-describedby trigger→content linkage
- full Svelte 5 runes: $props, $derived, $state, $effect
-->

<script lang="ts">
	import { cn } from '@utils/cn';
	import type { Snippet } from 'svelte';
	import Portal from './portal.svelte';
	import { useFloating, type Placement } from '@utils/use-floating.svelte.ts';
	import { registerTooltipEscape } from '@utils/tooltip-escape';

	interface Props {
		title?: string;
		positioning?: {
			placement?: Placement;
			gutter?: number;
		};
		class?: string;
		triggerClass?: string;
		content?: Snippet;
		children?: Snippet;
		/** Allow pointer interaction inside the tooltip (auto-enabled when a `content` snippet is provided). */
		interactive?: boolean;
		role?: string | null;
		tabindex?: number | string | null;
		/** Never open (e.g. a thumbnail too small for the hint). */
		disabled?: boolean;
		[key: string]: any;
	}

	let {
		title = '',
		positioning = { placement: 'top', gutter: 8 },
		class: className,
		triggerClass,
		content,
		children,
		interactive = false,
		role = null,
		tabindex = 0,
		disabled = false,
		...rest
	}: Props = $props();

	const isInteractive = $derived(interactive || Boolean(content));

	let openByHover = $state(false);
	let openByFocus = $state(false);
	const open = $derived(openByHover || openByFocus);
	let hoverCloseTimer: ReturnType<typeof setTimeout> | null = null;
	let referenceEl = $state<HTMLElement | null>(null);
	let floatingEl = $state<HTMLElement | null>(null);
	let arrowEl = $state<HTMLElement | null>(null);
	let hasFocusableDescendant = $state(false);
	const uid = $props.id();
	const tooltipId = `tooltip-${uid}`;

	function updateDescribedBy(el: Element, id: string, add: boolean) {
		const parts = (el.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean);
		const next = add
			? parts.includes(id)
				? parts
				: [...parts, id]
			: parts.filter((p) => p !== id);
		if (next.length) el.setAttribute('aria-describedby', next.join(' '));
		else el.removeAttribute('aria-describedby');
	}

	const placement = $derived(positioning.placement ?? 'top');
	const gutter = $derived(positioning.gutter ?? 8);
	const hasContent = $derived(
		Boolean((typeof title === 'string' ? title.trim() : title) || content)
	);

	function resolveReference(): HTMLElement | null {
		if (!referenceEl) return null;
		const focusable = referenceEl.querySelector(
			'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
		) as HTMLElement | null;
		return focusable ?? referenceEl;
	}

	const floating = useFloating({
		reference: resolveReference,
		floating: () => floatingEl,
		arrow: () => arrowEl,
		placement: () => placement,
		offset: () => gutter,
		padding: 5,
		enabled: () => open && hasContent,
		showArrow: () => true,
		arrowSize: 14
	});

	$effect(() => {
		if (!referenceEl) return;
		const focusable = referenceEl.querySelectorAll(
			'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
		);
		hasFocusableDescendant = focusable.length > 0;
		const attach = open && hasContent;
		if (hasFocusableDescendant) {
			for (const el of focusable) {
				updateDescribedBy(el, tooltipId, attach);
			}
		}
		return () => {
			for (const el of focusable) {
				updateDescribedBy(el, tooltipId, false);
			}
		};
	});

	const activeTabindex = $derived(
		hasFocusableDescendant || role === null
			? undefined
			: tabindex === null
				? undefined
				: typeof tabindex === 'string'
					? parseInt(tabindex, 10)
					: tabindex
	);
	const activeRole = $derived(
		hasFocusableDescendant ? undefined : role === null ? undefined : role
	);

	// The arrow anchor comes from `useFloating` — the same rects it positions with,
	// after flip/shift, and updated on scroll/resize. Re-deriving it here from
	// `floating.x/y` went stale whenever the tooltip's size changed (arrow left
	// behind in the corner) and ignored the resolved placement.
	let borderInset = $state(0);
	$effect(() => {
		borderInset = floatingEl ? parseFloat(getComputedStyle(floatingEl).borderTopWidth) || 0 : 0;
	});

	/**
	 * Position the rotated diamond so its CENTRE sits on the border-box edge:
	 * `arrowX/arrowY` are the edge point in padding-box coordinates, plus the live
	 * border inset. Half the 14px square (size-3.5) keeps the base inside the body
	 * while the tip pokes out exactly 50/50.
	 */
	const arrowStyle = $derived.by(() => {
		if (floating.arrowX == null || floating.arrowY == null) return '';
		const half = 7 + borderInset;
		return `left: ${floating.arrowX - half}px; top: ${floating.arrowY - half}px;`;
	});

	// Clear tooltips when the pointer moves onto another element outside this trigger
	// and tooltip. Hover-opened tooltips close on any outside element; focus-opened
	// tooltips (e.g. dialog auto-focus on mount) close when the pointer moves onto
	// another interactive control so they never linger over sibling buttons.
	// Listen to `pointermove` (not `mouseover`): Chromium re-emits `mouseover` when
	// layout changes under a stationary pointer — e.g. a tooltip appearing while the
	// cursor rests on a dialog button — which would close the tooltip it just opened.
	$effect(() => {
		if (!open) return;
		const handler = (e: PointerEvent) => {
			const target = e.target as Element | null;
			if (!target || referenceEl?.contains(target) || floatingEl?.contains(target)) return;
			if (openByHover) openByHover = false;
			if (
				openByFocus &&
				!isInteractive &&
				target.closest('button, a, [role="tab"], input, select, textarea')
			) {
				openByFocus = false;
			}
		};
		document.addEventListener('pointermove', handler, { capture: true });
		return () => document.removeEventListener('pointermove', handler, { capture: true });
	});

	let portalTarget = $state<HTMLElement | string>('body');

	function clearHoverTimer() {
		if (hoverCloseTimer) {
			clearTimeout(hoverCloseTimer);
			hoverCloseTimer = null;
		}
	}

	function hide() {
		clearHoverTimer();
		openByHover = false;
		openByFocus = false;
	}

	function preparePortal() {
		portalTarget = (referenceEl?.closest('dialog[open]') as HTMLElement | null) ?? 'body';
	}

	function onHoverEnter() {
		if (disabled || !hasContent) return;
		clearHoverTimer();
		preparePortal();
		openByHover = true;
	}

	function onHoverLeave() {
		clearHoverTimer();
		hoverCloseTimer = setTimeout(() => {
			openByHover = false;
			hoverCloseTimer = null;
		}, 100);
	}

	function onFocusIn() {
		if (disabled || !hasContent) return;
		preparePortal();
		openByFocus = true;
	}

	function onFocusOut() {
		openByFocus = false;
	}

	$effect(() => {
		if (open && (!hasContent || disabled)) hide();
	});

	$effect(() => () => clearHoverTimer());

	// Escape closes this tooltip through the shared dispatcher: only open tooltips
	// register, so an idle page carries no per-instance window listener.
	$effect(() => {
		if (!open) return;
		return registerTooltipEscape(hide);
	});

	const wrapperDescribedBy = $derived(
		[
			typeof rest['aria-describedby'] === 'string' ? rest['aria-describedby'] : '',
			open && hasContent && !hasFocusableDescendant ? tooltipId : ''
		]
			.filter(Boolean)
			.join(' ') || undefined
	);
</script>

<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
<div
	bind:this={referenceEl}
	class={cn('inline-flex shrink-0', triggerClass)}
	onmouseenter={onHoverEnter}
	onmouseleave={onHoverLeave}
	onfocusin={onFocusIn}
	onfocusout={onFocusOut}
	tabindex={activeTabindex}
	role={activeRole}
	{...rest}
	aria-describedby={wrapperDescribedBy}
>
	{#if children}
		{@render children()}
	{/if}
</div>

{#if open && hasContent}
	<Portal target={portalTarget}>
		<!-- svelte-ignore a11y_no_static_element_interactions -->
		<div
			bind:this={floatingEl}
			id={tooltipId}
			role="tooltip"
			onmouseenter={onHoverEnter}
			onmouseleave={onHoverLeave}
			class={cn(
				'z-300 overflow-visible rounded-(--admin-radius-input) px-2.5 py-1.5 text-xs font-medium shadow-xl fixed',
				'bg-(--admin-bg-tooltip) text-(--admin-text-tooltip)',
				'transition-opacity duration-150',
				!isInteractive && 'pointer-events-none',
				!floating.positionCalculated ? 'opacity-0' : 'opacity-100',
				className
			)}
			style={floating.positionStyle}
		>
			{#if content}
				{@render content()}
			{:else}
				<span>{title}</span>
			{/if}

			<div
				bind:this={arrowEl}
				class={cn('pointer-events-none absolute size-3.5 bg-inherit rotate-45')}
				style={arrowStyle}
			></div>
		</div>
	</Portal>
{/if}
