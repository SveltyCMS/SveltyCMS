<!--
@file src/routes/(app)/config/access-management/roles.svelte
@component
**This component manages roles within the application's access management system**

@xample
<Roles />

### Props
- `roleData`: An object containing role data, including the current admin role and available roles.

It provides the following functionality:
- Load and display roles and their associated permissions.
- Allow users to create, edit, and delete roles through a modal interface.
- Allow bulk deletion of selected roles.
- Display a native modal for creating or editing roles with an intuitive UI for selecting associated permissions.
-->

<script lang="ts">
	import { toast } from '@src/stores/toast.svelte.ts';
	import {
		access_roles_create,
		access_roles_delete_selected,
		access_roles_dnd_instructions,
		access_roles_drag_aria,
		access_roles_edit,
		access_roles_heading,
		access_roles_intro,
		access_roles_none,
		access_roles_role_aria,
		access_roles_search_aria,
		access_roles_search_placeholder,
		access_tab_admin
	} from '@src/paraglide/messages';
	import type { Role } from '@src/databases/auth/types';
	import type { DatabaseId } from '@src/databases/db-interface';
	import { generateUUID } from '@utils/native-utils';
	import { nowISODateString } from '@utils/date';
	import { modalState } from '@utils/modal.svelte';
	import { SvelteSet } from 'svelte/reactivity';
	import { untrack } from 'svelte';
	import { attachDraggable, attachDroppable } from '@thisux/sveltednd';
	import type { DragDropState } from '@thisux/sveltednd';
	import Badge from '@components/ui/badge.svelte';
	import Button from '@components/ui/button.svelte';
	import Checkbox from '@components/ui/checkbox.svelte';
	import Input from '@components/ui/input.svelte';

	interface Props {
		roleData: any;
		setRoleData: (data: any) => void;
		updateModifiedCount?: (count: number) => void;
		/** Parent-owned draft revision; bumped on Reset and after a successful save. */
		draftEpoch?: number;
		permissions?: import('@src/databases/auth/types').Permission[];
	}

	let {
		roleData,
		setRoleData,
		updateModifiedCount,
		draftEpoch = 0,
		permissions = []
	}: Props = $props();

	// Rows are derived from the parent's canonical draft — never a private copy.
	// A Reset replaces `roleData`, so the list re-renders from the restored
	// baseline instead of keeping the edited rows alive (audit F03).
	const roles: (Role & { id: string })[] = $derived(
		(Array.isArray(roleData) ? (roleData as Role[]) : []).map((role) => ({
			...role,
			id: role._id as string
		}))
	);
	let roleSearchTerm = $state('');
	let error = $state<string | null>(null);

	const filteredRoles = $derived(
		roles.filter(
			(r) =>
				r.name.toLowerCase().includes(roleSearchTerm.toLowerCase()) ||
				r.description?.toLowerCase().includes(roleSearchTerm.toLowerCase())
		)
	);

	const modifiedRoles = new SvelteSet<string>();
	let selectedRoles = new SvelteSet<string>();

	// `draftEpoch` changes when the parent restores (Reset) or promotes (save)
	// the draft. Modification bookkeeping from the previous draft cannot describe
	// the new one, so empty both sets instead of preserving a stale count.
	let appliedDraftEpoch: number | null = null;
	$effect(() => {
		const epoch = draftEpoch;
		if (appliedDraftEpoch === null) {
			appliedDraftEpoch = epoch;
			return;
		}
		if (epoch === appliedDraftEpoch) return;
		appliedDraftEpoch = epoch;
		// The sets are outputs here, not inputs — do not add them as dependencies.
		untrack(() => {
			modifiedRoles.clear();
			selectedRoles.clear();
		});
	});

	let isEditMode = $state(false);
	let currentRoleId: string | null = $state(null);
	let currentGroupName = $state('');

	/** Strip the view-only `id` alias before the parent stores the draft. */
	const cleanRoles = (rows: (Role & { id: string })[]) => rows.map(({ id, ...rest }) => rest);

	const openModal = async (role: Role | null = null, groupName = '') => {
		// Loaded on first open — the role editor is a rare admin action and its
		// form was previously part of the access-management chunk.
		const { default: RoleModal } = await import('./role-modal.svelte');
		isEditMode = !!role;
		currentRoleId = role ? role._id : null;
		currentGroupName = groupName || '';

		// response is the 3rd arg to trigger() — must not be buried in props
		// (close() only invokes active.response, not props.response)
		modalState.trigger(
			RoleModal,
			{
				isEditMode,
				currentRoleId,
				roleName: role?.name || '',
				roleDescription: role?.description || '',
				currentGroupName,
				selectedPermissions: role?.permissions || [],
				permissions,
				roles,
				// cancel button uses parent.onClose — DialogManager only passes `close`
				parent: {
					onClose: () => modalState.close(false)
				},
				title: isEditMode ? 'Edit Role' : 'Create Role'
			},
			(formData: any) => {
				if (formData) {
					saveRole(formData);
				}
			}
		);
	};

	const saveRole = async (role: {
		roleName: string;
		roleDescription: string;
		currentGroupName: string;
		selectedPermissions: string[];
		currentRoleId: string | null;
	}) => {
		const { roleName, roleDescription, currentGroupName, selectedPermissions, currentRoleId } =
			role;
		if (!roleName) {
			return;
		}

		if (/^(public|anonymous|guest)$/i.test(roleName.trim())) {
			const proceed = await modalState.showConfirm({
				title: 'Save public role?',
				body: `"${roleName.trim()}" is a public role. People who are not signed in can receive its permissions. Save it anyway?`,
				confirmText: 'Save anyway',
				theme: { variant: 'filled', color: 'warning' }
			});
			if (!proceed) return;
		}

		const roleId = currentRoleId ?? generateUUID().replace(/-/g, '');
		const stamped = nowISODateString();
		const newRole = {
			_id: roleId as DatabaseId,
			id: roleId,
			name: roleName,
			description: roleDescription,
			groupName: currentGroupName,
			permissions: selectedPermissions,
			createdAt: stamped,
			updatedAt: stamped
		};

		if (!isEditMode) {
			setRoleData(cleanRoles([...roles, newRole]));
			modifiedRoles.add(roleId);
			toast.info('Role added. Save to apply.');
		} else if (currentRoleId) {
			setRoleData(cleanRoles(roles.map((cur) => (cur._id === currentRoleId ? newRole : cur))));
			modifiedRoles.add(currentRoleId);
			toast.info('Role updated. Save to apply.');
		}

		if (updateModifiedCount) {
			updateModifiedCount(modifiedRoles.size);
		}
	};

	const deleteSelectedRoles = async () => {
		const remaining = roles.filter((cur) => !selectedRoles.has(cur._id));
		for (const cur of roles) {
			if (selectedRoles.has(cur._id)) modifiedRoles.add(cur._id);
		}
		selectedRoles.clear();

		setRoleData(cleanRoles(remaining));
		toast.info('Roles deleted. Save to apply.');

		if (updateModifiedCount) {
			updateModifiedCount(modifiedRoles.size);
		}
	};

	const toggleRoleSelection = (roleId: string) => {
		if (selectedRoles.has(roleId)) {
			selectedRoles.delete(roleId);
		} else {
			selectedRoles.add(roleId);
		}
	};

	function handleRoleDrop(state: DragDropState<Role & { id: string }>) {
		const dragged = state.draggedItem;
		if (!dragged) return;

		const draggedId = dragged._id || dragged.id;
		const fromIndex = roles.findIndex((r) => r === dragged || (r._id || r.id) === draggedId);
		if (fromIndex < 0) return;

		const targetEl = state.targetElement?.closest('[data-role-id]') as HTMLElement | null;
		const targetRoleId = targetEl?.dataset?.roleId;
		if (targetRoleId && targetRoleId === draggedId) return;

		let targetIndex: number;
		if (targetRoleId) {
			targetIndex = roles.findIndex((r) => (r._id || r.id) === targetRoleId);
			if (targetIndex < 0) return;
			if (state.dropPosition === 'after') targetIndex++;
		} else {
			targetIndex = roles.length;
		}
		targetIndex = Math.max(0, Math.min(targetIndex, roles.length));

		// `targetIndex` is in pre-removal coordinates; once the dragged item is
		// spliced out, everything after it shifts left by one — mirror that here so
		// the drop lands where the user released (downward drags were off by one).
		const insertAt = fromIndex < targetIndex ? targetIndex - 1 : targetIndex;
		if (insertAt === fromIndex) return;

		const nextRoles = [...roles];
		const movedRole = nextRoles.splice(fromIndex, 1)[0];
		if (!movedRole) return;

		nextRoles.splice(insertAt, 0, movedRole);
		modifiedRoles.add(movedRole._id);
		setRoleData(cleanRoles(nextRoles));
		if (updateModifiedCount) updateModifiedCount(modifiedRoles.size);
	}
</script>

{#if error}
	<p class="error">{error}</p>
{:else}
	<h3 class="mb-1 sm:mb-2 text-center text-lg sm:text-xl font-bold">{access_roles_heading()}</h3>

	<p class="hidden sm:block mb-4 justify-center text-center text-sm text-(--admin-text-muted)">
		{access_roles_intro()}
	</p>

	<div class="wrapper my-2">
		<div
			class="mb-3 sm:mb-4 flex flex-col sm:flex-row sm:flex-wrap sm:items-center sm:justify-between gap-2"
		>
			<div class="grid grid-cols-2 sm:flex items-center gap-2">
				<Button
					variant="primary"
					onclick={() => openModal(null, '')}
					leadingIcon="mdi:plus-circle-outline"
					data-testid="access-create-role"
					class="w-full sm:w-auto justify-center"
				>
					{access_roles_create()}
				</Button>
				<Button
					variant="error"
					onclick={deleteSelectedRoles}
					disabled={selectedRoles.size === 0}
					data-testid="access-delete-roles"
					class="w-full sm:w-auto justify-center"
				>
					{access_roles_delete_selected({ count: selectedRoles.size })}
				</Button>
			</div>

			<div class="relative w-full max-w-sm">
				<iconify-icon
					icon="mdi:magnify"
					class="pointer-events-none absolute inset-s-3 top-1/2 z-10 -translate-y-1/2 text-(--admin-text-muted)"
				></iconify-icon>
				<Input
					bind:value={roleSearchTerm}
					placeholder={access_roles_search_placeholder()}
					aria-label={access_roles_search_aria()}
					data-testid="access-role-search"
					class="ps-10 w-full"
				/>
			</div>
		</div>

		<div class="role mt-4 flex-1">
			{#if roles.length === 0}
				<p>{access_roles_none()}</p>
			{:else}
				<div class="rounded-8">
					<p class="sr-only" id="roles-dnd-instructions">
						{access_roles_dnd_instructions()}
					</p>
					<!-- Droppable only on items (v0.7.0) — nested list+item droppables cause callback ambiguity -->
					<ul class="list-none space-y-2" aria-describedby="roles-dnd-instructions" role="list">
						{#each filteredRoles as role (role.id)}
							<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
							<li
								class="animate-flip flex flex-col gap-1.5 rounded border border-(--admin-border-default) p-2.5 sm:p-3 hover:bg-surface-200 dark:hover:bg-surface-700 md:flex-row md:items-center md:justify-between transition-colors"
								role="listitem"
								{@attach attachDraggable(() => ({
									container: 'roles',
									dragData: role,
									keyboard: true
								}))}
								{@attach attachDroppable(() => ({
									container: 'roles',
									callbacks: {
										onDrop: (s) => handleRoleDrop(s as DragDropState<Role & { id: string }>)
									},
									direction: 'vertical' as const,
									attributes: { dragOverClass: 'bg-tertiary-500/10 dark:bg-primary-500/10' }
								}))}
								data-role-id={role.id}
								tabindex="0"
								aria-label={access_roles_role_aria({ name: role.name })}
							>
								<div class="flex items-center justify-between gap-2">
									<div class="flex min-w-0 items-center gap-1.5 sm:gap-2">
										<button
											type="button"
											class="cursor-grab active:cursor-grabbing p-1 rounded hover:bg-surface-300 dark:hover:bg-surface-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--admin-focus-ring) shrink-0"
											aria-label={access_roles_drag_aria({ name: role.name })}
										>
											<iconify-icon
												icon="mdi:drag-vertical"
												width={20}
												aria-hidden="true"
											></iconify-icon>
										</button>

										{#if !role.isAdmin}
											<Checkbox
												checked={selectedRoles.has(role._id)}
												onchange={() => toggleRoleSelection(role._id)}
												label={`Select ${role.name}`}
												class="[&_label:last-of-type]:sr-only shrink-0"
											/>
										{/if}

										<span
											class="flex min-w-0 items-center truncate text-base sm:text-lg font-bold text-tertiary-600 dark:text-primary-400"
										>
											<span class="truncate">{role.name}</span>
											{#if role.isAdmin}
												<Badge preset="filled" color="secondary" size="sm" class="ms-2 shrink-0">
													{access_tab_admin()}
												</Badge>
											{/if}
										</span>
									</div>

									<Button
										variant="surface"
										onclick={() => openModal(role)}
										aria-label={`Edit role ${role.name}`}
										size="sm"
										leadingIcon="mdi:pencil"
										class="shrink-0 md:hidden"
									>
										{access_roles_edit()}
									</Button>
								</div>

								<p class="ps-8 text-xs text-(--admin-text-muted) md:hidden">
									{role.description || 'No description'}
								</p>

								<p class="hidden text-sm text-(--admin-text-muted) md:ms-4 md:block flex-1">
									{role.description}
								</p>

								<div class="hidden md:flex gap-2 shrink-0">
									<Button
										variant="surface"
										onclick={() => openModal(role)}
										aria-label={`Edit role ${role.name}`}
										size="sm"
										leadingIcon="mdi:pencil"
									>
										{access_roles_edit()}
									</Button>
								</div>
							</li>
						{/each}
					</ul>
				</div>
			{/if}
		</div>
	</div>
{/if}
