<!--
@file src/routes/(site)/account/orders/[id]/+page.svelte
@component Order detail: cancel window, reorder, receipt, digital downloads.
Reads are server-loaded; mutations refresh the route data.
-->
<script lang="ts">
	import { refreshAll } from '$app/navigation';
	import { page } from '$app/state';
	import Button from '@components/ui/button.svelte';
	import { clientJsonHeaders } from '@utils/security/client-csrf';

	interface OrderLine {
		title: string;
		qty: number;
		sku: string;
	}

	interface OrderView {
		_id: string;
		orderNumber: string;
		status: string;
		total: number;
		currency: string;
		items: OrderLine[];
		canCancel: boolean;
	}

	interface DownloadFile {
		title: string;
		token: string;
	}

	interface OrderDetailData {
		order: OrderView | null;
		downloads: DownloadFile[];
		error: string;
	}

	let { data }: { data: OrderDetailData } = $props();
	let message = $state('');
	let error = $state('');
	let busyAction = $state<'cancel' | 'reorder' | null>(null);

	const id = $derived(page.params.id);
	const order = $derived(data.order);
	const downloads = $derived(data.downloads);

	async function cancel() {
		if (busyAction !== null) return;
		error = '';
		message = '';
		busyAction = 'cancel';
		try {
			const res = await fetch(`/api/commerce/orders/${id}/cancel`, {
				method: 'POST',
				headers: clientJsonHeaders(),
				body: '{}'
			});
			const body = await res.json().catch(() => ({}));
			if (res.ok) {
				message = 'Order cancelled';
				await refreshAll();
			} else {
				error = body.message || 'Cannot cancel';
			}
		} catch {
			error = 'Network error — could not cancel order. Please try again.';
		} finally {
			busyAction = null;
		}
	}

	async function reorder() {
		if (busyAction !== null) return;
		error = '';
		message = '';
		busyAction = 'reorder';
		try {
			const res = await fetch(`/api/commerce/orders/${id}/reorder`, {
				method: 'POST',
				headers: clientJsonHeaders(),
				body: '{}'
			});
			if (res.ok) {
				window.location.href = '/cart';
				return;
			}
			const body = await res.json().catch(() => ({}));
			error = body.message || 'Reorder failed';
		} catch {
			error = 'Network error — could not reorder. Please try again.';
		} finally {
			busyAction = null;
		}
	}
</script>

{#if data.error}
	<p class="text-sm text-error-500" role="alert">{data.error}</p>
{:else if !order}
	<p class="text-sm text-(--admin-text-muted)">Loading…</p>
{:else}
	<h1 class="text-2xl font-bold">{order.orderNumber}</h1>
	<p class="mt-1 capitalize text-(--admin-text-muted)">{order.status}</p>
	<p class="mt-2 tabular-nums font-semibold">
		{order.total.toFixed(2)}
		{order.currency}
	</p>
	{#if error}
		<p class="mt-2 text-sm text-error-500" role="alert">{error}</p>
	{:else if message}
		<p class="mt-2 text-sm" role="status">{message}</p>
	{/if}
	<ul class="mt-4 space-y-1 text-sm">
		{#each order.items as line (line.sku)}
			<li>
				{line.qty} × {line.title}
				<span class="font-mono text-(--admin-text-muted)">{line.sku}</span>
			</li>
		{/each}
	</ul>
	<div class="mt-6 flex flex-wrap gap-2">
		<Button variant="outline" size="sm" href="/account/orders/{id}/receipt">Receipt</Button>
		<Button
			variant="primary"
			size="sm"
			loading={busyAction === 'reorder'}
			disabled={busyAction !== null}
			onclick={reorder}
		>
			Reorder
		</Button>
		{#if order.canCancel}
			<Button
				variant="ghost"
				size="sm"
				loading={busyAction === 'cancel'}
				disabled={busyAction !== null}
				onclick={cancel}
			>
				Cancel order
			</Button>
		{/if}
	</div>
	{#if downloads.length}
		<h2 class="mt-8 text-lg font-semibold">Downloads</h2>
		<ul class="mt-2 space-y-1">
			{#each downloads as file (file.token)}
				<li>
					<a
						href="/api/commerce/downloads?token={encodeURIComponent(file.token)}"
						class="text-tertiary-600 hover:underline dark:text-primary-400"
					>
						{file.title}
					</a>
				</li>
			{/each}
		</ul>
	{/if}
{/if}
