<!--
@file src/routes/(site)/cart/+page.svelte
@component Guest cart — server-read cart data (cookie + tenant). Quantity changes
post to /api/commerce/cart and refresh the route data. No initial fetch.
-->
<script lang="ts">
	import { refreshAll } from '$app/navigation';
	import Button from '@components/ui/button.svelte';
	import { clientJsonHeaders } from '@utils/security/client-csrf';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();
	let error = $state('');
	let busyKey = $state<string | null>(null);
	const cart = $derived(data.cart);

	async function setQty(line: { productId: string; variantSku?: string }, qty: number) {
		const key = line.productId + (line.variantSku || '');
		if (busyKey !== null) return;
		error = '';
		busyKey = key;
		try {
			const res = await fetch('/api/commerce/cart', {
				method: 'PATCH',
				headers: clientJsonHeaders(),
				body: JSON.stringify({ productId: line.productId, variantSku: line.variantSku, qty })
			});
			const body = await res.json().catch(() => ({}));
			if (!res.ok || body.success === false) {
				error = body.message || 'Could not update cart';
				return;
			}
			await refreshAll();
		} catch {
			error = 'Network error — could not update cart. Please try again.';
		} finally {
			busyKey = null;
		}
	}
</script>

<section class="mx-auto max-w-3xl px-4 py-10 sm:px-6">
	<h1 class="text-2xl font-bold">Cart</h1>
	{#if error || data.error}
		<p class="mt-4 text-sm text-error-500" role="alert">{error || data.error}</p>
	{/if}
	{#if !cart}
		<p class="mt-4 text-sm text-(--admin-text-muted)">Loading…</p>
	{:else if !cart.items?.length}
		<p class="mt-4 text-sm text-(--admin-text-muted)">Your cart is empty.</p>
	{:else}
		<ul class="mt-6 space-y-3" aria-label="Cart lines">
			{#each cart.items as line (line.productId + (line.variantSku || ''))}
				{const lineKey = $derived(line.productId + (line.variantSku || ''))}
				<li
					class="flex items-center justify-between gap-3 rounded border border-surface-500/30 px-3 py-2 dark:border-surface-500/40"
				>
					<div>
						<div class="font-medium">{line.title}</div>
						<div class="font-mono text-xs text-(--admin-text-muted)">{line.sku}</div>
					</div>
					<div class="flex items-center gap-2">
						<Button
							variant="ghost"
							size="sm"
							aria-label="Decrease quantity"
							disabled={busyKey !== null}
							onclick={() => setQty(line, line.qty - 1)}
						>
							-
						</Button>
						<span class="tabular-nums">{line.qty}</span>
						<Button
							variant="ghost"
							size="sm"
							aria-label="Increase quantity"
							disabled={busyKey !== null}
							loading={busyKey === lineKey}
							onclick={() => setQty(line, line.qty + 1)}
						>
							+
						</Button>
					</div>
				</li>
			{/each}
		</ul>
		<p class="mt-4 text-end font-semibold tabular-nums">Subtotal {cart.subtotal?.toFixed(2)}</p>
		<p class="text-end text-xs text-(--admin-text-muted)">inkl. MwSt. / incl. VAT</p>
		<Button class="mt-4" variant="primary" href="/checkout">Checkout</Button>
	{/if}
</section>
