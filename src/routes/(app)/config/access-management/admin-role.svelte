<!--
@file src/routes/(app)/config/access-management/admin-role.svelte
@component
**This component manages the selection and updating of the administrator role within the application**

@example
<AdminRole bind:roleData={roleData} />

### Props
- `roleData`: An object containing role data, including the current admin role and available roles.

It provides functionality to:
- Load and display available roles, excluding the current administrator role.
- Allow users to select a new role for the administrator using a dropdown menu.
- Display the current and selected administrator roles.
- Show "Save Changes" and "Cancel" buttons when a new role is selected, and handle the save or cancel operation.
- Provide feedback to the user through notifications after saving changes.
-->

<script lang="ts">
	// Types
	import type { Role } from '@src/databases/auth/types';
	// Components
	import { toast } from '@src/stores/toast.svelte.ts';
	import {
		access_admin_role_heading,
		access_admin_role_intro,
		access_admin_role_current,
		access_admin_role_selected,
		access_admin_role_placeholder,
		access_saving,
		button_cancel,
		common_save_changes
	} from '@src/paraglide/messages';
	import { showConfirm } from '@utils/modal.svelte';
	import { tick } from 'svelte';
	import Button from '@components/ui/button.svelte';
	import HelpIcon from '@components/ui/help-icon.svelte';
	import Select from '@components/ui/select.svelte';
	import Tooltip from '@components/ui/tooltip.svelte';

	const { roleData, setRoleData } = $props();

	// Reactive state
	const error = $state(null);
	let currentAdminRole: string | null = $state(null);
	let currentAdminName: string | null = $state(null);
	let isSaving = $state(false);
	let notification: string | null = $state(null); // Explicitly type as string | null
	let selectedAdminRole: string = $state('');

	// Derived state for computed values
	const availableRoles = $derived(roleData.filter((role: Role) => role._id !== currentAdminRole));
	const adminRoleOptions = $derived(
		availableRoles.map((role: Role) => ({
			value: role._id,
			label: role.name
		}))
	);
	const hasChanges = $derived(Boolean(selectedAdminRole) && selectedAdminRole !== currentAdminRole);
	const selectedRoleName = $derived(
		availableRoles.find((r: Role) => r._id === selectedAdminRole)?.name ?? selectedAdminRole
	);

	// Initialize component data (run once)
	$effect(() => {
		// Only initialize if data hasn't been loaded yet
		if (!currentAdminRole && roleData.length > 0) {
			const currentAdmin = roleData.find((role: Role) => role.isAdmin === true);
			if (currentAdmin) {
				currentAdminRole = currentAdmin._id;
				currentAdminName = currentAdmin.name;
			}
		}
	});

	// Function to save the new admin role
	const saveAdminRole = async () => {
		const newRole = roleData.find((r: Role) => r._id === selectedAdminRole);
		const newRoleName = newRole?.name || selectedAdminRole;

		showConfirm({
			title: 'Change Administrator Role',
			body: `Are you sure you want to change the Administrator Role to "${newRoleName}"? This is a critical security action that will change who has full system access.`,
			onConfirm: async () => {
				try {
					isSaving = true;
					notification = null;

					// Ensure DOM updates before save process begins
					await tick();

					currentAdminRole = selectedAdminRole;
					try {
						const result = roleData.map((cur: Role) => {
							if (cur._id === selectedAdminRole) {
								currentAdminName = cur.name;
								return { ...cur, isAdmin: true };
							}
							if (cur.isAdmin === true) {
								return { ...cur, isAdmin: false };
							}
							return cur;
						});
						setRoleData(result);
					} catch (_error) {
						toast.error('Network error occurred while updating config file');
					}
					notification = 'Admin role changed. Click "Save" at the top to apply changes.';
					toast.success('Admin role updated locally.');
				} catch (err) {
					notification = `Failed to save admin role: ${err instanceof Error ? err.message : String(err)}`;
				} finally {
					isSaving = false;
				}
			}
		});
	};

	// Function to cancel changes and reset the selected role
	const cancelChanges = () => {
		selectedAdminRole = '';
	};
</script>

{#if error}
	<p class="error">{error}</p>
{:else}
	<div class="mx-auto max-w-lg space-y-3 p-2 sm:p-4">
		<div class="text-center">
			<h3 class="text-lg sm:text-xl font-bold">{access_admin_role_heading()}</h3>
			<p class="hidden sm:block mt-1 text-sm text-(--admin-text-muted)">
				{access_admin_role_intro()}
			</p>
		</div>

		<!-- Display current admin role -->
		<div
			class="flex items-center justify-between rounded-lg border border-(--admin-border-default) bg-surface-500/10 px-3 py-2.5 text-sm"
		>
			<span class="text-(--admin-text-muted)">{access_admin_role_current()}</span>
			<span class="font-semibold text-tertiary-900 dark:text-primary-400">{currentAdminName}</span>
		</div>

		<!-- Dropdown to select admin role -->
		<Select
			bind:value={selectedAdminRole}
			options={adminRoleOptions}
			placeholder={access_admin_role_placeholder()}
		>
			{#snippet labelSnippet()}
				<div class="flex items-center gap-1.5 text-sm font-semibold text-(--admin-text-body)">
					<span>Select new Administrator Role:</span>
					<Tooltip
						title="The role that possesses unrestricted system-wide administrative privileges by default."
					>
						<HelpIcon ariaLabel="Administrator role information" />
					</Tooltip>
				</div>
			{/snippet}
		</Select>

		<!-- Save and Cancel Buttons -->
		{#if hasChanges}
			<p class="text-center text-sm sm:text-start">
				{access_admin_role_selected()}
				<span class="ms-2 font-semibold text-tertiary-600 dark:text-primary-400"
					>{selectedRoleName}</span
				>
			</p>
			<div class="flex gap-2 pt-1">
				<Button variant="outline" onclick={cancelChanges} class="flex-1 sm:flex-initial"
					>{button_cancel()}</Button
				>
				<Button
					variant="primary"
					onclick={saveAdminRole}
					disabled={isSaving}
					class="flex-1 sm:flex-initial"
				>
					{#if isSaving}
						{access_saving()}
					{:else}
						{common_save_changes()}
					{/if}
				</Button>
			</div>
		{/if}

		<!-- Notification Message -->
		{#if notification}
			<p class="text-sm text-success-900 dark:text-success-400">{notification}</p>
		{/if}
	</div>
{/if}
