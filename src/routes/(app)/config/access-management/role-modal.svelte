<!--
@file src/routes/(app)/config/access-management/role-modal.svelte
@component
**This component provides a modal for creating and editing roles in the access management system. It allows users to enter role name, description, and select associated permissions.**

@example
<RoleModal />

### Props
- `isEditMode`: A boolean indicating whether the modal is in edit mode
- `currentRoleId`: The ID of the role being edited
- `roleName`: The name of the role being edited
- `roleDescription`: The description of the role being edited
- `currentGroupName`: The group name of the role being edited
- `selectedPermissions`: An array of permission IDs associated with the role

### Features
- Displays a modal for creating or editing a role
- Allows users to enter role name, description, and select associated permissions
- Handles form submission and updates the role data accordingly
-->

<script lang="ts">
	import {
		access_permissions_search_aria,
		access_role_copy_placeholder,
		access_role_description_placeholder,
		access_role_name_placeholder,
		access_role_no_permissions,
		access_role_permissions_label,
		button_cancel,
		table_search_placeholder
	} from '@src/paraglide/messages';
	import { modalState } from '@utils/modal.svelte';
	import type { SvelteComponent } from 'svelte';
	import AdminCard from '@components/admin-card.svelte';
	import Button from '@components/ui/button.svelte';
	import Checkbox from '@components/ui/checkbox.svelte';
	import HelpIcon from '@components/ui/help-icon.svelte';
	import Input from '@components/ui/input.svelte';
	import Select from '@components/ui/select.svelte';
	import Textarea from '@components/ui/textarea.svelte';
	import Tooltip from '@components/ui/tooltip.svelte';

	interface Props {
		currentGroupName: string;
		currentRoleId: string;
		isEditMode: boolean;
		/** Optional host bridge (legacy); prefer `close` from DialogManager */
		parent?: { onClose?: () => void } | SvelteComponent | null;
		/** Injected by dialog-manager as modalState.close.bind(modalState) */
		close?: (value?: unknown) => void;
		roleDescription: string;
		roleName: string;
		selectedPermissions?: string[];
		permissions?: import('@src/databases/auth/types').Permission[];
		roles?: import('@src/databases/auth/types').Role[];
	}

	const {
		parent = null,
		close: closeModal,
		isEditMode,
		currentRoleId,
		roleName,
		roleDescription,
		currentGroupName,
		selectedPermissions = [],
		permissions = [],
		roles = []
	}: Props = $props();

	function dismiss(value: unknown = false) {
		if (typeof closeModal === 'function') {
			closeModal(value);
			return;
		}
		const p = parent as { onClose?: (v?: unknown) => void } | null;
		if (p && typeof p.onClose === 'function') {
			p.onClose(value);
			return;
		}
		modalState.close(value);
	}

	let formName = $state('');
	let formDescription = $state('');
	let localSelectedPermissions = $state<string[]>([]);
	let permSearch = $state('');
	let copyFromRoleId = $state('');

	$effect(() => {
		formName = roleName;
		formDescription = roleDescription;
		localSelectedPermissions = [...selectedPermissions];
	});

	const filteredPermissions = $derived(
		permissions.filter(
			(p) =>
				p.name.toLowerCase().includes(permSearch.toLowerCase()) ||
				p._id.toLowerCase().includes(permSearch.toLowerCase())
		)
	);

	const copyRoleOptions = $derived(
		roles
			.filter((r) => r._id !== currentRoleId && !r.isAdmin)
			.map((r) => ({ value: r._id, label: r.name }))
	);

	function togglePermission(id: string) {
		if (localSelectedPermissions.includes(id)) {
			localSelectedPermissions = localSelectedPermissions.filter((p) => p !== id);
		} else {
			localSelectedPermissions = [...localSelectedPermissions, id];
		}
	}

	function handleCopyPermissions(roleId: string) {
		if (!roleId) return;
		const sourceRole = roles.find((r) => r._id === roleId);
		if (sourceRole) {
			localSelectedPermissions = [...sourceRole.permissions];
		}
		copyFromRoleId = '';
	}

	function onFormSubmit(event: SubmitEvent): void {
		event.preventDefault();
		if (!formName?.trim()) return;

		dismiss({
			roleName: formName.trim(),
			roleDescription: formDescription,
			currentGroupName,
			selectedPermissions: localSelectedPermissions,
			currentRoleId
		});
	}
</script>

<AdminCard
	class="w-modal space-y-4 p-4 shadow-xl border border-(--admin-border-default)"
	data-testid="role-modal"
>
	<header class="text-center text-2xl font-bold" data-testid="role-modal-title">
		{isEditMode ? 'Edit Role' : 'Create New Role'}
	</header>

	<form
		class="modal-form space-y-4 border border-(--admin-border-default) p-4 rounded overflow-y-auto max-h-[60vh]"
		onsubmit={onFormSubmit}
		id="roleForm"
		data-testid="role-form"
	>
		<Input
			name="roleName"
			bind:value={formName}
			placeholder={access_role_name_placeholder()}
			required
			data-testid="role-name-input"
		>
			{#snippet labelSnippet()}
				<div class="flex items-center gap-1.5 text-sm font-semibold text-(--admin-text-body)">
					<span>Role Name</span>
					<Tooltip
						title="Unique human-readable title for this permission role (e.g., Content Editor, Moderator)."
					>
						<HelpIcon ariaLabel="Role name information" />
					</Tooltip>
				</div>
			{/snippet}
		</Input>
		<Textarea
			id="role-description"
			bind:value={formDescription}
			placeholder={access_role_description_placeholder()}
			rows={3}
			data-testid="role-description-input"
		>
			{#snippet labelSnippet()}
				<div class="flex items-center gap-1.5 text-sm font-semibold text-(--admin-text-body)">
					<span>Role Description</span>
					<Tooltip
						title="Summary of permissions and responsibilities assigned to users with this role."
					>
						<HelpIcon ariaLabel="Role description information" />
					</Tooltip>
				</div>
			{/snippet}
		</Textarea>

		<div class="space-y-2">
			<div class="flex items-center justify-between gap-2">
				<span class="font-bold"
					>{access_role_permissions_label({ count: localSelectedPermissions.length })}</span
				>
				<div class="flex gap-2">
					<Select
						bind:value={copyFromRoleId}
						options={copyRoleOptions}
						placeholder={access_role_copy_placeholder()}
						size="sm"
						onchange={handleCopyPermissions}
						class="min-w-44"
					/>
					<Input
						bind:value={permSearch}
						placeholder={table_search_placeholder()}
						aria-label={access_permissions_search_aria()}
						class="max-w-37.5"
						inputClass="text-sm h-8"
					/>
				</div>
			</div>

			<AdminCard
				class="h-48 overflow-y-auto border border-(--admin-border-default) bg-surface-500/10! p-2 dark:bg-surface-900/20!"
			>
				{#each filteredPermissions as perm (perm._id)}
					<div class="p-1 hover:bg-surface-500/20 dark:hover:bg-surface-900/20 rounded">
						<Checkbox
							checked={localSelectedPermissions.includes(perm._id)}
							onchange={() => togglePermission(perm._id)}
							label={perm.name}
						/>
					</div>
				{:else}
					<div class="text-center p-4 text-(--admin-text-muted) text-sm">
						{access_role_no_permissions()}
					</div>
				{/each}
			</AdminCard>
		</div>
	</form>

	<footer class="modal-footer flex justify-end gap-4">
		<Button
			variant="ghost"
			onclick={() => dismiss(false)}
			data-testid="role-modal-cancel"
			class="text-(--admin-text-muted)"
		>
			{button_cancel()}
		</Button>
		<Button variant="primary" type="submit" form="roleForm" data-testid="role-modal-submit">
			{isEditMode ? 'Update' : 'Create'}
		</Button>
	</footer>
</AdminCard>
