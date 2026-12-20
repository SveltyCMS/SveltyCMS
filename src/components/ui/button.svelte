<!--
@file src/components/ui/button.svelte
@component
**SveltyCMS Button — WCAG 3.0 Ready**

Polymorphic button/a element with 9 variants, 4 sizes, loading state, icon support,
and full ARIA accessibility. Supports progressive corner-shape angled corners.

### Props
- `variant` ('primary' | 'secondary' | 'tertiary' | 'surface' | 'success' | 'warning' | 'error' | 'danger' | 'ghost' | 'outline' | 'transparent'): Visual style. `primary` = the brand accent (green, ink text); `secondary` = soft neutral fill; `tertiary` = neutral outline for third-level actions; `danger` (alias of the destructive `error` fill) for confirmations that destroy data. `transparent` = no chrome at all (inherits text color, ideal for icon buttons on tinted surfaces).
- `size` ('sm' | 'md' | 'lg' | 'xl'): Size variant.
- `href` (string): Render as anchor link.
- `type` ('button' | 'submit' | 'reset'): Button type attribute.
- `loading` (boolean): Show loading spinner.
- `disabled` (boolean): Disable interaction.
- `leadingIcon` / `trailingIcon` (string): Iconify icons.
- `rounded` (boolean): Full rounded pill shape.
- `shape` ('round' | 'angle'): Advanced corner-shape option (default: 'round').
- `color` (string): Custom CSS color override.
- `aria-label` / `aria-pressed` / `labelledBy` / `describedBy`: ARIA attributes (`aria-pressed` normalized to `"true"`/`"false"`).
- `children` (Snippet): Button content.
-->

<script lang="ts">
	import { cn } from '@utils/cn';
	import { getContrastInk, getThemeContext } from './theme-context.svelte';

	interface Props {
		variant?:
			| 'primary'
			| 'secondary'
			| 'tertiary'
			| 'surface'
			| 'success'
			| 'warning'
			| 'error'
			| 'danger'
			| 'ghost'
			| 'outline'
			| 'transparent';
		size?: 'sm' | 'md' | 'lg' | 'xl';
		href?: string;
		type?: 'button' | 'submit' | 'reset';
		loading?: boolean;
		disabled?: boolean;
		rounded?: boolean;
		shape?: 'round' | 'angle';
		color?: string;
		leadingIcon?: string;
		trailingIcon?: string;
		loadingIcon?: string;
		replaceTextOnLoading?: boolean;
		class?: string;
		// A11y
		'aria-label'?: string;
		'aria-pressed'?: boolean | 'true' | 'false';
		labelledBy?: string;
		describedBy?: string;
		// Events — declare explicitly so they are not lost when rest is spread
		onclick?: (e: MouseEvent) => void;
		// Snippets
		children?: import('svelte').Snippet;
		[key: string]: any;
	}

	let {
		variant = 'surface',
		size = 'md',
		href,
		type = 'button',
		loading = false,
		disabled = false,
		rounded = false,
		shape = 'round',
		color: propColor,
		leadingIcon,
		trailingIcon,
		loadingIcon = 'mdi:loading',
		replaceTextOnLoading = false,
		class: className,
		'aria-label': ariaLabel,
		'aria-pressed': ariaPressed,
		labelledBy,
		describedBy,
		onclick,
		children,
		...rest
	}: Props = $props();

	/** Normalize toggle pressed state so DOM always has a string attribute for E2E/a11y */
	const ariaPressedAttr = $derived(
		ariaPressed === undefined || ariaPressed === null
			? undefined
			: ariaPressed === true || ariaPressed === 'true'
				? 'true'
				: 'false'
	);

	const element = $derived(href ? 'a' : 'button');

	const isCustomColor = $derived(
		propColor &&
			(propColor.startsWith('#') ||
				propColor.startsWith('rgb') ||
				propColor.startsWith('hsl') ||
				propColor.startsWith('var('))
	);

	const variantClass = $derived.by(() => {
		if (isCustomColor) return 'preset-custom';
		switch (variant) {
			case 'primary':
				// ONE accent in both modes (SV-025): the brand green. Its fill is bright by
				// design, so the recipe carries dark ink — white on primary-500 is 1.94:1
				// while surface-950 on it is 10:1 (SV-023).
				return 'preset-filled-primary-500 shadow-primary-500/20';
			case 'secondary':
				// Soft neutral fill: a secondary action must not compete with the accent.
				return 'preset-filled-surface-200';
			case 'tertiary':
				// Neutral outline, not a second accent fill. Blue `tertiary-500` used to
				// render Previous/Close/Cancel as if they were primary CTAs (SV-025).
				return 'preset-outlined-surface-500 hover:bg-surface-500/10 dark:hover:bg-surface-500/20';
			case 'danger':
				// Destructive confirmation. White on error-500 measures 4.63:1.
				return 'preset-filled-error-500 shadow-error-500/20';
			case 'success':
				return 'preset-filled-success-500 shadow-success-500/20';
			case 'warning':
				return 'preset-filled-warning-500 shadow-warning-500/20';
			case 'error':
				return 'preset-filled-error-500 shadow-error-500/20';
			case 'ghost':
				return 'hover:bg-surface-500/10 dark:hover:bg-white/10 text-surface-600 dark:text-(--admin-text-muted)';
			case 'transparent':
				return 'bg-transparent';
			case 'outline':
				return 'preset-outlined-surface-500';
			default:
				return 'preset-filled-surface-500';
		}
	});

	const sizeClass = $derived.by(() => {
		switch (size) {
			case 'sm':
				return 'h-8 px-3 text-xs gap-1.5';
			case 'lg':
				return 'h-12 px-6 text-lg gap-2.5';
			case 'xl':
				return 'h-14 px-8 text-xl gap-3';
			default:
				return 'h-10 px-4 text-sm gap-2';
		}
	});

	const iconSize = $derived.by(() => {
		switch (size) {
			case 'sm':
				return '16';
			case 'lg':
				return '24';
			case 'xl':
				return '28';
			default:
				return '20';
		}
	});

	const isDisabled = $derived(disabled || loading);

	const elementProps = $derived(
		element === 'a'
			? {
					href: isDisabled ? undefined : href,
					'aria-disabled': isDisabled || undefined,
					tabindex: isDisabled ? -1 : undefined
				}
			: {
					type,
					disabled: isDisabled
				}
	);

	function handleClick(e: MouseEvent) {
		if (isDisabled) {
			e.preventDefault();
			e.stopPropagation();
			return;
		}
		onclick?.(e);
	}

	const theme = getThemeContext();

	// Calculate dynamic custom variables for custom color presets (e.g. database themes)
	const customStyles = $derived.by(() => {
		let styles = '';

		// Wire custom property for button border radius
		if (shape !== 'angle' && !rounded) {
			styles += `border-radius: var(--admin-radius-button, 0.375rem); `;
		}

		// Apply scale multiplier dynamically to heights and paddings
		const scale = theme ? theme.spacingScale : 1.0;
		if (scale !== 1.0) {
			let heightValue = 40; // Default md
			let pxValue = 16;
			let textValue = '0.875rem';
			let gapValue = 8;

			if (size === 'sm') {
				heightValue = 32;
				pxValue = 12;
				textValue = '0.75rem';
				gapValue = 6;
			} else if (size === 'lg') {
				heightValue = 48;
				pxValue = 24;
				textValue = '1.125rem';
				gapValue = 10;
			} else if (size === 'xl') {
				heightValue = 56;
				pxValue = 32;
				textValue = '1.25rem';
				gapValue = 12;
			}

			styles += `height: ${Math.round(heightValue * scale)}px; padding-inline-start: ${Math.round(pxValue * scale * 10) / 10}px; padding-inline-end: ${Math.round(pxValue * scale * 10) / 10}px; font-size: ${textValue}; gap: ${Math.round(gapValue * scale * 10) / 10}px; `;
		}

		if (shape === 'angle') {
			styles += `corner-shape: angle; --corner-offset: 8px; `;
		}

		if (isCustomColor) {
			if (variant === 'outline') {
				styles += `--preset-bg: transparent; --preset-text: ${propColor}; --preset-border: ${propColor};`;
			} else if (variant === 'ghost') {
				styles += `--preset-bg: transparent; --preset-text: ${propColor}; --preset-border: transparent;`;
			} else {
				styles += `--preset-bg: ${propColor}; --preset-text: ${getContrastInk(propColor!)}; --preset-border: transparent;`;
			}
		}
		return styles || undefined;
	});
</script>

<svelte:element
	this={element}
	{...elementProps}
	{...rest}
	onclick={handleClick}
	aria-label={ariaLabel || undefined}
	aria-pressed={ariaPressedAttr}
	aria-labelledby={labelledBy}
	aria-describedby={describedBy}
	aria-busy={loading ? true : (rest['aria-busy'] ?? undefined)}
	class={cn(
		'btn relative inline-flex items-center justify-center font-bold tracking-tight transition-all duration-200',
		'active:scale-[0.98] hover:brightness-110 active:brightness-95',
		'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-(--admin-focus-ring) dark:ring-offset-(--admin-bg-page)',
		variantClass,
		sizeClass,
		shape === 'angle' ? 'corner-angle' : rounded ? 'rounded-full' : '',
		isDisabled && 'opacity-60 cursor-not-allowed',
		className
	)}
	style={customStyles}
>
	<!-- Premium gradient overlay -->
	<div
		class="absolute inset-0 rounded-[inherit] bg-linear-to-tr from-white/10 to-transparent pointer-events-none opacity-0 group-hover:opacity-100 transition-opacity"
	></div>

	{#if loading}
		<iconify-icon icon={loadingIcon} width={iconSize} class="animate-spin"></iconify-icon>
		{#if !replaceTextOnLoading}
			{@render children?.()}
		{/if}
	{:else}
		{#if leadingIcon}
			<iconify-icon icon={leadingIcon} width={iconSize}></iconify-icon>
		{/if}

		{@render children?.()}

		{#if trailingIcon}
			<iconify-icon icon={trailingIcon} width={iconSize}></iconify-icon>
		{/if}
	{/if}
</svelte:element>
