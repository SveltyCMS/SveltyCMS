<!--
@file src/routes/(app)/config/extensions/+page.svelte
@component Extension Management page (Plugins, Widgets, Marketplace)

### Features:
- Tabbed plugins / widgets / marketplace
- Stable data-testids for E2E
-->

<script lang="ts">
	import AdminPageShell from '@components/admin-page-shell.svelte';
	import AdminCard from '@components/admin-card.svelte';
	import Button from '@components/ui/button.svelte';
	import Badge from '@components/ui/badge.svelte';
	import Modal from '@components/ui/modal.svelte';
	import Input from '@components/ui/input.svelte';
	import Select from '@components/ui/select.svelte';
	import StickyActions from '@components/ui/sticky-actions.svelte';
	import { toast } from '@src/stores/toast.svelte.ts';
	import { fetchApi } from '@utils/http-client';
	import {
		button_retry,
		dashboard_widget_failed_load,
		extensions_categories_aria,
		extensions_title
	} from '@src/paraglide/messages';
	// Default tab (Content Widgets) stays static for zero-flash SSR; the other
	// three views lazy-load and warm on tab hover/focus.
	import WidgetDashboard from './widget-dashboard.svelte';
	import { memoizeLazyLoader } from '@utils/lazy-module';
	import { TAB_STRIP_FLUSH, tabTrigger } from '@components/ui/tabs/chrome';
	import { page } from '$app/state';

	const loadPluginsView = memoizeLazyLoader(() => import('./plugins-view.svelte'));
	const loadDashboardWidgetsView = memoizeLazyLoader(
		() => import('./dashboard-widgets-view.svelte')
	);
	const loadMarketplaceView = memoizeLazyLoader(() => import('./marketplace-view.svelte'));
	const tabPreloaders: Record<string, (() => unknown) | undefined> = {
		plugins: loadPluginsView,
		dashboard: loadDashboardWidgetsView,
		marketplace: loadMarketplaceView
	};
	function preloadTab(id: string) {
		void tabPreloaders[id]?.();
	}

	let { data }: { data: any } = $props();

	let activeTab = $state('widgets');
	let isLicenseModalOpen = $state(false);
	let masterLicenseKey = $state('');
	let isSavingLicense = $state(false);

	$effect(() => {
		if (page.url.searchParams.get('license') === '1') {
			isLicenseModalOpen = true;
		}
	});

	const tabs = [
		{ id: 'widgets', label: 'Content Widgets', icon: 'mdi:widgets' },
		{ id: 'dashboard', label: 'Dashboard Widgets', icon: 'mdi:view-dashboard-outline' },
		{ id: 'plugins', label: 'Plugins', icon: 'mdi:puzzle' },
		{ id: 'marketplace', label: 'Marketplace', icon: 'mdi:store' }
	] as const;

	const tabOptions = $derived(
		tabs.map((tab) => {
			let countLabel = '';
			if (tab.id === 'plugins' && data?.plugins?.length) countLabel = ` (${data.plugins.length})`;
			else if (tab.id === 'widgets' && data?.widgets?.length)
				countLabel = ` (${data.widgets.length})`;
			else if (tab.id === 'dashboard' && data?.dashboardWidgets?.length)
				countLabel = ` (${data.dashboardWidgets.length})`;
			else if (tab.id === 'marketplace') countLabel = ' (52)';
			return { value: tab.id, label: `${tab.label}${countLabel}` };
		})
	);

	async function saveMasterLicense() {
		if (!masterLicenseKey.trim()) return;
		isSavingLicense = true;
		try {
			const res = await fetchApi<unknown>('/api/marketplace/license', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
				body: JSON.stringify({ licenseKey: masterLicenseKey.trim() })
			});
			if (!res.success) {
				throw new Error(res.message || res.error || 'Failed to save license key');
			}
			toast.success({
				title: 'License Activated',
				description: 'Marketplace extensions master license key saved and verified.'
			});
			isLicenseModalOpen = false;
			masterLicenseKey = '';
		} catch (err) {
			toast.error({
				title: 'License Error',
				description: err instanceof Error ? err.message : 'Failed to save license key'
			});
		} finally {
			isSavingLicense = false;
		}
	}
</script>

<AdminPageShell
	title={extensions_title()}
	icon="mdi:puzzle-outline"
	showBackButton={true}
	backUrl="/config"
	fullHeight={true}
	flushContent={true}
	titleCompact={true}
>
	<div data-testid="extensions-page" class="flex min-h-0 flex-1 flex-col">
		<!-- Mobile: dropdown selector -->
		<div class="shrink-0 pb-2 md:hidden">
			<Select
				bind:value={activeTab}
				options={tabOptions}
				aria-label={extensions_categories_aria()}
				data_testid="extensions-tab-select"
			/>
		</div>

		<!-- Desktop/Tablet: tabs outside AdminCard, directly under PageTitle -->
		<div
			class="hidden md:block shrink-0 overflow-x-auto border-b border-(--admin-border-default) px-2"
		>
			<div
				class="{TAB_STRIP_FLUSH} flex-nowrap justify-start"
				role="tablist"
				aria-label={extensions_categories_aria()}
				data-testid="extensions-tabs"
			>
				{#each tabs as tab (tab.id)}
					<Button
						variant="transparent"
						onclick={() => (activeTab = tab.id)}
						onpointerenter={() => preloadTab(tab.id)}
						onfocus={() => preloadTab(tab.id)}
						class="{tabTrigger(activeTab === tab.id)} shrink-0 whitespace-nowrap"
						aria-selected={activeTab === tab.id}
						role="tab"
						data-testid={`extensions-tab-${tab.id}`}
					>
						<iconify-icon icon={tab.icon} width="18" height="18" aria-hidden="true"></iconify-icon>
						<span>{tab.label}</span>
						{#if tab.id === 'plugins' && data?.plugins?.length}
							<Badge variant="surface" size="sm" class="ms-1.5 font-normal">
								{data.plugins.length}
							</Badge>
						{:else if tab.id === 'widgets' && data?.widgets?.length}
							<Badge variant="surface" size="sm" class="ms-1.5 font-normal">
								{data.widgets.length}
							</Badge>
						{:else if tab.id === 'dashboard' && data?.dashboardWidgets?.length}
							<Badge variant="surface" size="sm" class="ms-1.5 font-normal">
								{data.dashboardWidgets.length}
							</Badge>
						{:else if tab.id === 'marketplace'}
							<Badge preset="tonal" color="tertiary" size="sm" class="ms-1.5 font-normal">52</Badge>
						{/if}
					</Button>
				{/each}
			</div>
		</div>

		<div class="flex min-h-0 flex-1 flex-col pt-1.5 sm:pt-2 pb-1.5 sm:pb-2">
			<AdminCard
				class="flex min-h-0 flex-1 flex-col border border-(--admin-border-default) bg-(--admin-bg-card) backdrop-blur-md shadow-xs p-2 sm:p-6"
			>
				<div
					class="min-h-0 flex-1 overflow-y-auto pe-0.5"
					data-testid={`extensions-panel-${activeTab}`}
					role="tabpanel"
				>
					<svelte:boundary>
						{#if activeTab === 'plugins'}
							{#await loadPluginsView() then { default: PluginsView }}
								<PluginsView {data} />
							{/await}
						{:else if activeTab === 'widgets'}
							<WidgetDashboard {data} initialWidgets={data.widgets} />
						{:else if activeTab === 'dashboard'}
							{#await loadDashboardWidgetsView() then { default: DashboardWidgetsView }}
								<DashboardWidgetsView {data} />
							{/await}
						{:else if activeTab === 'marketplace'}
							<!-- Fetched on mount: the catalog is remote and refreshable, and its
							     /api/marketplace route is the single source of truth. -->
							{#await loadMarketplaceView() then { default: MarketplaceView }}
								<MarketplaceView />
							{/await}
						{/if}

						{#snippet failed(_error, reset)}
							<div
								class="flex flex-col items-center justify-center gap-3 rounded-lg border border-error-500/30 bg-error-500/10 p-6 text-center"
								role="alert"
							>
								<p class="text-sm text-(--admin-text-body)">
									{dashboard_widget_failed_load({
										component: tabs.find((t) => t.id === activeTab)?.label ?? activeTab
									})}
								</p>
								<Button variant="surface" size="sm" onclick={reset}>{button_retry()}</Button>
							</div>
						{/snippet}
					</svelte:boundary>
				</div>
			</AdminCard>
		</div>
	</div>

	<StickyActions>
		<div class="flex w-full items-center justify-center sm:justify-end">
			<Button
				variant="tertiary"
				onclick={() => (isLicenseModalOpen = true)}
				data-testid="extensions-activate-license"
				class="w-full sm:w-auto h-9 sm:h-10 flex items-center justify-center gap-1.5"
			>
				<iconify-icon icon="mdi:key-outline" width="18" aria-hidden="true"></iconify-icon>
				<span>Activate License</span>
			</Button>
		</div>
	</StickyActions>
</AdminPageShell>

<Modal bind:open={isLicenseModalOpen} title="Activate Marketplace License" size="md">
	<form
		class="flex flex-col gap-4"
		onsubmit={(e) => {
			e.preventDefault();
			saveMasterLicense();
		}}
	>
		<p class="text-sm text-(--admin-text-muted)">
			Enter your master license key from marketplace.sveltycms.com. One key activates all purchased
			plugins and widgets across your installation. <code
				class="text-xs bg-surface-500/10 px-1 py-0.5 rounded"
			>
				SLM-DEMO-
			</code> keys grant a 14-day trial.
		</p>
		<div class="space-y-1">
			<label for="master-license-key-input" class="text-xs font-semibold text-(--admin-text-body)">
				Master License Key
			</label>
			<Input
				id="master-license-key-input"
				bind:value={masterLicenseKey}
				placeholder="SLM-XXXX-XXXX-XXXX"
				required
				data-testid="marketplace-master-license-input"
			/>
		</div>
		<div class="flex items-center justify-end gap-2 pt-2 border-t border-(--admin-border-default)">
			<Button
				variant="ghost"
				type="button"
				class="text-(--admin-text-muted)"
				onclick={() => {
					isLicenseModalOpen = false;
					masterLicenseKey = '';
				}}
			>
				Cancel
			</Button>
			<Button
				variant="primary"
				type="submit"
				disabled={isSavingLicense || !masterLicenseKey.trim()}
				data-testid="marketplace-master-license-save"
			>
				{#if isSavingLicense}
					<iconify-icon icon="mdi:loading" width="16" class="animate-spin"></iconify-icon>
					<span>Activating...</span>
				{:else}
					<iconify-icon icon="mdi:check" width="16"></iconify-icon>
					<span>Activate License</span>
				{/if}
			</Button>
		</div>
	</form>
</Modal>
