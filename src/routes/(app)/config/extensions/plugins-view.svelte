<!--
@file src/routes/(app)/config/extensions/plugins-view.svelte
@component PluginsView — toggle plugin enabled state and open configure.

### Features:
- Optimistic toggle with CSRF
- toast instead of alert
- Stable data-testids
-->
<script lang="ts">
	import { logger } from '@utils/logger';
	import {
		extensions_categories_aria,
		mp_search,
		plugins_configure,
		plugins_intro,
		plugins_missing_config,
		plugins_no_plugins
	} from '@src/paraglide/messages';
	import AdminCard from '@components/admin-card.svelte';
	import Button from '@components/ui/button.svelte';
	import Input from '@components/ui/input.svelte';
	import Toggle from '@components/ui/toggle.svelte';
	import { SMART_TABLE_TOOLBAR } from '@components/ui/smart-table/chrome';
	import { toast } from '@src/stores/toast.svelte.ts';
	import { togglePlugin } from './plugins-api';

	interface PluginItem {
		name: string;
		displayName: string;
		description?: string;
		version?: string;
		author?: string;
		icon?: string;
		enabled: boolean;
		missingConfig?: boolean;
		configUrl?: string;
	}

	interface Props {
		data: {
			plugins: PluginItem[];
			[key: string]: unknown;
		};
	}

	let { data }: Props = $props();
	// Reactive local copy so optimistic enabled toggles re-render immediately in Svelte 5
	let plugins = $state<PluginItem[]>([]);
	let searchQuery = $state('');
	let statusFilter = $state<'all' | 'active' | 'disabled'>('all');

	$effect(() => {
		plugins = (data.plugins ?? []).map((p) => ({ ...p, enabled: Boolean(p.enabled) }));
	});

	const filteredPlugins = $derived.by(() => {
		const q = searchQuery.trim().toLowerCase();
		return plugins.filter((p) => {
			if (statusFilter === 'active' && !p.enabled) return false;
			if (statusFilter === 'disabled' && p.enabled) return false;
			if (!q) return true;
			return (
				p.displayName.toLowerCase().includes(q) ||
				p.name.toLowerCase().includes(q) ||
				(p.description ?? '').toLowerCase().includes(q)
			);
		});
	});

	const stats = $derived({
		total: plugins.length,
		active: plugins.filter((p) => p.enabled).length,
		disabled: plugins.filter((p) => !p.enabled).length
	});

	async function handleToggle(plugin: PluginItem): Promise<boolean> {
		const newEnabledState = !plugin.enabled;
		plugin.enabled = newEnabledState;

		try {
			const result = await togglePlugin(plugin.name, newEnabledState);

			if (!result.success) {
				plugin.enabled = !newEnabledState;
				toast.error(result.message || 'Failed to toggle plugin');
				return false;
			}
			toast.success(`${plugin.displayName} ${newEnabledState ? 'enabled' : 'disabled'}`);
			return true;
		} catch (error) {
			plugin.enabled = !newEnabledState;
			toast.error('An error occurred while communicating with the server');
			logger.error(error instanceof Error ? error.message : String(error));
			return false;
		}
	}

	function handleConfigure(plugin: PluginItem) {
		toast.info(
			`Configuration for ${plugin.displayName} — open System Settings or the plugin panel when available.`
		);
	}
</script>

<div class="mb-2 text-sm text-(--admin-text-muted)" data-testid="plugins-view">
	{plugins_intro()}
</div>

<!-- Unified search & filter toolbar (matches Content Widgets / Dashboard Widgets / Marketplace) -->
<div class="{SMART_TABLE_TOOLBAR} my-2!">
	<div class="relative min-w-60 flex-1">
		<iconify-icon
			icon="mdi:magnify"
			width="20"
			aria-hidden="true"
			class="pointer-events-none absolute inset-s-3 top-1/2 -translate-y-1/2 text-(--admin-text-muted)"
		></iconify-icon>
		<Input
			type="search"
			bind:value={searchQuery}
			placeholder={mp_search()}
			aria-label={mp_search()}
			inputClass="ps-10 pe-10"
			data-testid="plugins-search"
		/>
	</div>

	<div
		class="flex flex-wrap items-center gap-1.5"
		role="group"
		aria-label={extensions_categories_aria()}
	>
		{#each
			[
				{ value: 'all' as const, label: 'All', count: stats.total },
				{ value: 'active' as const, label: 'Active', count: stats.active },
				{ value: 'disabled' as const, label: 'Disabled', count: stats.disabled }
			] as filter (filter.value)
		}
			<Button
				variant={statusFilter === filter.value ? 'primary' : 'surface'}
				size="sm"
				onclick={() => (statusFilter = filter.value)}
			>
				<span>{filter.label}</span>
				<span
					class="rounded-full bg-current/15 px-1.5 py-0.5 text-[11px] font-semibold leading-none"
				>
					{filter.count}
				</span>
			</Button>
		{/each}
	</div>
</div>

<div class="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3" data-testid="plugins-grid">
	{#if filteredPlugins.length === 0}
		<div
			class="col-span-full rounded border border-dashed border-(--admin-border-default) py-12 text-center text-(--admin-text-muted)"
			data-testid="plugins-empty"
		>
			<iconify-icon icon="mdi:puzzle-outline" width="32" aria-hidden="true"></iconify-icon>
			<p class="mt-2">{plugins_no_plugins()}</p>
		</div>
	{:else}
		{#each filteredPlugins as plugin (plugin.name)}
			<AdminCard
				class="flex flex-col p-5 transition-colors"
				data-testid={`plugin-card-${plugin.name}`}
				data-plugin-id={plugin.name}
			>
				<div class="mb-3 flex items-start justify-between gap-2">
					<div class="flex min-w-0 items-center gap-3">
						<div
							class="flex size-11 shrink-0 items-center justify-center rounded border border-(--admin-border-default) bg-(--admin-bg-chip)"
						>
							<iconify-icon
								icon={plugin.icon || 'mdi:puzzle'}
								width="24"
								class="text-tertiary-600 dark:text-primary-400"
								aria-hidden="true"
							></iconify-icon>
						</div>
						<div class="min-w-0">
							<div class="flex items-center gap-1.5">
								<h3 class="truncate font-bold text-(--admin-text-body)">{plugin.displayName}</h3>
								{#if plugin.missingConfig}
									<iconify-icon
										icon="mdi:alert-circle"
										width="16"
										class="shrink-0 text-warning-500"
										title={plugins_missing_config()}
									></iconify-icon>
								{/if}
							</div>

							<div class="flex items-center gap-1.5 text-[11px] text-(--admin-text-muted)">
								<span>v{plugin.version}</span>
								<span>•</span>
								<span class="truncate">{plugin.author}</span>
							</div>
						</div>
					</div>
					<div class="flex shrink-0 items-center">
						<Toggle
							value={plugin.enabled}
							size="sm"
							ariaLabel="{plugin.enabled ? 'Disable' : 'Enable'} {plugin.displayName}"
							data-testid={`plugin-toggle-${plugin.name}`}
							onToggle={() => handleToggle(plugin)}
						/>
					</div>
				</div>
				<p class="mb-4 line-clamp-2 grow text-sm text-(--admin-text-muted)">
					{plugin.description}
				</p>

				<div
					class="mt-auto flex items-center justify-end gap-2 border-t border-(--admin-border-default) pt-3"
				>
					{#if plugin.configUrl}
						<Button
							variant="surface"
							href={plugin.configUrl}
							data-preload="hover"
							size="sm"
							data-testid={`plugin-configure-${plugin.name}`}
						>
							<iconify-icon
								icon="mdi:cog"
								width="16"
								class="me-1"
								aria-hidden="true"
							></iconify-icon>
							{plugins_configure()}
						</Button>
					{:else}
						<Button
							variant="surface"
							onclick={() => handleConfigure(plugin)}
							size="sm"
							data-testid={`plugin-configure-${plugin.name}`}
						>
							<iconify-icon
								icon="mdi:cog"
								width="16"
								class="me-1"
								aria-hidden="true"
							></iconify-icon>
							{plugins_configure()}
						</Button>
					{/if}
				</div>
			</AdminCard>
		{/each}
	{/if}
</div>
