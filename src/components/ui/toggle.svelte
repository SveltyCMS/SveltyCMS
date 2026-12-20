<!--
@file src/components/ui/toggle.svelte
@component Native WCAG 3.0 switch (`role="switch"`, `aria-checked`).

Features:
- neutral off / brand on track, sm/md/lg sizes, optional thumb icons, Svelte 5 runes
-->

<script lang="ts">
	import { cn } from '@utils/cn';
	import { generateId } from '@utils/id-generator';
	import type { Snippet } from 'svelte';
	import type { HTMLAttributes } from 'svelte/elements';

	type Props = {
		value?: boolean;
		label?: string;
		/** Rich label content (e.g. text + a `?` help trigger); wins over `label`. */
		labelSnippet?: Snippet;
		/** Accessible name for the switch when no visible `label` is rendered. */
		ariaLabel?: string;
		labelClass?: string;
		labelColor?: string;
		description?: string;
		disabled?: boolean;
		iconOn?: string;
		iconOff?: string;
		size?: 'sm' | 'md' | 'lg';
		class?: string;
		onToggle?: (value: boolean) => boolean | void | Promise<boolean | void>;
	} & HTMLAttributes<HTMLDivElement>;

	let {
		value = $bindable(false),
		label,
		labelSnippet,
		ariaLabel,
		labelClass,
		labelColor = 'text-(--admin-text-body)',
		description,
		disabled = false,
		iconOn,
		iconOff,
		size = 'md',
		class: className,
		onToggle,
		...rest
	}: Props = $props();

	// Every size keeps a 2px inset: track width − thumb width − 2 × inset = on position.
	const sizes = {
		sm: {
			track: 'h-6 w-10 min-w-10',
			thumb: 'h-5 w-5',
			translateOn: 'translate-x-[18px] rtl:-translate-x-[18px]',
			translateOff: 'translate-x-[2px] rtl:-translate-x-[2px]',
			icon: '12'
		},
		md: {
			track: 'h-6 w-11 min-w-11',
			thumb: 'h-5 w-5',
			translateOn: 'translate-x-[22px] rtl:-translate-x-[22px]',
			translateOff: 'translate-x-[2px] rtl:-translate-x-[2px]',
			icon: '14'
		},
		lg: {
			track: 'h-7 w-[52px] min-w-[52px]',
			thumb: 'h-6 w-6',
			translateOn: 'translate-x-[26px] rtl:-translate-x-[26px]',
			translateOff: 'translate-x-[2px] rtl:-translate-x-[2px]',
			icon: '18'
		}
	};

	async function toggle() {
		if (disabled) return;
		const next = !value;
		if (onToggle) {
			const result = onToggle(next);
			if (result instanceof Promise) {
				const resolved = await result;
				if (resolved !== false) {
					value = next;
				}
				return;
			}
			if (result === false) {
				return;
			}
		}
		value = next;
	}

	const id = generateId('toggle');
	const labelId = `${id}-label`;
	const descriptionId = `${id}-desc`;
	const hasLabel = $derived(Boolean(label || labelSnippet));
</script>

<div class={cn('flex gap-3 items-start md:items-center', className)} {...rest}>
	<div class="relative flex min-h-10 items-center">
		<input
			aria-label={ariaLabel || label || 'Toggle switch'}
			type="checkbox"
			class="peer sr-only"
			tabindex="-1"
			aria-hidden="true"
			checked={value}
			{disabled}
			{id}
			onchange={(e) => {
				e.currentTarget.checked = value;
				void toggle();
			}}
		/>
		<button
			type="button"
			class="group inline-flex min-h-10 min-w-10 shrink-0 items-center justify-center rounded-full focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50"
			onclick={toggle}
			{disabled}
			aria-checked={Boolean(value)}
			aria-label={ariaLabel || label || (!hasLabel ? 'Toggle switch' : undefined)}
			aria-labelledby={!ariaLabel && !label && labelSnippet ? labelId : undefined}
			aria-describedby={description ? descriptionId : undefined}
			role="switch"
		>
			<span
				class={cn(
					'pointer-events-none relative inline-flex shrink-0 items-center rounded-full transition-colors duration-200 group-focus-visible:ring-2 group-focus-visible:ring-(--admin-focus-ring) group-focus-visible:ring-offset-2 dark:group-focus-visible:ring-offset-(--admin-bg-page)',
					sizes[size].track,
					value ? 'bg-tertiary-500 dark:bg-primary-500' : 'bg-surface-500/40 dark:bg-surface-600'
				)}
			>
				<span
					class={cn(
						'pointer-events-none flex items-center justify-center rounded-full shadow-lg ring-0 transition-transform duration-200',
						value ? 'bg-white dark:bg-surface-500/10' : 'bg-white',
						sizes[size].thumb,
						value ? sizes[size].translateOn : sizes[size].translateOff
					)}
				>
					{#if iconOn && iconOff}
						<iconify-icon
							icon={value ? iconOn : iconOff}
							width={sizes[size].icon}
							class={cn(
								value
									? 'text-tertiary-500 dark:text-primary-400'
									: 'text-surface-600 dark:text-surface-400',
								disabled && 'text-surface-600'
							)}
						></iconify-icon>
					{/if}
				</span>
			</span>
		</button>
	</div>

	{#if hasLabel || description}
		<div class="grid gap-1.5 leading-none">
			{#if hasLabel}
				{#if labelSnippet}
					<span
						id={labelId}
						class={cn(
							'text-sm font-medium leading-none',
							disabled && 'cursor-not-allowed opacity-70',
							labelColor,
							labelClass
						)}
					>
						{@render labelSnippet()}
					</span>
				{:else}
					<label
						for={id}
						id={labelId}
						class={cn(
							'text-sm font-medium leading-none',
							disabled && 'cursor-not-allowed opacity-70',
							labelColor,
							labelClass
						)}
					>
						{label}
					</label>
				{/if}
			{/if}
			{#if description}
				<p id={descriptionId} class="text-sm text-(--admin-text-muted)">
					{description}
				</p>
			{/if}
		</div>
	{/if}
</div>
