<!--
@file src/routes/(site)/account/addresses/+page.svelte
@component Customer address book — server-read list; saving refreshes the route data.
No initial fetch.
-->
<script lang="ts">
	import { refreshAll } from '$app/navigation';
	import Button from '@components/ui/button.svelte';
	import Input from '@components/ui/input.svelte';
	import { clientJsonHeaders } from '@utils/security/client-csrf';

	interface AddressRow {
		_id: string;
		line1: string;
		city: string;
		postal: string;
		country: string;
	}

	interface AddressesData {
		addresses: AddressRow[];
		error: string;
	}

	let { data }: { data: AddressesData } = $props();
	let line1 = $state('');
	let city = $state('');
	let postal = $state('');
	let country = $state('');
	let error = $state('');
	let submitting = $state(false);

	async function save(event: Event) {
		event.preventDefault();
		if (submitting) return;
		error = '';
		submitting = true;
		try {
			const res = await fetch('/api/commerce/addresses', {
				method: 'POST',
				headers: clientJsonHeaders(),
				body: JSON.stringify({ line1, city, postal, country, isDefaultShipping: true })
			});
			const body = await res.json().catch(() => ({}));
			if (!res.ok) {
				error = body.message || 'Could not save';
				return;
			}
			line1 = city = postal = country = '';
			await refreshAll();
		} catch {
			error = 'Network error — could not save address. Please try again.';
		} finally {
			submitting = false;
		}
	}
</script>

<h1 class="text-2xl font-bold">Addresses</h1>
{#if error || data.error}
	<p class="mt-2 text-sm text-error-500" role="alert">{error || data.error}</p>
{/if}
<ul class="mt-4 space-y-2 text-sm">
	{#each data.addresses as addr (addr._id)}
		<li class="rounded border border-surface-500/30 p-3 dark:border-surface-500/40">
			{addr.line1}, {addr.city}
			{addr.postal}, {addr.country}
		</li>
	{/each}
</ul>
<form class="mt-6 space-y-3" onsubmit={save}>
	<Input bind:value={line1} required aria-label="Street" placeholder="Street" />
	<Input bind:value={city} required aria-label="City" placeholder="City" />
	<Input bind:value={postal} required aria-label="Postal code" placeholder="Postal" />
	<Input bind:value={country} required aria-label="Country" placeholder="DE" />
	<Button type="submit" variant="primary" loading={submitting} disabled={submitting}>
		Save address
	</Button>
</form>
