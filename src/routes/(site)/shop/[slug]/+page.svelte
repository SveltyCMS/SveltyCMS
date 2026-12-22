<!--
@file src/routes/(site)/shop/[slug]/+page.svelte
@component Published product. Price is the gross amount.
-->
<script lang="ts">
	import Button from '@components/ui/button.svelte';
	import { hydration } from '@src/stores/hydration.svelte';
	import CommerceLegalBar from '@components/site/commerce-legal-bar.svelte';
	import { clientJsonHeaders } from '@utils/security/client-csrf';

	let { data } = $props();
	let message = $state('');
	let error = $state('');
	let busy = $state(false);

	/** JSON-LD payload is pre-escaped against script-breakout attacks via serializeJsonLd. */
	const safeHtml = (content: string) => content;

	async function addToCart() {
		if (busy) return;
		message = '';
		error = '';
		busy = true;
		try {
			const res = await fetch('/api/commerce/cart', {
				method: 'POST',
				headers: clientJsonHeaders(),
				body: JSON.stringify({ productId: data.product.id, qty: 1 })
			});
			const body = await res.json().catch(() => ({}));
			if (res.ok) message = 'Added to cart';
			else error = body.message || 'Could not add to cart';
		} catch {
			error = 'Network error — could not reach the server. Please try again.';
		} finally {
			busy = false;
		}
	}
</script>

<section class="mx-auto max-w-3xl px-4 py-10 sm:px-6">
	<p class="text-sm">
		<a class="text-tertiary-600 hover:underline dark:text-primary-400" href="/shop">Shop</a>
	</p>
	<h1 class="mt-2 text-2xl font-bold">{data.product.title}</h1>
	<p class="mt-1 font-mono text-sm text-(--admin-text-muted)">{data.product.sku || '—'}</p>
	<p class="mt-4 text-xl">
		<span class="tabular-nums">{data.product.price.toFixed(2)}</span>
		{data.currency}
	</p>
	<p class="text-sm text-(--admin-text-muted)">{data.vatLabel}</p>
	{#if data.product.priorPriceLabel}
		<p class="text-sm text-(--admin-text-muted)">{data.product.priorPriceLabel}</p>
	{/if}
	{#if data.product.summary}<p class="mt-4">{data.product.summary}</p>{/if}
	{#if data.product.description}
		<p class="mt-2 whitespace-pre-wrap text-sm">
			{data.product.description}
		</p>
	{/if}
	{#if error}
		<p class="mt-3 text-sm text-error-500" role="alert">{error}</p>
	{:else if message}
		<p class="mt-3 text-sm" role="status">{message}</p>
	{/if}
	<Button
		class="mt-4"
		variant="primary"
		loading={busy}
		disabled={!hydration.hydrated || busy}
		onclick={addToCart}
	>
		Add to cart
	</Button>
	<CommerceLegalBar labels={data.labels} />
</section>

<svelte:head>
	<title>{data.product.title} - Shop</title>
	{#if data.productJsonLd}
		<!-- eslint-disable-next-line svelte/no-at-html-tags -->
		<!-- slop:suppress security — serializeJsonLd escapes <, U+2028 and U+2029 before the script tag (seo-head.ts) -->
		{@html safeHtml(data.productJsonLd)}
	{/if}
</svelte:head>
