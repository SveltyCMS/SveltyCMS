<!--
@file src/components/system/widget-discovery-banner.svelte
@description Admin banner for widgets found on disk but not yet active in the
database registry. One click registers the missing rows (inactive) and activates
them, so the "Sync Widgets" step is no longer needed.

@props
- `widgets` (string[]): discovered-but-unregistered widget names. Empty hides the banner.
- `tenantId` (string | null): registry scope for the enable call.

Features:
- Dismissal is per discovered set (localStorage keyed by the joined names), so a
  new widget re-surfaces the banner while an ignored set stays hidden.
- Uses the existing localized message keys — no new hardcoded admin copy.
- Announcement is polite (`role="status"`), and both actions have accessible names.
-->

<script lang="ts">
	import { onMount } from 'svelte';
	import { invalidateAll } from '$app/navigation';
	import Button from '@components/ui/button.svelte';
	import {
		activate,
		builder_ts_available_widgets,
		button_dismiss,
		common_error
	} from '@src/paraglide/messages';
	import { toast } from '@src/stores/toast.svelte';
	import { logger } from '@utils/logger';
	import { clientJsonHeaders } from '@utils/security/client-csrf';

	interface Props {
		widgets?: string[];
		tenantId?: string | null;
	}

	let { widgets = [], tenantId = null }: Props = $props();

	const storageKey = $derived(`svelty:widgets-dismissed:${widgets.join('|')}`);
	let dismissed = $state(false);
	let busy = $state(false);

	const visible = $derived(widgets.length > 0 && !dismissed);
	const preview = $derived(widgets.slice(0, 3));
	const overflow = $derived(Math.max(0, widgets.length - preview.length));

	onMount(() => {
		try {
			dismissed = localStorage.getItem(storageKey) === '1';
		} catch {
			// catch-allow: storage can be disabled; the banner simply stays visible
		}
	});

	function dismiss() {
		dismissed = true;
		try {
			localStorage.setItem(storageKey, '1');
		} catch {
			// catch-allow: storage can be disabled; dismissal is best-effort
		}
	}

	async function enableAll() {
		if (busy) return;
		busy = true;
		try {
			const response = await fetch('/api/system/widgets?action=enable-available', {
				method: 'POST',
				headers: clientJsonHeaders(),
				body: JSON.stringify({ tenantId })
			});
			if (!response.ok) throw new Error(`HTTP ${response.status}`);
			await invalidateAll();
		} catch (err) {
			logger.error('[widgets] enable-available failed', err);
			toast.error(common_error());
		} finally {
			busy = false;
		}
	}
</script>

{#if visible}
	<aside
		class="mx-4 mt-4 flex flex-col gap-3 rounded-lg border border-warning-500/30 bg-warning-500/10 px-4 py-3 text-start sm:flex-row sm:items-center sm:justify-between"
		role="status"
		aria-live="polite"
		data-testid="widget-discovery-banner"
	>
		<p class="text-sm text-warning-900 dark:text-warning-400">
			<strong>{builder_ts_available_widgets()}</strong>
			<span class="ms-2">{preview.join(', ')}{overflow > 0 ? ` +${overflow}` : ''}</span>
		</p>
		<div class="flex shrink-0 items-center gap-2">
			<Button variant="primary" size="sm" onclick={enableAll} disabled={busy}>
				{activate()}
			</Button>
			<Button variant="ghost" size="sm" onclick={dismiss} disabled={busy}>
				{button_dismiss()}
			</Button>
		</div>
	</aside>
{/if}
