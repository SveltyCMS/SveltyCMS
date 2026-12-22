<!--
 @file src\components\system\slot.svelte
 @component Generic Slot renderer for Injection Zones
-->

<script lang="ts">
	import '@src/plugins/client';
	import { page } from '$app/state';
	import { slotRegistry, type SlotActor } from '@src/plugins/slot-registry.svelte.ts';
	import type { InjectionZone } from '@src/plugins/types';
	import { memoizeLazyLoader, type LazyComponent } from '@utils/lazy-module';

	interface Props {
		name: InjectionZone;
		props?: Record<string, unknown>; // Context props passed to the slotted component
		/** When true, omit block wrappers so slots participate in parent CSS grid/flex */
		inline?: boolean;
	}

	const { name, props = {}, inline = false }: Props = $props();

	// Permission-gated actor: a slot that declares `permissions` (e.g. the Smart
	// Importer workspace `["admin", "developer"]`) is only rendered when the
	// current user's role matches. Admins are always admitted. `layoutUser` is
	// the full record; `user` may be a slim page-level override.
	const user = $derived(page.data.layoutUser ?? page.data.user);
	const actor = $derived<SlotActor>({
		isAdmin: page.data.isAdmin === true,
		role: user?.role ?? null,
		roleIds: user?.roleIds ?? null
	});

	// In a real implementation, this would be reactive to registry changes if we had a comprehensive store.
	// For now, we fetch on mount/reactivity.

	// We need to import slotRegistry in a way that works on client usage if it's isomorphic,
	// but slotRegistry might be populated on client or server?
	// Plugins usually register on startup. If this is client-side, we need to ensure registry is available.
	// Assuming plugins register isomorphic slots.

	// Memoized per-slot loaders — see admin-zone.svelte for the rationale
	// (inline {#await slot.component()} remounts on every parent re-render).
	const slotLoaders = new Map<string, () => Promise<LazyComponent>>();
	function componentLoader(slot: {
		id: string;
		component: () => Promise<LazyComponent>;
	}): Promise<LazyComponent> {
		let loader = slotLoaders.get(slot.id);
		if (!loader) {
			loader = memoizeLazyLoader(slot.component);
			slotLoaders.set(slot.id, loader);
		}
		return loader();
	}

	// Read `version` so late registrations (plugin index in lazy route nodes,
	// onMount registrations) re-run this derived — otherwise slots registered
	// after first render never appear.
	const slots = $derived.by(() => {
		void slotRegistry.version;
		return slotRegistry
			.getSlotsForActor(name, actor)
			.filter((slot) => !slot.condition || slot.condition(props));
	});
</script>

<div class={inline ? 'contents' : 'slot-zone'} data-zone={name}>
	{#each slots as slot (slot.id)}
		<div class={inline ? 'contents' : 'slot-item mb-4 last:mb-0'}>
			<svelte:boundary>
				<!-- svelte-ignore state_referenced_locally -- keyed by slot.id and memoized per slot -->
				{const Component = await componentLoader(slot)}
				{#if 'default' in Component}
					<Component.default {...props} {...slot.props} />
				{:else}
					<Component {...props} {...slot.props} />
				{/if}
				{#snippet pending()}
					<div class="h-20 w-full animate-pulse rounded bg-(--admin-bg-card)"></div>
				{/snippet}
				{#snippet failed(error)}
					<div
						class="rounded border border-error-500/50 bg-error-500/10 p-2 text-xs text-error-600 dark:bg-error-900/10 dark:text-error-500"
					>
						<strong>Slot Error ({slot.id}):</strong>
						{error instanceof Error ? error.message : String(error)}
					</div>
				{/snippet}
			</svelte:boundary>
		</div>
	{/each}
</div>
