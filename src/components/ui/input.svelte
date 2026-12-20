<!--
@file src/components/ui/input.svelte
@component
**SveltyCMS Input — WCAG 3.0 Ready**

Standard text input with label, error state, `aria-invalid`/`aria-describedby` linkage,
and `generateUUID()` (RFC 9562 v7) for accessible ID generation. Supports progressive
corner-shape angled corners.

### Props
- `value` (string | number | string[]): Bindable input value.
- `label` (string): Label text above the input.
- `error` (string): Error message with red border and alert text.
- `type` (string): HTML input type (default: 'text').
- `shape` ('round' | 'angle'): Advanced corner-shape option (default: 'round').
- `focusColor` (string): Custom focus ring CSS color (e.g. hex, rgb).
- `class` / `inputClass` / `labelClass` (string): CSS classes.
- `id` (string): Custom ID (auto-generated UUID otherwise).
- `pre` (Snippet): Content rendered before the input (inside the border).
- `post` (Snippet): Content rendered after the input (inside the border).

### Features:
- WCAG 3.0 ready with `aria-invalid`, `aria-describedby`, label/ID `for` linkage
- `generateUUID()` (RFC 9562 v7) for collision-free accessible IDs
- error message with `role="alert"` live region
- custom angled corners via clip-path fallback
- full Svelte 5 runes: $props, $bindable, $derived
- `pre`/`post` snippets for icons, buttons, or adornments inside the input boundary
-->

<script lang="ts">
	import { cn } from '@utils/cn';
	import { generateId } from '@utils/id-generator';
	import type { HTMLInputAttributes } from 'svelte/elements';
	import { getThemeContext } from './theme-context.svelte';
	import type { Snippet } from 'svelte';

	// Generate a hydration-safe unique ID
	const generatedId = generateId('input');

	type Props = HTMLInputAttributes & {
		value?: string | number | string[];
		label?: string;
		labelSnippet?: Snippet;
		labelClass?: string;
		inputClass?: string;
		error?: string;
		shape?: 'round' | 'angle';
		focusColor?: string;
		class?: string;
		inputRef?: HTMLInputElement | null;
		pre?: Snippet;
		post?: Snippet;
	};

	// Workaround for strict $props binding requirements
	let {
		value = $bindable(),
		inputRef = $bindable(),
		label,
		labelSnippet,
		labelClass,
		inputClass,
		error,
		shape = 'round',
		focusColor,
		class: className,
		id = generatedId,
		type = 'text',
		pre,
		post,
		...rest
	}: Props = $props();

	let _inputRef = $state<HTMLInputElement | null>(null);

	/**
	 * `bind:value` cannot coerce here because `type` is dynamic (`type={type}`):
	 * Svelte only applies number coercion when the input type is statically
	 * known. Without this, `<Input type="number">` produced strings, so number
	 * settings skipped min/max validation and were saved as strings.
	 */
	function handleInput(event: Event) {
		const input = event.currentTarget as HTMLInputElement;
		if (type === 'number') {
			value =
				input.value === '' || Number.isNaN(input.valueAsNumber) ? undefined : input.valueAsNumber;
		} else {
			value = input.value;
		}
		(rest.oninput as ((event: Event) => void) | undefined)?.(event);
	}

	// Forward internal ref to external bindable prop
	$effect(() => {
		if (inputRef !== _inputRef) {
			inputRef = _inputRef;
		}
	});

	const theme = getThemeContext();

	const baseInputStyles =
		'flex h-10 w-full border border-(--admin-border-default) bg-(--admin-bg-input) text-sm ring-offset-(--admin-bg-page) file:border-0 file:bg-transparent file:text-sm file:font-medium placeholder:text-surface-600 dark:placeholder:text-surface-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--admin-focus-ring) disabled:cursor-not-allowed disabled:bg-(--admin-bg-input-disabled) disabled:opacity-50 transition-all duration-200 appearance-none';

	const errorInputStyles = 'border-error-500 focus-visible:ring-error-500';

	const inputPadding = $derived.by(() => {
		let prePad = pre ? 'ps-9' : 'ps-3';
		let postPad = post ? 'pe-9' : 'pe-3';
		return `${prePad} ${postPad}`;
	});

	const customStyles = $derived.by(() => {
		let styles = '';

		// Wire custom property for input border radius
		if (shape !== 'angle') {
			styles += `border-radius: var(--admin-radius-input, 6px); `;
		}

		// Set dynamic border-width
		styles += `border-width: var(--admin-border-width, 1px); `;

		// Apply scale multiplier dynamically to heights and paddings
		const scale = theme ? theme.spacingScale : 1.0;
		if (scale !== 1.0) {
			const heightValue = 40; // Default md/cozy
			const textValue = '0.875rem';

			styles += `height: ${Math.round(heightValue * scale)}px; font-size: ${textValue}; `;
		}

		if (shape === 'angle') {
			styles += `corner-shape: angle; --corner-offset: 6px; `;
		}

		if (focusColor) {
			styles += `--focus-ring-color: ${focusColor}; `;
		}
		return styles || undefined;
	});

	const errorId = $derived(error ? `${id}-error` : undefined);

	const wrapperStyles = $derived.by(() => {
		let styles = '';
		const scale = theme ? theme.spacingScale : 1.0;
		if (scale !== 1.0) {
			styles += `height: ${Math.round(40 * scale)}px; `;
		}
		return styles || undefined;
	});
</script>

<div class="space-y-2 w-full">
	{#if label || labelSnippet}
		<label
			for={id}
			class={cn(
				'text-sm font-medium leading-none',
				rest.disabled && 'opacity-50 cursor-not-allowed',
				labelClass
			)}
		>
			{#if labelSnippet}
				{@render labelSnippet()}
			{:else}
				{label}
			{/if}
		</label>
	{/if}

	<div class="relative flex items-center" style={wrapperStyles}>
		{#if pre}
			<div
				class="absolute inset-s-0 inset-y-0 flex items-center justify-center w-9 z-10 text-(--admin-text-muted) pointer-events-none"
			>
				{@render pre()}
			</div>
		{/if}

		<input
			aria-label={label || undefined}
			bind:this={_inputRef}
			{id}
			{type}
			class={cn(
				baseInputStyles,
				error && errorInputStyles,
				shape === 'angle' ? 'corner-angle' : '',
				focusColor && 'focus-custom',
				inputPadding,
				inputClass,
				className
			)}
			style={customStyles}
			value={Array.isArray(value) ? value.join(',') : (value ?? '')}
			{...rest}
			oninput={handleInput}
			aria-invalid={!!error}
			aria-describedby={errorId}
		/>

		{#if post}
			<div
				class="absolute inset-e-0 inset-y-0 flex items-center justify-center w-9 z-10 text-(--admin-text-muted)"
			>
				{@render post()}
			</div>
		{/if}
	</div>

	{#if error}
		<p id={errorId} class="text-[0.8rem] font-medium text-error-500" role="alert">
			{error}
		</p>
	{/if}
</div>
