<!--
@file src/routes/(app)/user/components/multibutton.svelte
@component
**A unified multibutton component for managing users and tokens**

Manages actions (edit, delete, block, unblock) with debounced submissions.

### Features:
- Role-aware action enablement (edit, delete, block, unblock)
- Batch mutations via `/api/user/batch` and `/api/token/batch`
- Modal trigger integration with post-save table refresh

@props
- `selectedRows` {array} - Array of selected rows (User | Token)
- `type` {"user" | "token"} - Type of data to manage (default: 'user')
-->

<script lang="ts">
	import type { Token, User } from '@src/databases/auth/types';
	// ParaglideJS
	import {
		multibuttontoken_modalbody,
		multibuttontoken_modaltitle,
		usermodaluser_editbody,
		usermodaluser_edittitle,
		usermultibutton_action_restricted,
		usermultibutton_block,
		usermultibutton_block_body_multi,
		usermultibutton_block_body_single,
		usermultibutton_confirm_token_block,
		usermultibutton_confirm_token_deletion,
		usermultibutton_confirm_token_unblock,
		usermultibutton_confirm_user_block,
		usermultibutton_confirm_user_deletion,
		usermultibutton_confirm_user_unblock,
		usermultibutton_delete,
		usermultibutton_delete_body_multi,
		usermultibutton_delete_body_single,
		usermultibutton_edit,
		usermultibutton_execute_action,
		usermultibutton_generic_error,
		usermultibutton_operation_failed,
		usermultibutton_select_action,
		usermultibutton_select_action_aria,
		usermultibutton_select_one,
		usermultibutton_toggle_menu,
		usermultibutton_token,
		usermultibutton_token_updated,
		usermultibutton_tokens_blocked,
		usermultibutton_tokens_deleted,
		usermultibutton_tokens_unblocked,
		usermultibutton_unblock,
		usermultibutton_unblock_body_multi,
		usermultibutton_unblock_body_single,
		usermultibutton_user,
		usermultibutton_user_updated,
		usermultibutton_users_blocked,
		usermultibutton_users_deleted,
		usermultibutton_users_unblocked
	} from '@src/paraglide/messages';
	// Stores
	import { toast } from '@src/stores/toast.svelte.ts';
	import { ui } from '@src/stores/ui-store.svelte.ts';
	import { modalState } from '@utils/modal.svelte';
	import { showConfirm } from '@utils/modal.svelte';
	// Svelte core
	import { onDestroy, onMount, untrack, tick } from 'svelte';
	import { adminFade } from '@utils/admin-transitions';
	import Button from '@components/ui/button.svelte';
	import { refreshAll } from '$app/navigation';
	import { page } from '$app/state';
	import { clientJsonHeaders } from '@utils/security/client-csrf';
	import { convertDateToExpiresFormat } from '../user-remote-utils';
	import { memoizeLazyLoader } from '@utils/lazy-module';

	const loadModalEditForm = memoizeLazyLoader(
		() => import('@components/user/modal-edit-form.svelte')
	);
	const loadModalEditToken = memoizeLazyLoader(() => import('./modal-edit-token.svelte'));

	// 🛡️ REFINED TYPE GUARDS: Prevent collisions between User and Token
	const isUser = (row: any): row is User => {
		return (
			!!row &&
			typeof row === 'object' &&
			'_id' in row &&
			('username' in row || 'role' in row) &&
			!('token' in row)
		);
	};
	const isToken = (row: any): row is Token => {
		return !!row && typeof row === 'object' && 'token' in row;
	};

	type ActionType = 'edit' | 'delete' | 'block' | 'unblock';

	// Props
	let {
		selectedRows,
		type = 'user',
		totalUsers = 0,
		currentUser = null,
		onUpdate = () => {}
	} = $props();

	// State
	let listboxValue = $state<ActionType>('edit');
	let isDropdownOpen = $state(false);
	let dropdownRef = $state<HTMLElement | null>(null);

	// Sync local listboxValue with global store for TableIcons
	$effect(() => {
		ui.listboxValueState = listboxValue;
	});

	// Helper to get identifier for display. Always returns a string so the
	// Paraglide message params (typed as NonNullable) never receive `undefined`.
	const getDisplayIdentifier = (row: any): string =>
		isUser(row)
			? String(row.username ?? row._id ?? '')
			: String((row as Token).email ?? (row as Token)._id ?? '');

	// Handle click outside to close dropdown
	function handleClickOutside(event: MouseEvent) {
		if (isDropdownOpen && dropdownRef && !dropdownRef.contains(event.target as Node)) {
			isDropdownOpen = false;
		}
	}

	onMount(() => {
		document.addEventListener('click', handleClickOutside);
	});

	onDestroy(() => {
		document.removeEventListener('click', handleClickOutside);
	});

	// Normalize selection to a safe array
	const safeSelectedRows = $derived(
		Array.isArray(selectedRows) ? (selectedRows.filter(Boolean) as Array<User | Token>) : []
	);

	// Derived values
	const isDisabled = $derived(safeSelectedRows.length === 0);

	// Smart state detection for block/unblock actions
	const currentBlockState = $derived.by(() => {
		if (safeSelectedRows.length === 0) return null;

		const items =
			type === 'user' ? safeSelectedRows.filter(isUser) : safeSelectedRows.filter(isToken);
		if (items.length === 0) return null;

		const blockedCount = items.filter((i) => i.blocked).length;
		const unblockedCount = items.filter((i) => !i.blocked).length;

		if (blockedCount === items.length) return 'all-blocked';
		if (unblockedCount === items.length) return 'all-unblocked';
		return 'mixed';
	});

	// Check if a specific action should be disabled for the current selection
	const disabledMap = $derived.by(() => {
		const map: Record<ActionType, boolean> = {
			edit: false,
			delete: false,
			block: false,
			unblock: false
		};
		if (safeSelectedRows.length === 0)
			return { edit: true, delete: true, block: true, unblock: true };

		// 1. Edit: only one row allowed
		map.edit = safeSelectedRows.length !== 1;

		// 2. Delete: depend on selection and total counts
		if (type === 'user') {
			const isSelfSelected = safeSelectedRows.some(
				(r) => isUser(r) && currentUser && r._id === currentUser._id
			);
			const isLastUser =
				totalUsers <= 1 || (isSelfSelected && safeSelectedRows.length >= totalUsers);

			// System protection: admins cannot be blocked or deleted via UI (safety first)
			const adminsSelected = safeSelectedRows.some((r) => isUser(r) && !!r.isAdmin);

			map.delete = isLastUser || adminsSelected;

			// Disable block/unblock for admins as well
			if (adminsSelected) {
				map.block = true;
				map.unblock = true;
			}
		}

		// 3. Block/Unblock: depend on current state
		if (map.block === false) {
			map.block = currentBlockState === 'all-blocked';
		}
		if (map.unblock === false) {
			map.unblock = currentBlockState === 'all-unblocked';
		}

		return map;
	});

	// Available actions to show in the UI
	const availableActions: ActionType[] = ['edit', 'delete', 'block', 'unblock'];

	// Actions to show in dropdown
	const filteredActions = $derived.by<ActionType[]>(() => {
		return availableActions.filter((action) => action !== listboxValue);
	});

	// Auto-adjust listboxValue when selection changes to keep it on an enabled action if possible
	$effect(() => {
		if (safeSelectedRows.length > 0 && disabledMap[listboxValue]) {
			untrack(() => {
				// Try to switch to an available action
				if (!disabledMap.edit) listboxValue = 'edit';
				else if (!disabledMap.delete) listboxValue = 'delete';
				else if (!disabledMap.block) listboxValue = 'block';
				else if (!disabledMap.unblock) listboxValue = 'unblock';
			});
		}
	});

	// Action Configurations
	interface ActionConfigItem {
		buttonClass: string;
		endpoint: () => string;
		iconValue: string;
		label: string;
		method: () => string;
		modalBody: () => any;
		modalTitle: () => any;
		toastBackground: string;
		toastMessage: () => string;
	}

	const actionConfig = $derived<Record<ActionType, ActionConfigItem>>({
		edit: {
			buttonClass: 'gradient-primary',
			iconValue: 'bi:pencil-fill',
			label: usermultibutton_edit(),
			modalTitle: () =>
				type === 'user' ? usermodaluser_edittitle() : multibuttontoken_modaltitle(),
			modalBody: () => (type === 'user' ? usermodaluser_editbody() : multibuttontoken_modalbody()),
			endpoint: () =>
				type === 'user'
					? '/api/user/update-user-attributes'
					: // Use the row _id: the list exposes the *hashed* token value, which
						// PUT/DELETE's findToken cannot resolve (getTokenByValue re-hashes).
						`/api/token/${(safeSelectedRows[0] as Token)._id}`,
			method: () => 'PUT',
			toastMessage: () =>
				type === 'user' ? usermultibutton_user_updated() : usermultibutton_token_updated(),
			toastBackground: 'gradient-primary'
		},
		delete: {
			buttonClass: 'gradient-error',
			iconValue: 'bi:trash3-fill',
			label: usermultibutton_delete(),
			modalTitle: () =>
				type === 'user'
					? usermultibutton_confirm_user_deletion()
					: usermultibutton_confirm_token_deletion(),
			modalBody: () => {
				const entity = type === 'user' ? usermultibutton_user() : usermultibutton_token();
				if (safeSelectedRows.length === 1) {
					const row = safeSelectedRows[0];
					const identifier = getDisplayIdentifier(row);
					return usermultibutton_delete_body_single({ type: entity, identifier });
				}
				return usermultibutton_delete_body_multi({
					count: safeSelectedRows.length,
					type: entity
				});
			},
			endpoint: () => (type === 'user' ? '/api/user/batch' : '/api/token/batch'),
			method: () => 'POST',
			toastMessage: () =>
				type === 'user' ? usermultibutton_users_deleted() : usermultibutton_tokens_deleted(),
			toastBackground: 'gradient-success'
		},
		block: {
			buttonClass: 'gradient-pink',
			iconValue: 'material-symbols:lock',
			label: usermultibutton_block(),
			modalTitle: () =>
				type === 'user'
					? usermultibutton_confirm_user_block()
					: usermultibutton_confirm_token_block(),
			modalBody: () => {
				const entity = type === 'user' ? usermultibutton_user() : usermultibutton_token();
				if (safeSelectedRows.length === 1) {
					const identifier = getDisplayIdentifier(safeSelectedRows[0]);
					return usermultibutton_block_body_single({ type: entity, identifier });
				}
				return usermultibutton_block_body_multi({
					count: safeSelectedRows.length,
					type: entity
				});
			},
			endpoint: () => (type === 'user' ? '/api/user/batch' : '/api/token/batch'),
			method: () => 'POST',
			toastMessage: () =>
				type === 'user' ? usermultibutton_users_blocked() : usermultibutton_tokens_blocked(),
			toastBackground: 'gradient-success'
		},
		unblock: {
			buttonClass: 'gradient-yellow',
			iconValue: 'material-symbols:lock-open',
			label: usermultibutton_unblock(),
			modalTitle: () =>
				type === 'user'
					? usermultibutton_confirm_user_unblock()
					: usermultibutton_confirm_token_unblock(),
			modalBody: () => {
				const entity = type === 'user' ? usermultibutton_user() : usermultibutton_token();
				if (safeSelectedRows.length === 1) {
					const identifier = getDisplayIdentifier(safeSelectedRows[0]);
					return usermultibutton_unblock_body_single({ type: entity, identifier });
				}
				return usermultibutton_unblock_body_multi({
					count: safeSelectedRows.length,
					type: entity
				});
			},
			endpoint: () => (type === 'user' ? '/api/user/batch' : '/api/token/batch'),
			method: () => 'POST',
			toastMessage: () =>
				type === 'user' ? usermultibutton_users_unblocked() : usermultibutton_tokens_unblocked(),
			toastBackground: 'gradient-success'
		}
	});

	async function executeBatchAction(action: ActionType, config: ActionConfigItem) {
		try {
			const body =
				type === 'user'
					? { userIds: safeSelectedRows.map((r) => (r as User)._id), action }
					: // Use _id (the list exposes the hashed token value, not the raw credential).
						{ tokenIds: safeSelectedRows.map((r) => (r as Token)._id), action };

			const res = await fetch(config.endpoint(), {
				method: config.method(),
				headers: clientJsonHeaders(page.data.csrfToken),
				body: JSON.stringify(body)
			});

			const data = await res.json();
			if (!res.ok || data.success === false)
				throw new Error(data.message || usermultibutton_operation_failed());

			toast.success({ description: data.message || config.toastMessage() });
			onUpdate({
				ids: type === 'user' ? (body as any).userIds : (body as any).tokenIds,
				action,
				type
			});
			await refreshAll();
		} catch (error) {
			toast.error({
				description: error instanceof Error ? error.message : usermultibutton_generic_error()
			});
		}
	}

	async function handleAction(action: ActionType) {
		if (isDisabled) return;
		if (disabledMap[action]) {
			const reason =
				action === 'edit'
					? usermultibutton_select_one({
							type: type === 'user' ? usermultibutton_user() : usermultibutton_token()
						})
					: usermultibutton_action_restricted();
			toast.warning(reason);
			return;
		}

		const config = actionConfig[action];
		if (action === 'edit') {
			if (type === 'user') {
				const u = safeSelectedRows[0] as User;
				const { default: ModalEditForm } = await loadModalEditForm();
				modalState.trigger(
					ModalEditForm as any,
					{
						isGivenData: true,
						username: u.username,
						email: u.email,
						role: u.role,
						user_id: u._id,
						title: config.modalTitle()
					},
					(res: any) => res?.success && onUpdate({ action: 'refresh', type: 'user', ids: [] })
				);
			} else {
				const t = safeSelectedRows[0] as Token;
				const { default: ModalEditToken } = await loadModalEditToken();
				modalState.trigger(
					ModalEditToken as any,
					{
						// Row _id, never the exposed hashed token value — the update/delete
						// handler resolves by token value (re-hashed ⇒ 404 "Token not found")
						// then falls back to getTokenById.
						token: t._id,
						email: t.email,
						role: t.role,
						user_id: t.user_id,
						expires: convertDateToExpiresFormat(t.expires),
						title: config.modalTitle()
					},
					(res: any) => res?.success && onUpdate({ action: 'refresh', type: 'token', ids: [] })
				);
			}
		} else {
			showConfirm({
				title: config.modalTitle(),
				body: config.modalBody(),
				onConfirm: () => executeBatchAction(action, config)
			});
		}
	}

	async function handleOptionClick(action: ActionType) {
		if (disabledMap[action]) {
			return;
		}

		listboxValue = action;
		isDropdownOpen = false;

		// Sync with store for other components (like TableIcons)
		ui.listboxValueState = action;

		// 2. Await tick to ensure UI state reflects the change
		await tick();

		// 3. Trigger action

		handleAction(action);
	}

	function handleDropdownKeydown(event: KeyboardEvent) {
		if (!isDropdownOpen) return;
		const items = Array.from(
			document.querySelectorAll('[role="menu"] button:not(:disabled)')
		) as HTMLElement[];
		const idx = items.indexOf(document.activeElement as HTMLElement);
		if (event.key === 'ArrowDown') {
			event.preventDefault();
			items[(idx + 1) % items.length].focus();
		} else if (event.key === 'ArrowUp') {
			event.preventDefault();
			items[(idx - 1 + items.length) % items.length].focus();
		} else if (event.key === 'Escape') {
			isDropdownOpen = false;
		}
	}
</script>

<div class="relative z-30 flex items-center" bind:this={dropdownRef}>
	<div
		class="group/main relative flex h-10 items-center overflow-visible transition-all duration-200 {!isDisabled
			? 'active:scale-95'
			: ''} max-sm:rounded-full max-sm:shadow-none! sm:rounded-s-full sm:rounded-e sm:shadow-xl {isDisabled
			? 'max-sm:border max-sm:border-(--admin-border-default) max-sm:bg-(--admin-bg-card)'
			: 'max-sm:border max-sm:border-transparent'} sm:border sm:border-white/20 {isDropdownOpen
			? 'ring-2 ring-primary-500/50'
			: ''}"
		role="group"
	>
		<!-- Main Action Button -->
		<Button
			variant="transparent"
			type="button"
			onclick={() => handleAction(listboxValue)}
			disabled={isDisabled || disabledMap[listboxValue]}
			aria-label={usermultibutton_execute_action({ action: actionConfig[listboxValue].label })}
			title={usermultibutton_execute_action({ action: actionConfig[listboxValue].label })}
			class="max-sm:gap-1.5 max-sm:rounded-s-full max-sm:rounded-e-none max-sm:px-3 max-sm:text-xs max-sm:font-semibold sm:min-w-30 sm:rounded-s-full sm:rounded-e-none sm:px-6 {actionConfig[
				listboxValue
			].buttonClass} {isDisabled || disabledMap[listboxValue]
				? 'pointer-events-none max-sm:border-(--admin-border-default)! max-sm:bg-none! max-sm:bg-transparent! max-sm:text-surface-600! max-sm:opacity-100! max-sm:grayscale-0! sm:border-white/20 sm:text-white sm:opacity-50 sm:grayscale dark:max-sm:text-surface-400!'
				: 'border-e border-white/25 text-white active:scale-95'}"
		>
			<iconify-icon icon={actionConfig[listboxValue].iconValue} width="18"></iconify-icon>
			<span class="uppercase max-sm:tracking-normal sm:tracking-wider">
				{actionConfig[listboxValue].label}
			</span>
		</Button>

		<!-- Dropdown Toggle -->
		<Button
			variant="transparent"
			type="button"
			data-testid="user-bulk-actions-menu"
			onclick={(e) => {
				e.stopPropagation();
				if (!isDisabled) isDropdownOpen = !isDropdownOpen;
			}}
			disabled={isDisabled}
			aria-haspopup="menu"
			aria-expanded={isDropdownOpen}
			aria-label={usermultibutton_toggle_menu()}
			title={usermultibutton_select_action()}
			class="max-sm:w-8 max-sm:rounded-e-full max-sm:rounded-s-none max-sm:p-0! max-sm:shadow-none! sm:w-10 sm:rounded-e sm:p-0! sm:text-white sm:shadow-inner {!isDisabled
				? actionConfig[listboxValue].buttonClass +
					' max-sm:text-white sm:bg-none! sm:bg-surface-800 sm:hover:bg-surface-700 active:scale-95 cursor-pointer'
				: 'pointer-events-none max-sm:bg-transparent! max-sm:text-surface-600! max-sm:opacity-100! dark:max-sm:text-surface-400! sm:opacity-50'}"
		>
			<iconify-icon icon="mdi:chevron-down" width={20}></iconify-icon>
		</Button>

		<!-- Dropdown Menu -->
		{#if isDropdownOpen}
			<div
				class="absolute top-full z-50 mt-2 w-56 overflow-hidden rounded-(--admin-radius-card) border border-(--admin-border-default) bg-(--admin-bg-overlay) shadow-2xl backdrop-blur-md max-sm:inset-s-0 max-sm:origin-top-left sm:inset-e-0 sm:origin-top-right"
				role="menu"
				transition:adminFade={{ duration: 150 }}
				onkeydown={handleDropdownKeydown}
				tabindex="-1"
			>
				<ul class="flex flex-col py-1">
					{#each filteredActions as action (action)}
						{const config = $derived(actionConfig[action])}
						{const disabled = $derived(disabledMap[action])}
						<li role="none">
							<Button
								variant="transparent"
								type="button"
								onclick={(e) => {
									e.preventDefault();
									e.stopPropagation();
									handleOptionClick(action);
								}}
								{disabled}
								aria-label={usermultibutton_select_action_aria({ action: config.label })}
								role="menuitem"
								class="group/item relative h-auto! w-full justify-start! gap-3 px-4! py-3! text-start text-(--admin-text-body) hover:bg-surface-500/10 {disabled
									? 'opacity-20 cursor-not-allowed grayscale'
									: ''}"
							>
								<!-- Hover Indicator -->
								{#if !disabled}
									<div
										class="absolute inset-0 {config.buttonClass} opacity-0 transition-opacity duration-200 group-hover/item:opacity-100"
									></div>
								{/if}

								<!-- Icon -->
								<div
									class="relative z-10 flex h-8 w-8 items-center justify-center rounded-full bg-(--admin-bg-chip) transition-transform {!disabled
										? 'group-hover/item:scale-110'
										: ''}"
								>
									<iconify-icon icon={config.iconValue} width="16"></iconify-icon>
								</div>

								<!-- Label -->
								<div class="relative z-10 flex-1 font-semibold capitalize">{config.label}</div>

								<!-- Current Selection Indicator -->
								{#if listboxValue === action}
									<iconify-icon
										icon="mdi:check"
										width={18}
										class="relative z-10 text-tertiary-500 dark:text-primary-500"
									></iconify-icon>
								{/if}
							</Button>
						</li>
					{/each}
				</ul>
			</div>
		{/if}
	</div>
</div>
