<!--
@file src/components/ui/floating-input.svelte
@component
**SveltyCMS Floating Input — WCAG 3.0 Ready**

Material-style floating label input with password visibility toggle, icon support,
full ARIA validation linkage, and transparent background support for overlays.

### Props
- `value` (string): Bindable input value.
- `showPassword` (boolean): Bindable password visibility toggle.
- `label` (string): Floating label text.
- `type` ('text' | 'email' | 'security'): Input type.
- `icon` (string): Iconify icon next to the input.
- `required` (boolean): Required field indicator.
- `invalid` (boolean): Error state with red border.
- `errorMessage` (string): Error text with `role="alert"`.
- `disabled` (boolean): Disable interaction.
- `autofocus` (boolean): Auto-focus on mount.
- `class` (string): Additional CSS classes.

### Features:
- floating label with peer-focus animation
- password visibility toggle with aria-pressed state
- WCAG 3.0 ready with aria-required, aria-invalid, aria-describedby
- full Svelte 5 runes: $props, $bindable, $derived, $state, $effect
-->

<script lang="ts">
	import { cn } from '@utils/cn';
	import type { HTMLInputAttributes } from 'svelte/elements';
	import 'iconify-icon';

	interface Props {
		value?: string;
		showPassword?: boolean;
		disabled?: boolean;
		readonly?: boolean;
		icon?: string;
		iconColor?: string;
		inputClass?: string;
		label?: string;
		labelClass?: string;
		minlength?: number;
		maxlength?: number;
		name?: string;
		required?: boolean;
		passwordIconColor?: string;
		textColor?: string;
		type?: 'text' | 'email' | 'security';
		size?: 'sm' | 'md' | 'lg';
		clearable?: boolean;
		onClear?: () => void;
		tabindex?: number;
		id?: string;
		autocomplete?: HTMLInputAttributes['autocomplete'];
		autocapitalize?: HTMLInputAttributes['autocapitalize'];
		spellcheck?: boolean;
		autofocus?: boolean;
		invalid?: boolean;
		errorMessage?: string;
		bgTransparent?: boolean;
		white?: boolean;
		onClick?: (e: MouseEvent) => void;
		onInput?: (val: string) => void;
		onkeydown?: (e: KeyboardEvent) => void;
		onPaste?: (e: ClipboardEvent) => void;
		[key: string]: any;
	}

	let {
		value = $bindable(''),
		showPassword = $bindable(false),
		disabled = false,
		readonly = false,
		icon = '',
		iconColor = 'gray',
		inputClass = '',
		label = '',
		labelClass = '',
		minlength,
		maxlength,
		name = '',
		required = false,
		passwordIconColor = 'gray',
		textColor = '',
		type = 'text',
		size = 'lg',
		clearable = false,
		onClear,
		tabindex = 0,
		id = '',
		autocomplete,
		autocapitalize = 'none',
		spellcheck = false,
		autofocus = false,
		invalid = false,
		errorMessage = '',
		bgTransparent = false,
		white = false,
		onClick,
		onInput,
		onkeydown,
		onPaste,
		...rest
	}: Props = $props();

	let inputElement = $state<HTMLInputElement | null>(null);
	/**
	 * Id derived from the label. The label is display copy, not data: it used to be
	 * lower-cased into the id verbatim, so `label="Search..."` produced the id
	 * `search...` — and every `#<id>` selector (the root layout's focus restore, any
	 * `querySelector(`#${id}`)`, CSS tooling) throws
	 * `SyntaxError: '#search...' is not a valid selector` on it. Collapsing the
	 * punctuation, and prefixing a leading digit with a letter, keeps the id a valid
	 * CSS identifier so `#<id>` always parses.
	 */
	const labelId = $derived(
		(label || '')
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, '-')
			.replace(/^-+|-+$/g, '')
			.replace(/^([0-9])/, 'f$1') || 'default-input'
	);
	const generatedId = $derived(label ? labelId : 'defaultInputId');
	const currentId = $derived(id || generatedId);
	const errorId = $derived(errorMessage ? `error-${currentId}` : undefined);
	const effectiveType = $derived(
		showPassword && type === 'security' ? 'text' : type === 'security' ? 'password' : type
	);

	const sizeConfig = $derived.by(() => {
		switch (size) {
			case 'sm':
				return {
					heightClass: label ? 'h-8 text-xs pt-2.5 pb-0.5' : 'h-8 text-xs py-1.5',
					labelClass: 'top-1 text-xs peer-placeholder-shown:text-xs',
					// Full variant strings (not interpolated prefixes): Tailwind only emits classes whose
					// complete literal appears in source. `-translate-y-2` left the 12px floated label
					// overlapping the 16px value line on the 48px `lg` field.
					floatClass: 'peer-focus:-translate-y-1.5 peer-not-placeholder-shown:-translate-y-1.5',
					iconSize: 14,
					clearSize: 14
				};
			case 'md':
				return {
					heightClass: label ? 'h-10 text-sm pt-3 pb-0.5' : 'h-10 text-sm py-2',
					labelClass: 'top-1.5 text-sm peer-placeholder-shown:text-sm',
					floatClass: 'peer-focus:-translate-y-2 peer-not-placeholder-shown:-translate-y-2',
					iconSize: 16,
					clearSize: 16
				};
			case 'lg':
			default:
				return {
					heightClass: label ? 'h-12 text-base pt-4 pb-1' : 'h-12 text-base py-3',
					labelClass: 'top-2.5 text-base peer-placeholder-shown:text-base',
					floatClass: 'peer-focus:-translate-y-3 peer-not-placeholder-shown:-translate-y-3',
					iconSize: 18,
					clearSize: 16
				};
		}
	});

	const hasTrailingAdornment = $derived(type === 'security' || (clearable && !!value));
	/** 36px with icon (12px padding + 18px icon + 6px space), 12px without */
	const inputPaddingStart = $derived(icon ? 'ps-9' : 'ps-3');
	const labelStart = $derived(icon ? 'start-9' : 'start-3');
	const inputPaddingEnd = $derived(hasTrailingAdornment ? 'pe-10' : 'pe-3');

	/** Legacy `textColor` literals are rendered as inline colors; anything else is a Tailwind class string */
	const colorLiteral = $derived(textColor === 'black' || textColor === 'white');
	const colorClass = $derived(textColor && !colorLiteral ? textColor : '');

	$effect(() => {
		if (autofocus && inputElement) {
			inputElement.focus();
		}
	});

	function togglePasswordVisibility(event: Event): void {
		event.preventDefault();
		showPassword = !showPassword;
	}

	function handleIconKeyDown(event: KeyboardEvent): void {
		if (event.key === 'Enter' || event.key === ' ') {
			event.preventDefault();
			togglePasswordVisibility(event);
		}
	}

	/**
	 * Sanitizes pasted clipboard content before insertion.
	 * Strips null bytes, control characters (except \t, \n, \r),
	 * limits length to prevent paste-bombing, and trims whitespace.
	 */
	function handlePaste(e: ClipboardEvent) {
		e.preventDefault();
		if (disabled || readonly) return;

		const pastedText = e.clipboardData?.getData('text/plain');
		if (!pastedText) return;

		// Sanitize: strip null bytes and control chars (except tab, newline, carriage return)
		const sanitized = Array.from(pastedText)
			.filter((c) => {
				const code = c.charCodeAt(0);
				return code > 0x1f || code === 0x09 || code === 0x0a || code === 0x0d;
			})
			.join('')
			.slice(0, 10000)
			.trim();

		if (!sanitized) return;

		// Insert sanitized text at cursor position
		const input = inputElement;
		if (!input) return;

		const start = input.selectionStart ?? 0;
		const end = input.selectionEnd ?? 0;
		const currentValue = value;
		const newValue = currentValue.slice(0, start) + sanitized + currentValue.slice(end);
		value = newValue;

		// Restore cursor position after the inserted text
		requestAnimationFrame(() => {
			const newPos = start + sanitized.length;
			input.setSelectionRange(newPos, newPos);
		});

		e.stopPropagation();

		// Call external onPaste prop so consumers can add additional behavior
		onPaste?.(e);
	}
</script>

<div class={cn('relative w-full', bgTransparent && 'bg-transparent')}>
	<div class="group relative flex w-full items-center" role="group" aria-labelledby={currentId}>
		<input
			aria-label={label || undefined}
			bind:this={inputElement}
			bind:value
			{name}
			{minlength}
			{maxlength}
			{disabled}
			{readonly}
			{tabindex}
			autocomplete={autocomplete ?? undefined}
			{autocapitalize}
			{spellcheck}
			aria-required={required}
			aria-invalid={invalid}
			aria-describedby={errorId}
			onclick={onClick}
			oninput={(e) => onInput?.(e.currentTarget.value)}
			onpaste={handlePaste}
			{onkeydown}
			type={effectiveType}
			class={cn(
				'peer block w-full appearance-none border-0 border-b-2 disabled:opacity-50 transition-[border-color,outline-color,outline-offset] duration-200',
				sizeConfig.heightClass,
				inputPaddingStart,
				inputPaddingEnd,
				bgTransparent
					? 'border-white/50 text-white focus:border-white focus:outline-2 focus:outline-white bg-transparent focus:bg-transparent'
					: cn(
							'border-surface-500/30 focus:border-tertiary-600 focus:outline-2 focus:outline-tertiary-600 dark:border-surface-400 dark:focus:border-tertiary-500 dark:focus:outline-tertiary-500',
							textColor === 'black'
								? 'bg-white  focus:bg-white focus:text-black text-surface-900'
								: textColor === 'white'
									? 'bg-[#242728] text-white focus:bg-[#242728] focus:text-white'
									: 'bg-surface-500/10 text-surface-900 focus:bg-surface-500/10 focus:text-surface-900 dark:bg-[#242728] dark:text-white dark:focus:bg-[#242728] dark:focus:text-white',
							colorClass
						),
				invalid && 'border-error-500! dark:border-error-500!',
				textColor === 'black'
					? 'autofill-light'
					: textColor === 'white'
						? 'autofill-dark'
						: 'autofill-theme',
				inputClass
			)}
			style={colorLiteral ? `color: ${textColor}` : undefined}
			placeholder=" "
			id={currentId}
			{...rest}
		/>

		{#if icon}
			<iconify-icon
				{icon}
				width={String(sizeConfig.iconSize)}
				class={cn(
					'absolute inset-s-3 top-1/2 -translate-y-1/2 pointer-events-none',
					bgTransparent ? 'text-white' : iconColor ? '' : 'text-surface-500 dark:text-surface-50'
				)}
				style={iconColor ? `color: ${iconColor}` : undefined}
				aria-hidden="true"
			></iconify-icon>
		{/if}

		{#if clearable && value && !disabled && !readonly}
			<button
				type="button"
				tabindex={0}
				onclick={(e) => {
					e.preventDefault();
					e.stopPropagation();
					value = '';
					onClear?.();
					onInput?.('');
					inputElement?.focus();
				}}
				aria-label="Clear input"
				class="absolute inset-e-2 top-1/2 -translate-y-1/2 z-10 flex h-6 w-6 items-center justify-center rounded-full text-surface-400 hover:text-surface-600 dark:hover:text-surface-400 hover:bg-surface-500/10 focus:outline-none focus-visible:ring-2 focus-visible:ring-tertiary-500 transition-colors"
			>
				<iconify-icon icon="mdi:close" width={String(sizeConfig.clearSize)} aria-hidden="true"
				></iconify-icon>
			</button>
		{/if}

		{#if type === 'security'}
			<iconify-icon
				tabindex={0}
				role="button"
				icon={showPassword ? 'mdi:eye' : 'mdi:eye-off'}
				aria-label={showPassword ? 'Hide password' : 'Show password'}
				aria-pressed={showPassword}
				class={cn(
					'absolute inset-e-2 top-1/2 -translate-y-1/2 inline-flex h-6 w-6 items-center justify-center hover:opacity-75 focus:outline-none focus-visible:ring-2 focus-visible:ring-tertiary-500 rounded',
					bgTransparent
						? 'text-white'
						: passwordIconColor
							? ''
							: 'text-surface-500 dark:text-surface-50'
				)}
				style={passwordIconColor ? `color: ${passwordIconColor}` : undefined}
				width="24"
				onkeydown={handleIconKeyDown}
				onclick={togglePasswordVisibility}
			></iconify-icon>
		{/if}

		{#if label}
			<label
				for={currentId}
				class={cn(
					'pointer-events-none absolute origin-left rtl:origin-right transform transition-all duration-200 ease-in-out',
					sizeConfig.labelClass,
					labelStart,
					'peer-placeholder-shown:translate-y-0 peer-placeholder-shown:scale-100',
					'peer-focus:scale-75 peer-not-placeholder-shown:scale-75',
					sizeConfig.floatClass,
					bgTransparent
						? 'text-white/80 peer-focus:text-white peer-not-placeholder-shown:text-white'
						: textColor === 'white'
							? 'text-white/70 peer-focus:text-white peer-not-placeholder-shown:text-white'
							: textColor === 'black'
								? 'text-surface-600'
								: 'text-surface-600 dark:text-surface-400 peer-focus:text-tertiary-600 dark:peer-focus:text-surface-100 peer-not-placeholder-shown:text-tertiary-600 dark:peer-not-placeholder-shown:text-surface-100',
					invalid && 'text-error-500!',
					labelClass
				)}
			>
				{label}
				<!-- Required marker inherits the label colour; red is reserved for real errors -->
				{#if required}
					<span aria-hidden="true">*</span>
				{/if}
			</label>
		{/if}
	</div>

	{#if invalid && errorMessage}
		<p id={errorId} class="mt-1 text-xs text-error-500" role="alert">{errorMessage}</p>
	{/if}
</div>

<style>
	/* Override Tailwind's global input:focus !important in dark mode */
	:global(.autofill-light:focus) {
		background-color: white !important;
		color: black !important;
	}

	/* Chrome/Brave autofill — keep background stable across all pseudo-states */
	:global(.autofill-light) {
		color-scheme: light;
	}

	:global(.autofill-dark) {
		color-scheme: dark;
	}

	:global(.autofill-theme) {
		color-scheme: light;
	}

	:global(.dark .autofill-theme) {
		color-scheme: dark;
	}

	/* Theme-aware autofill (default branch) — light box in light mode, dark box in dark mode */
	:global(.autofill-theme:autofill),
	:global(.autofill-theme:-webkit-autofill),
	:global(.autofill-theme:-webkit-autofill:hover),
	:global(.autofill-theme:-webkit-autofill:focus),
	:global(.autofill-theme:-webkit-autofill:active) {
		-webkit-box-shadow: 0 0 0 1000px white inset !important;
		box-shadow: 0 0 0 1000px white inset !important;
		-webkit-text-fill-color: black !important;
		caret-color: black !important;
		background-color: white !important;
		color: black !important;
		transition: background-color 99999s ease-out 0s;
	}

	:global(.dark .autofill-theme:autofill),
	:global(.dark .autofill-theme:-webkit-autofill),
	:global(.dark .autofill-theme:-webkit-autofill:hover),
	:global(.dark .autofill-theme:-webkit-autofill:focus),
	:global(.dark .autofill-theme:-webkit-autofill:active) {
		-webkit-box-shadow: 0 0 0 1000px #242728 inset !important;
		box-shadow: 0 0 0 1000px #242728 inset !important;
		-webkit-text-fill-color: white !important;
		caret-color: white !important;
		background-color: #242728 !important;
		color: white !important;
		transition: background-color 99999s ease-out 0s;
	}

	/* Standard autofill */
	:global(.autofill-light:autofill),
	:global(.autofill-light:-webkit-autofill),
	:global(.autofill-light:-webkit-autofill:hover),
	:global(.autofill-light:-webkit-autofill:focus),
	:global(.autofill-light:-webkit-autofill:active) {
		-webkit-box-shadow: 0 0 0 1000px white inset !important;
		box-shadow: 0 0 0 1000px white inset !important;
		-webkit-text-fill-color: black !important;
		caret-color: black !important;
		background-color: white !important;
		color: black !important;
		transition: background-color 99999s ease-out 0s;
	}

	:global(.autofill-dark:autofill),
	:global(.autofill-dark:-webkit-autofill),
	:global(.autofill-dark:-webkit-autofill:hover),
	:global(.autofill-dark:-webkit-autofill:focus),
	:global(.autofill-dark:-webkit-autofill:active) {
		-webkit-box-shadow: 0 0 0 1000px #242728 inset !important;
		box-shadow: 0 0 0 1000px #242728 inset !important;
		-webkit-text-fill-color: white !important;
		caret-color: white !important;
		background-color: #242728 !important;
		color: white !important;
		transition: background-color 99999s ease-out 0s;
	}

	/* Selection */
	:global(.autofill-light)::selection {
		background-color: color-mix(in srgb, var(--color-tertiary-500, #0ea5e9) 35%, white);
		color: black;
	}

	:global(.autofill-dark)::selection {
		background-color: color-mix(in srgb, var(--color-tertiary-500, #0ea5e9) 45%, #242728);
		color: white;
	}

	:global(.autofill-theme)::selection {
		background-color: color-mix(in srgb, var(--color-tertiary-500, #0ea5e9) 35%, white);
		color: black;
	}

	:global(.dark .autofill-theme)::selection {
		background-color: color-mix(in srgb, var(--color-tertiary-500, #0ea5e9) 45%, #242728);
		color: white;
	}
</style>
