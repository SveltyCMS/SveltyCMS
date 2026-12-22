<!--
@file src/routes/(site)/account/orders/[id]/receipt/+page.svelte
@component Printable HTML receipt (use the browser print dialog for PDF).
Server-read; no initial fetch.
-->
<script lang="ts">
	interface ReceiptLine {
		title: string;
		qty: number;
	}

	interface ReceiptOrder {
		orderNumber: string;
		status: string;
		customerName: string;
		shippingAddress: string;
		invoiceNumber: string;
		items: ReceiptLine[];
		netTotal: number;
		taxRate: number;
		taxTotal: number;
		total: number;
		currency: string;
		vatNote: string;
	}

	interface ReceiptData {
		order: ReceiptOrder | null;
	}

	let { data }: { data: ReceiptData } = $props();

	const order = $derived(data.order);
</script>

<svelte:head>
	<title>Receipt {order?.orderNumber || ''}</title>
</svelte:head>

{#if order}
	<article class="mx-auto max-w-xl bg-white p-8 text-black print:p-0">
		<h1 class="text-xl font-bold">Receipt</h1>
		<p>{order.orderNumber}</p>
		<p class="capitalize">{order.status}</p>
		{#if order.customerName}<p class="mt-2">{order.customerName}</p>{/if}
		{#if order.shippingAddress}
			<p class="whitespace-pre-wrap text-sm">
				{order.shippingAddress}
			</p>
		{/if}
		<p class="mt-2 text-sm">Invoice {order.invoiceNumber || '—'}</p>
		<ul class="mt-4 text-sm">
			{#each order.items as line, index (line.title + index)}
				<li>{line.qty} × {line.title}</li>
			{/each}
		</ul>
		<p class="mt-4 tabular-nums">
			Net {order.netTotal.toFixed(2)}
			{order.currency}
		</p>
		<p class="tabular-nums">
			VAT {order.taxRate ? `${order.taxRate}%` : ''}
			{order.taxTotal.toFixed(2)}
			{order.currency}
		</p>
		<p class="font-semibold tabular-nums">
			Total {order.total.toFixed(2)}
			{order.currency}
		</p>
		{#if order.vatNote}<p class="mt-2 text-sm">{order.vatNote}</p>{/if}
		<button
			type="button"
			class="mt-6 text-sm underline print:hidden"
			onclick={() => window.print()}
		>
			Print / save as PDF
		</button>
	</article>
{/if}
