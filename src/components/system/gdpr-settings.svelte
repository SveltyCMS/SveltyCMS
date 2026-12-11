<!--
@file src/components/system/gdpr-settings.svelte
@component
**GDPR settings component for managing user data export and anonymization**

### Props
- `group`: The setting group containing GDPR settings

### Features
- Exports user data to JSON
- Anonymizes user data
- Supports both dark and light mode
- Uses toast for notifications
-->

<script lang="ts">
	import AdminCard from '@components/admin-card.svelte';
	import Button from '@components/ui/button.svelte';
	import GroupIcon from '@src/components/group-icon.svelte';
	import Input from '@components/ui/input.svelte';
	import { toast } from '@src/stores/toast.svelte.ts';
	import { clientJsonHeaders } from '@utils/security/client-csrf';
	import type { SettingGroup } from '@src/services/system/settings-groups.meta';
	import { nowISODateString } from '@utils/date';
	import { getErrorMessage } from '@utils/error-handling';

	interface Props {
		group: SettingGroup;
	}

	let { group }: Props = $props();

	let userIdExport = $state('');
	let userIdAnonymize = $state('');
	let loadingExport = $state(false);
	let loadingAnonymize = $state(false);
	let confirmAnonymize = $state(false);

	async function handleExport() {
		if (!userIdExport) {
			return;
		}
		loadingExport = true;
		try {
			const res = await fetch('/api/gdpr', {
				method: 'POST',
				headers: clientJsonHeaders(),
				body: JSON.stringify({ action: 'export', userId: userIdExport })
			});
			const result = await res.json();
			if (result.success) {
				// Trigger download
				const blob = new Blob([JSON.stringify(result.data, null, 2)], {
					type: 'application/json'
				});
				const url = window.URL.createObjectURL(blob);
				const a = document.createElement('a');
				a.href = url;
				a.download = `user-export-${userIdExport}-${nowISODateString()}.json`;
				document.body.appendChild(a);
				a.click();
				document.body.removeChild(a);
				window.URL.revokeObjectURL(url);
				toast.success('Data export downloaded successfully.');
			} else {
				toast.error({ description: result.error || 'Export failed' });
			}
		} catch (err) {
			toast.error({ description: getErrorMessage(err) || 'Export error' });
		} finally {
			loadingExport = false;
		}
	}

	async function handleAnonymize() {
		if (!userIdAnonymize) {
			return;
		}
		if (!confirmAnonymize) {
			confirmAnonymize = true;
			setTimeout(() => (confirmAnonymize = false), 3000); // Reset after 3s
			return;
		}

		loadingAnonymize = true;
		try {
			const res = await fetch('/api/gdpr', {
				method: 'POST',
				headers: clientJsonHeaders(),
				body: JSON.stringify({ action: 'anonymize', userId: userIdAnonymize })
			});
			const result = await res.json();
			if (result.success) {
				toast.success(`User ${userIdAnonymize} successfully anonymized.`);
				userIdAnonymize = '';
				confirmAnonymize = false;
			} else {
				toast.error({ description: result.error || 'Anonymization failed' });
			}
		} catch (err) {
			toast.error({ description: getErrorMessage(err) || 'Anonymization error' });
		} finally {
			loadingAnonymize = false;
		}
	}
</script>

<div class="space-y-6 max-w-full pb-32">
	<!-- Header -->
	<div class="mb-6">
		<h2 class="mb-2 text-xl font-bold md:text-2xl flex items-center gap-2">
			<GroupIcon icon={group.icon} />
			{group.name}
		</h2>
		<p class="text-sm text-(--admin-text-muted)">{group.description}</p>
	</div>

	<!-- Info Alert -->
	<div
		class="rounded border-s-4 border-tertiary-500 bg-tertiary-500/10 p-4 mb-6 dark:border-primary-500 dark:bg-primary-500/10"
	>
		<div class="flex items-start gap-3">
			<iconify-icon
				icon="mdi:shield-check"
				width="24"
				class="text-tertiary-500 dark:text-primary-500 mt-0.5 shrink-0"
			></iconify-icon>
			<div>
				<h3 class="font-bold text-sm text-(--admin-text-body)">Compliance Tools</h3>
				<p class="text-xs text-(--admin-text-muted) mt-1">
					These tools perform permanent actions to comply with GDPR Articles 17 & 20. All actions
					are strictly logged in the Audit Trail.
				</p>
			</div>
		</div>
	</div>

	<div class="grid grid-cols-1 md:grid-cols-2 gap-6">
		<!-- Data Export (Article 20) -->
		<AdminCard class="p-6 rounded space-y-4">
			<div class="flex items-center gap-3 mb-2">
				<div
					class="p-2 rounded-full bg-tertiary-500/10 text-tertiary-500 dark:bg-primary-500/10 dark:text-primary-500"
				>
					<iconify-icon icon="mdi:database-export" width="24"></iconify-icon>
				</div>
				<div>
					<h3 class="font-bold">Data Portability</h3>
					<p class="text-xs text-(--admin-text-muted)">Export all user data to JSON</p>
				</div>
			</div>

			<div>
				<Input
					label="User ID"
					type="text"
					placeholder="Enter user UUID or email..."
					bind:value={userIdExport}
				/>
				<p class="mt-1 text-xs text-(--admin-text-muted)">
					The unique user identifier or account email address whose personal data will be compiled
					and exported.
				</p>
			</div>

			<Button
				variant="tertiary"
				disabled={!userIdExport || loadingExport}
				onclick={handleExport}
				class="w-full"
			>
				{#if loadingExport}
					<iconify-icon icon="mdi:loading" class="animate-spin me-2"></iconify-icon>
					Exporting...
				{:else}
					Download JSON
				{/if}
			</Button>
		</AdminCard>

		<!-- Right to Erasure (Article 17) -->
		<AdminCard class="p-6 rounded space-y-4">
			<div class="flex items-center gap-3 mb-2">
				<div class="p-2 rounded-full bg-error-500/10 text-error-500">
					<iconify-icon icon="mdi:account-remove" width="24"></iconify-icon>
				</div>
				<div>
					<h3 class="font-bold">Right to Erasure</h3>
					<p class="text-xs text-(--admin-text-muted)">Permanently anonymize user</p>
				</div>
			</div>

			<div>
				<Input
					label="User ID"
					type="text"
					placeholder="Enter user UUID or email..."
					bind:value={userIdAnonymize}
				/>
				<p class="mt-1 text-xs text-(--admin-text-muted)">
					The user identifier to permanently scrub and anonymize. Associated audit events remain
					anonymized.
				</p>
			</div>

			<Button
				variant="error"
				disabled={!userIdAnonymize || loadingAnonymize}
				onclick={handleAnonymize}
				class="{confirmAnonymize ? ' ' : ' '} w-full transition-all"
			>
				{#if loadingAnonymize}
					<iconify-icon icon="mdi:loading" class="animate-spin me-2"></iconify-icon>
					Processing...
				{:else if confirmAnonymize}
					⚠️ Confirm Anonymization?
				{:else}
					Anonymize User
				{/if}
			</Button>
			{#if confirmAnonymize}
				<p class="text-xs text-center text-error-500 animate-pulse">
					Click again to confirm. This action cannot be undone.
				</p>
			{/if}
		</AdminCard>
	</div>
</div>
