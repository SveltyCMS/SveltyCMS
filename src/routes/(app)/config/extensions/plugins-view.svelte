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
		plugins_configure,
		plugins_intro,
		plugins_missing_config,
		plugins_no_plugins
	} from '@src/paraglide/messages';
	import Button from '@components/ui/button.svelte';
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

	$effect(() => {
		plugins = (data.plugins ?? []).map((p) => ({ ...p }));
	});

	async function handleToggle(plugin: PluginItem) {
		const newEnabledState = !plugin.enabled;
		plugin.enabled = newEnabledState;

		try {
			const result = await togglePlugin(plugin.name, newEnabledState);

			if (!result.success) {
				plugin.enabled = !newEnabledState;
				toast.error(result.message || 'Failed to toggle plugin');
			} else {
				toast.success(`${plugin.displayName} ${newEnabledState ? 'enabled' : 'disabled'}`);
			}
		} catch (error) {
			plugin.enabled = !newEnabledState;
			toast.error('An error occurred while communicating with the server');
			logger.error(error instanceof Error ? error.message : String(error));
		}
	}

	function handleConfigure(plugin: PluginItem) {
		if (plugin.configUrl) {
			window.location.href = plugin.configUrl;
			return;
		}
		toast.info(
			`Configuration for ${plugin.displayName} — open System Settings or the plugin panel when available.`
		);
	}
</script>

<div class="mb-6 text-center text-(--admin-text-muted)" data-testid="plugins-view">
	{plugins_intro()}
</div>

<div class="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3" data-testid="plugins-grid">
	{#if plugins.length === 0}
		<div
			class="col-span-full py-12 text-center text-(--admin-text-muted)"
			data-testid="plugins-empty"
		>
			<iconify-icon icon="mdi:help-circle" width="24"></iconify-icon>
			<p>{plugins_no_plugins()}</p>
		</div>
	{:else}
		{#each plugins as plugin (plugin.name)}
			<div
				class="flex flex-col rounded border border-surface-500/30 bg-white p-5 shadow-sm transition-all hover:shadow-md dark:border-surface-500/40 dark:bg-surface-800"
				data-testid={`plugin-card-${plugin.name}`}
				data-plugin-id={plugin.name}
			>
				<div class="mb-3 flex items-start justify-between">
					<div class="flex items-center gap-3">
						<div
							class="flex h-12 w-12 items-center justify-center rounded bg-surface-500/10 dark:bg-surface-900/50"
						>
							<iconify-icon
								icon={plugin.icon || 'mdi:puzzle'}
								width="32"
								class="text-tertiary-600 dark:text-primary-400"
							></iconify-icon>
						</div>
						<div>
							<div class="flex items-center gap-2">
								<h3 class="font-bold">{plugin.displayName}</h3>
								{#if plugin.missingConfig}
									<div class="group relative">
										<iconify-icon icon="mdi:alert-circle" width="18" class="text-warning-500"
										></iconify-icon>
										<div
											class="absolute inset-x-0 bottom-full mx-auto mb-2 hidden w-48 rounded bg-surface-900 px-2 py-1 text-xs text-white opacity-0 transition-opacity group-hover:block group-hover:opacity-100"
										>
											{plugins_missing_config()}
											<div
												class="absolute inset-x-0 -bottom-1 mx-auto h-2 w-2 rotate-45 bg-surface-900"
											></div>
										</div>
									</div>
								{/if}
							</div>

							<div class="flex items-center gap-2 text-[10px] text-(--admin-text-muted)">
								<span>v{plugin.version}</span>
								<span>•</span>
								<span>{plugin.author}</span>
							</div>
						</div>
					</div>
					<div class="flex items-center">
						<button
							type="button"
							onclick={() => handleToggle(plugin)}
							data-testid={`plugin-toggle-${plugin.name}`}
							aria-label="{plugin.enabled ? 'Disable' : 'Enable'} {plugin.displayName}"
							class="inline-flex cursor-pointer items-center rounded-full px-3 py-1 text-[10px] font-bold uppercase tracking-wider transition-colors {plugin.enabled
								? 'bg-tertiary-600 dark:bg-primary-500 text-white dark:text-surface-950 hover:bg-tertiary-700'
								: 'bg-surface-200 text-surface-900 hover:bg-surface-300 dark:bg-surface-700 dark:text-surface-100'}"
						>
							{plugin.enabled ? 'Active' : 'Disabled'}
						</button>
					</div>
				</div>
				<p class="mb-4 line-clamp-2 grow text-sm text-(--admin-text-muted)">
					{plugin.description}
				</p>

				<div
					class="mt-auto flex items-center justify-end gap-2 border-t border-surface-100 pt-3 dark:border-surface-500/40"
				>
					<Button
						variant="surface"
						onclick={() => handleConfigure(plugin)}
						size="sm"
						data-testid={`plugin-configure-${plugin.name}`}
					>
						<iconify-icon icon="mdi:cog" width="18" class="me-1"></iconify-icon>
						{plugins_configure()}
					</Button>
				</div>
			</div>
		{/each}
	{/if}
</div>
