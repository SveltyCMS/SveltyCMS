<!--
@file src/routes/(app)/dashboard/widgets/commerce-inventory/index.svelte
@component
**Commerce inventory — low-stock products (freemium, 14-day trial)**

### Props
- `label` (string): Widget label.
- `size` (WidgetSize): Compact when `h === 1`.

### Features:
- 14-day key-less trial via /api/system/license-status
- UpgradePrompt after trial without a marketplace key
- variant-aware quantity (preset `inventory` + import aliases)
- empty state when products collection is missing
-->
<script lang="ts" module>
	export const widgetMeta = {
		name: 'Commerce Inventory',
		icon: 'mdi:warehouse',
		description: 'Low-stock and out-of-stock products, including variant quantities',
		defaultSize: { w: 1, h: 2 }
	};
</script>

<script lang="ts">
	import { getClientLicenseStatus } from '@utils/client-license-cache';

	let licenseStatus = $state<LicenseStatus | null>(null);

	$effect(() => {
		getClientLicenseStatus('dashboard', 'commerce-inventory').then((status) => {
			licenseStatus = status;
		});
	});

	import type { WidgetSize } from '@src/content/types';
	import UpgradePrompt from '@components/ui/upgrade-prompt.svelte';
	import BaseWidget from '../../base-widget.svelte';
	import {
		widget_commerce_inventory_enable_preset,
		widget_commerce_inventory_healthy,
		widget_commerce_inventory_license_msg,
		widget_commerce_inventory_license_title,
		widget_commerce_inventory_loading,
		widget_commerce_inventory_low,
		widget_commerce_inventory_low_stock_aria,
		widget_commerce_inventory_no_collection,
		widget_commerce_inventory_no_sku,
		widget_commerce_inventory_out,
		widget_commerce_inventory_out_of_stock,
		widget_commerce_inventory_tracked,
		widget_commerce_inventory_trial_remaining
	} from '@src/paraglide/messages';

	interface StockRow {
		id: string;
		title: string;
		sku: string;
		qty: number;
		threshold: number;
	}

	interface InventoryPayload {
		available: boolean;
		tracked: number;
		outOfStock: number;
		lowStock: StockRow[];
	}

	interface LicenseStatus {
		active?: boolean;
		hasLicense?: boolean;
		daysRemaining?: number | null;
	}

	const {
		label = 'Commerce Inventory',
		theme = 'light' as 'light' | 'dark',
		icon = 'mdi:warehouse',
		widgetId = undefined as string | undefined,
		size = { w: 1, h: 2 } as WidgetSize,
		onSizeChange = ((_newSize: WidgetSize) => {}) as (newSize: WidgetSize) => void,
		onRemove = (() => {}) as () => void
	} = $props();

	const isCompact = $derived(size.h === 1);
	const trialLocked = $derived(
		Boolean(licenseStatus && !licenseStatus.active && !licenseStatus.hasLicense)
	);
	const trialDays = $derived(
		licenseStatus?.active &&
			!licenseStatus.hasLicense &&
			typeof licenseStatus.daysRemaining === 'number'
			? licenseStatus.daysRemaining
			: null
	);
</script>

{#if trialLocked}
	<BaseWidget {label} {theme} {icon} {widgetId} {size} {onSizeChange} onCloseRequest={onRemove}>
		<UpgradePrompt
			extensionId="dashboard:commerce-inventory"
			price="€12.99"
			title={widget_commerce_inventory_license_title()}
			message={widget_commerce_inventory_license_msg()}
		/>
	</BaseWidget>
{:else}
	<BaseWidget
		{label}
		{theme}
		endpoint="/api/dashboard/commerce-inventory"
		pollInterval={60000}
		{icon}
		{widgetId}
		{size}
		{onSizeChange}
		onCloseRequest={onRemove}
	>
		{#snippet children({ data })}
			{const payload = $derived(data as InventoryPayload | null)}
			{#if !payload}
				<div class="flex h-full items-center justify-center text-xs text-(--admin-text-muted)">
					{widget_commerce_inventory_loading()}
				</div>
			{:else if !payload.available}
				<div class="flex h-full flex-col items-center justify-center px-3 text-center">
					<iconify-icon
						icon="mdi:package-variant-closed-remove"
						class="mb-2 text-3xl text-(--admin-text-muted)"
					></iconify-icon>
					<p class="text-xs font-semibold text-(--admin-text-muted)">
						{widget_commerce_inventory_no_collection()}
					</p>
					<p class="mt-1 text-[11px] text-(--admin-text-muted)">
						{widget_commerce_inventory_enable_preset()}
					</p>
				</div>
			{:else if isCompact}
				<div class="flex h-full items-center gap-2 overflow-hidden px-1 text-xs">
					<span class="font-bold tabular-nums text-error-500">{payload.outOfStock}</span>
					<span class="text-(--admin-text-muted)">{widget_commerce_inventory_out_of_stock()}</span>
					<span class="text-surface-300">·</span>
					<span class="font-bold tabular-nums">{payload.lowStock.length}</span>
					<span class="text-(--admin-text-muted)">{widget_commerce_inventory_low()}</span>
				</div>
			{:else}
				<div class="flex h-full min-h-0 flex-col gap-2">
					{#if trialDays !== null}
						<p class="text-[10px] text-warning-600 dark:text-warning-400">
							{widget_commerce_inventory_trial_remaining({ count: trialDays })}
						</p>
					{/if}
					<div class="flex gap-3 text-[11px] text-(--admin-text-muted)">
						<span>
							<strong class="tabular-nums">{payload.tracked}</strong>
							{widget_commerce_inventory_tracked()}
						</span>
						<span>
							<strong class="tabular-nums text-error-500">{payload.outOfStock}</strong>
							{widget_commerce_inventory_out()}
						</span>
					</div>
					<ul
						class="min-h-0 flex-1 space-y-1 overflow-y-auto"
						aria-label={widget_commerce_inventory_low_stock_aria()}
					>
						{#each payload.lowStock as row (row.id)}
							<li
								class="flex items-center justify-between gap-2 rounded px-2 py-1.5 text-xs hover:bg-surface-500/10 dark:hover:bg-surface-800/60"
							>
								<div class="min-w-0">
									<div class="truncate font-medium text-(--admin-text-muted) dark:text-surface-100">
										{row.title}
									</div>
									<div class="truncate font-mono text-[10px] text-(--admin-text-muted)">
										{row.sku || widget_commerce_inventory_no_sku()}
									</div>
								</div>
								<div
									class="shrink-0 text-end tabular-nums {row.qty <= 0
										? 'text-error-500'
										: 'text-warning-600'}"
								>
									{row.qty} / {row.threshold}
								</div>
							</li>
						{:else}
							<li class="py-4 text-center text-[11px] text-(--admin-text-muted)">
								{widget_commerce_inventory_healthy()}
							</li>
						{/each}
					</ul>
				</div>
			{/if}
		{/snippet}
	</BaseWidget>
{/if}
