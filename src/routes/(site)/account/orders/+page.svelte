<!--
@file src/routes/(site)/account/orders/+page.svelte
@component Customer order history — server-read list, no initial fetch on mount.
-->
<script lang="ts">
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();
</script>

<h1 class="text-2xl font-bold">Orders</h1>
{#if data.error}
	<p class="mt-3 text-sm text-error-500" role="alert">{data.error}</p>
{:else if !data.orders.length}
	<p class="mt-4 text-sm text-surface-500">No orders yet.</p>
{:else}
	<ul class="mt-6 space-y-2" aria-label="Past orders">
		{#each data.orders as order (order._id)}
			<li
				class="flex items-center justify-between rounded border border-surface-500/30 px-3 py-2 dark:border-surface-500/40"
			>
				<div>
					<a href="/account/orders/{order._id}" class="font-medium" data-preload="smart"
						>{order.orderNumber}</a
					>
					<div class="text-xs capitalize text-surface-500">{order.status}</div>
				</div>
				<div class="tabular-nums">{Number(order.total || 0).toFixed(2)}</div>
			</li>
		{/each}
	</ul>
{/if}
