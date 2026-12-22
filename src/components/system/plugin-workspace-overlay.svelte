<!--
 @file src/components/system/plugin-workspace-overlay.svelte
 @component Host for the active `plugin_workspace` slot.

 Plugin workspaces (Smart Importer, Unified Data Hub) render **inside the admin
 content column**, not over the whole viewport: the left/right sidebars and the
 shell stay available, exactly like every other admin surface (Media Gallery,
 Collection Builder). The overlay is absolutely positioned against `<main>`
 (`relative`) so it covers only the page content.

 Role-restricted workspaces fail closed in the slot renderer. When the active
 workspace is denied by RBAC (or missing), the overlay explains why instead of
 rendering an empty shell.

 ### Features:
 - URL-synced (`?plugin=<id>`) workspace host
 - RBAC-aware access-denied notice listing the required roles and a back link
 - Unavailable notice for unknown or disabled plugin workspaces
-->

<script lang="ts">
	import { availablePlugins } from '@src/plugins/client';
	import Slot from '@components/system/slot.svelte';
	import Button from '@components/ui/button.svelte';
	import {
		resolvePluginWorkspaceAccess,
		slotRegistry,
		type SlotActor
	} from '@src/plugins/slot-registry.svelte.ts';
	import { pluginWorkspace } from '@stores/plugin-workspace.svelte';
	import { onMount } from 'svelte';
	import { page } from '$app/state';

	const uid = $props.id();

	onMount(() => {
		pluginWorkspace.syncFromUrl();
	});

	/**
	 * Keep the store in step with SvelteKit navigation. `?plugin=` is the source of
	 * truth for this surface, but `pluginWorkspace.open()` writes history directly,
	 * so neither side can be trusted alone:
	 * - the workspace's back button (`goto('/config')`) must close the overlay, and
	 * - opening from a config tile must keep it open even though `page.url` lags.
	 */
	const urlPluginId = $derived(page.url.searchParams.get('plugin'));
	$effect(() => {
		if (urlPluginId !== pluginWorkspace.activePluginId) pluginWorkspace.syncFromUrl();
	});

	// Mirror <Slot>'s actor derivation so the denial notice can never disagree
	// with the slot renderer's own permission filter.
	const slotUser = $derived(
		(page.data.layoutUser ?? page.data.user) as
			| { role?: string | null; roleIds?: readonly unknown[] | null }
			| null
			| undefined
	);
	const actor = $derived<SlotActor>({
		isAdmin: page.data.isAdmin === true,
		role: slotUser?.role ?? null,
		roleIds: slotUser?.roleIds ?? null
	});
	const activePlugin = $derived(
		availablePlugins.find((plugin) => plugin.metadata.id === pluginWorkspace.activePluginId) ?? null
	);
	const pluginName = $derived(
		activePlugin?.metadata.name ?? pluginWorkspace.activePluginId ?? 'this workspace'
	);
	const workspaceAccess = $derived.by(() => {
		void slotRegistry.version;
		return resolvePluginWorkspaceAccess(pluginWorkspace.activePluginId, actor);
	});

	function formatRequiredRoles(roles: string[]): string {
		if (roles.length === 0) return '';
		const labels = roles.map((role) =>
			role ? role.charAt(0).toUpperCase() + role.slice(1) : role
		);
		if (labels.length === 1) return labels[0];
		return `${labels.slice(0, -1).join(', ')} or ${labels[labels.length - 1]}`;
	}

	const requiredRolesLabel = $derived(formatRequiredRoles(workspaceAccess.requiredRoles));
</script>

{#if pluginWorkspace.activePluginId}
	<div
		class="absolute inset-0 z-30 flex flex-col overflow-hidden bg-(--admin-bg-card)"
		role="dialog"
		aria-label="Plugin workspace"
		aria-modal="false"
		data-testid="plugin-workspace"
	>
		{#if workspaceAccess.status === 'allowed'}
			<Slot name="plugin_workspace" props={{ activePluginId: pluginWorkspace.activePluginId }} />
		{:else}
			<div class="flex min-h-0 flex-1 items-center justify-center overflow-y-auto p-4 sm:p-6">
				{#if workspaceAccess.status === 'denied'}
					<div
						role="alert"
						aria-labelledby={`workspace-denied-title-${uid}`}
						aria-describedby={`workspace-denied-desc-${uid}`}
						data-testid="plugin-workspace-access-denied"
						class="w-full max-w-lg rounded border border-warning-500/30 bg-warning-500/10 p-5 sm:p-6"
					>
						<div class="flex items-start gap-3">
							<span
								class="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-warning-500/10 text-warning-500"
							>
								<iconify-icon
									icon="mdi:shield-lock-outline"
									width="22"
									aria-hidden="true"
								></iconify-icon>
							</span>
							<div class="min-w-0">
								<h2
									id={`workspace-denied-title-${uid}`}
									class="text-base font-semibold text-warning-500"
								>
									Access denied
								</h2>
								<p
									id={`workspace-denied-desc-${uid}`}
									class="mt-1.5 text-sm text-(--admin-text-body)"
								>
									You do not have permission to open
									<strong class="font-semibold">{pluginName}</strong>.
									{#if requiredRolesLabel}
										This workspace is restricted to {requiredRolesLabel} roles.
									{/if}
									Ask an administrator if you need access.
								</p>
							</div>
						</div>
						<div class="mt-5 flex justify-end">
							<Button variant="surface" size="sm" href="/config" data-preload="hover">
								Back to Configuration
							</Button>
						</div>
					</div>
				{:else}
					<div
						role="alert"
						aria-labelledby={`workspace-unavailable-title-${uid}`}
						aria-describedby={`workspace-unavailable-desc-${uid}`}
						data-testid="plugin-workspace-unavailable"
						class="w-full max-w-lg rounded border border-surface-500/30 bg-surface-500/10 p-5 sm:p-6"
					>
						<div class="flex items-start gap-3">
							<span
								class="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-surface-500/10 text-(--admin-text-muted)"
							>
								<iconify-icon
									icon="mdi:puzzle-outline"
									width="22"
									aria-hidden="true"
								></iconify-icon>
							</span>
							<div class="min-w-0">
								<h2
									id={`workspace-unavailable-title-${uid}`}
									class="text-base font-semibold text-(--admin-text-body)"
								>
									Workspace unavailable
								</h2>
								<p
									id={`workspace-unavailable-desc-${uid}`}
									class="mt-1.5 text-sm text-(--admin-text-body)"
								>
									The <strong class="font-semibold">{pluginName}</strong> workspace is not
									available. The plugin may be disabled or not installed.
								</p>
							</div>
						</div>
						<div class="mt-5 flex justify-end">
							<Button variant="surface" size="sm" href="/config" data-preload="hover">
								Back to Configuration
							</Button>
						</div>
					</div>
				{/if}
			</div>
		{/if}
	</div>
{/if}
