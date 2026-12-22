<!--
@file src/components/user/modal-edit-form.svelte
@component
**A modal for editing user data like username, email, password, and role**

Efficiently manages user data updates with validation, role selection, and deletion. Optimized for performance and accessibility.

@props
- `parent` {object} - Parent modal properties (regionFooter, onClose, buttonPositive)
- `isGivenData` {boolean} - Whether data is pre-provided (default: false)
- `username` {string|null} - Pre-filled username (default: null)
- `email` {string|null} - Pre-filled email (default: null)
- `role` {string|null} - Pre-filled role (default: null)
- `user_id` {string|null} - User ID to edit (default: null)
- `close` {function} - Callback passed by DialogManager to close the modal with a result

### Features:
- Seeded form state without clobbering active user input
- Client-side Valibot validation via `editUserSchema`
- Current password verification unlock flow for own-profile password changes
- Role selection and user deletion for administrators
-->

<script lang="ts">
	import { logger } from '@utils/logger';
	import { untrack } from 'svelte';
	import Button from '@components/ui/button.svelte';
	import FloatingInput from '@components/ui/floating-input.svelte';
	// Paraglide Messages
	import {
		button_cancel,
		button_delete,
		button_save,
		form_confirmpassword,
		modaleditform_newpassword,
		usereditform_admin_reset_body,
		usereditform_admin_reset_title,
		usereditform_cannot_change_role,
		usereditform_current_password,
		usereditform_current_role,
		usereditform_email,
		usereditform_error_verifying_password,
		usereditform_failed_to_delete,
		usereditform_failed_to_update,
		usereditform_incorrect_password,
		usereditform_password_verified,
		usereditform_role,
		usereditform_select_role,
		usereditform_set_new_password,
		usereditform_unknown_error,
		usereditform_unlock_hint,
		usereditform_update_failed,
		usereditform_updated_description,
		usereditform_updated_title,
		usereditform_user_deleted,
		usereditform_username
	} from '@src/paraglide/messages';
	import { toast } from '@src/stores/toast.svelte.ts';
	import { editUserSchema } from '@utils/schemas';
	import { modalState } from '@utils/modal.svelte';
	import { refreshAll } from '$app/navigation';
	import { page } from '$app/state';
	import { Form } from '@utils/form.svelte.ts';
	import {
		updateProfile,
		verifyPassword as verifyPw,
		deleteUser as deleteUserRemote
	} from '@src/routes/(app)/user/user.remote';
	import { isAdmin } from '@src/databases/auth/constants';

	// Props
	interface Props {
		body?: string;
		close?: (val?: unknown) => void;
		email?: string | null;
		isGivenData?: boolean;
		parent?: unknown;
		role?: string | null;
		title?: string;
		user_id?: string | null;
		username?: string | null;
	}
	const {
		isGivenData = false,
		username = null,
		email = null,
		role = null,
		user_id = null,
		close
	}: Props = $props();

	const roles = $derived(page.data.roles ?? []);
	const user = $derived(page.data.user);
	const isFirstUser = $derived(Boolean(page.data.isFirstUser));

	function resolveTargetValues() {
		const currentUser = page.data.user;
		const resolvedId = isGivenData ? user_id : currentUser?._id;
		return {
			user_id:
				resolvedId != null && String(resolvedId).trim().length > 0 ? String(resolvedId) : 'self',
			username: isGivenData ? (username ?? '') : (currentUser?.username ?? ''),
			email: isGivenData ? (email ?? '') : (currentUser?.email ?? ''),
			role: isGivenData ? (role ?? '') : (currentUser?.role ?? '')
		};
	}

	const initialTarget = untrack(() => resolveTargetValues());

	// Form Data Initialization
	const editForm = new Form(
		{
			user_id: initialTarget.user_id,
			username: initialTarget.username,
			email: initialTarget.email,
			password: '',
			confirmPassword: '',
			currentPassword: '',
			role: initialTarget.role
		},
		editUserSchema
	);

	// Re-seed only when the target user identity changes (never clobber active typing).
	let seededTargetKey = untrack(() => `${isGivenData ? 'given' : 'self'}:${initialTarget.user_id}`);
	$effect(() => {
		const next = resolveTargetValues();
		const nextKey = `${isGivenData ? 'given' : 'self'}:${next.user_id}`;
		if (nextKey !== seededTargetKey) {
			seededTargetKey = nextKey;
			editForm.data.user_id = next.user_id;
			editForm.data.username = next.username;
			editForm.data.email = next.email;
			editForm.data.role = next.role;
			editForm.data.password = '';
			editForm.data.confirmPassword = '';
			editForm.data.currentPassword = '';
		}
	});

	let showPassword = $state(false);
	const isOwnProfile = $derived(
		!isGivenData ||
			editForm.data.user_id === 'self' ||
			(user?._id != null && editForm.data.user_id === String(user._id))
	);
	const canChangePassword = $derived(isOwnProfile || isAdmin(user));

	// Check if user has delete permission for layout purposes
	const hasDeletePermission = $derived(isAdmin(user));
	const showDeleteButton = $derived(hasDeletePermission && !isOwnProfile && !isFirstUser);

	function closeDialog(result?: unknown): void {
		if (close) {
			close(result);
		} else {
			modalState.close(result);
		}
	}

	async function onFormSubmit(event: SubmitEvent): Promise<void> {
		event.preventDefault();

		if (!editForm.validate()) {
			return;
		}

		editForm.submitting = true;

		// Create a clean data object for the API call (just the user fields)
		const submitData: Record<string, unknown> = {
			username: editForm.data.username,
			email: editForm.data.email
		};

		// Only include role if user is not editing their own profile
		if (!isOwnProfile) {
			submitData.role = editForm.data.role;
		}

		// Only include password fields if they're not empty
		if (editForm.data.password && editForm.data.password.trim() !== '') {
			submitData.password = editForm.data.password;
			if (isOwnProfile) {
				submitData.currentPassword = editForm.data.currentPassword;
			}
		}

		try {
			// Own profile: send "self" so the API always resolves to session user
			// (avoids stale page.data.user._id after re-seed / multi-tab races).
			const resolvedUserId =
				isOwnProfile || !editForm.data.user_id ? 'self' : String(editForm.data.user_id);

			const result = await updateProfile({
				user_id: resolvedUserId,
				...submitData
			});

			if (!result.success) {
				throw new Error(result.error || result.message || usereditform_failed_to_update());
			}

			// Plain text title/description — E2E asserts role=alert / data-testid=app-toast
			// without depending on HTML icon markup or CSS classes.
			toast.success({
				title: usereditform_updated_title(),
				description: usereditform_updated_description()
			});
			await refreshAll();
			closeDialog({ success: true });
		} catch (err) {
			const message = err instanceof Error ? err.message : usereditform_unknown_error();
			// Plain text — matches expectToast / role=alert (no HTML icon markup)
			toast.error({ title: usereditform_update_failed(), description: message });
		} finally {
			editForm.submitting = false;
		}
	}

	let isCurrentPasswordValidated = $state(false);
	let debounceTimer: ReturnType<typeof setTimeout>;

	function debounceVerifyCurrentPassword() {
		clearTimeout(debounceTimer);
		isCurrentPasswordValidated = false;
		editForm.errors.currentPassword = [];

		if (!editForm.data.currentPassword) {
			return;
		}

		debounceTimer = setTimeout(() => {
			verifyCurrentPassword();
		}, 800); // 800ms delay
	}

	async function verifyCurrentPassword() {
		if (!editForm.data.currentPassword) {
			return;
		}
		try {
			const pwResult = await verifyPw(editForm.data.currentPassword);
			if (pwResult.valid) {
				isCurrentPasswordValidated = true;
				editForm.errors.currentPassword = [];
				toast.success({ description: usereditform_password_verified(), duration: 5000 });
			} else {
				isCurrentPasswordValidated = false;
				editForm.errors.currentPassword = [usereditform_incorrect_password()];
			}
		} catch (e) {
			logger.error(e instanceof Error ? e.message : String(e));
			editForm.errors.currentPassword = [usereditform_error_verifying_password()];
		}
	}

	async function deleteUser() {
		if (!editForm.data.user_id || editForm.data.user_id === 'self') {
			return;
		}
		try {
			const delResult = await deleteUserRemote([editForm.data.user_id]);

			if (!delResult.success) {
				throw new Error(delResult.message || delResult.error || usereditform_failed_to_delete());
			}

			const successMessage = delResult.message || delResult.error || usereditform_user_deleted();
			toast.success({
				description: successMessage
			});

			await refreshAll();
			closeDialog({ success: true });
		} catch (err) {
			const message = err instanceof Error ? err.message : usereditform_unknown_error();
			toast.error(message);
		}
	}

	// Base Classes
	const cForm = 'border border-surface-500 p-4 space-y-4 rounded';
</script>

<div class="modal-example-form space-y-4 text-(--admin-text-body)">
	<form
		class="modal-form {cForm} grid grid-cols-1 gap-4"
		id="change_user_form"
		onsubmit={onFormSubmit}
	>
		<!-- Username -->
		<FloatingInput
			type="text"
			name="username"
			label={usereditform_username()}
			bind:value={editForm.data.username}
			onkeydown={() => (editForm.errors.username = [])}
			required
			disabled={isGivenData && user_id !== user?._id}
			autocomplete="username"
			icon="mdi:user-circle"
			textColor="text-tertiary-500 dark:text-primary-500"
			invalid={!!editForm.errors.username?.length}
			errorMessage={editForm.errors.username?.[0]}
		/>

		<!-- Email -->
		<FloatingInput
			type="email"
			name="email"
			label={usereditform_email()}
			bind:value={editForm.data.email}
			onkeydown={() => (editForm.errors.email = [])}
			required
			disabled
			autocomplete="email"
			icon="mdi:email"
			textColor="text-tertiary-500 dark:text-primary-500"
			invalid={!!editForm.errors.email?.length}
			errorMessage={editForm.errors.email?.[0]}
		/>

		<!-- Password Change Section -->
		{#if canChangePassword}
			{#if !isOwnProfile && user?.isAdmin}
				<div
					class="mb-4 rounded bg-warning-500/10 p-3 text-sm text-warning-600 dark:bg-warning-900/20 dark:text-warning-400"
				>
					<div class="flex">
						<iconify-icon
							icon="mdi:information"
							width={16}
							class="me-2 mt-0.5 shrink-0"
						></iconify-icon>
						<div>
							<strong>{usereditform_admin_reset_title()}</strong>
							{usereditform_admin_reset_body()}
						</div>
					</div>
				</div>
			{/if}

			{#if isOwnProfile}
				<!-- Current Password (Required for own profile password change) -->
				<FloatingInput
					type="security"
					name="current_password"
					id="current_password"
					label={usereditform_current_password()}
					bind:value={editForm.data.currentPassword}
					bind:showPassword
					onkeydown={() => (editForm.errors.currentPassword = [])}
					onInput={debounceVerifyCurrentPassword}
					onblur={() => {
						clearTimeout(debounceTimer);
						verifyCurrentPassword();
					}}
					autocomplete="current-password"
					icon="mdi:key"
					textColor={
						isCurrentPasswordValidated
							? 'text-tertiary-500 dark:text-primary-500'
							: 'text-tertiary-500 dark:text-primary-500'
					}
					passwordIconColor="text-tertiary-500 dark:text-primary-500"
					invalid={!!editForm.errors.currentPassword?.length}
					errorMessage={editForm.errors.currentPassword?.[0]}
				/>
			{/if}

			<!-- Password field -->
			<div
				class={[
					'transition-opacity duration-200',
					isOwnProfile && !isCurrentPasswordValidated && 'opacity-50'
				]}
			>
				<FloatingInput
					type="security"
					name="security"
					id="security"
					label={isOwnProfile ? modaleditform_newpassword() : usereditform_set_new_password()}
					bind:value={editForm.data.password}
					bind:showPassword
					onkeydown={() => (editForm.errors.password = [])}
					autocomplete="new-password"
					icon="mdi:password"
					textColor="text-tertiary-500 dark:text-primary-500"
					passwordIconColor="text-tertiary-500 dark:text-primary-500"
					invalid={!!editForm.errors.password?.length}
					errorMessage={editForm.errors.password?.[0]}
					disabled={isOwnProfile && !isCurrentPasswordValidated}
				/>
			</div>

			<!-- Password Confirm -->
			<div
				class={[
					'transition-opacity duration-200',
					isOwnProfile && !isCurrentPasswordValidated && 'opacity-50'
				]}
			>
				<FloatingInput
					type="security"
					name="confirm_password"
					id="confirm_password"
					label={form_confirmpassword()}
					bind:value={editForm.data.confirmPassword}
					bind:showPassword
					onkeydown={() => (editForm.errors.confirmPassword = [])}
					autocomplete="new-password"
					icon="mdi:password"
					textColor="text-tertiary-500 dark:text-primary-500"
					passwordIconColor="text-tertiary-500 dark:text-primary-500"
					invalid={!!editForm.errors.confirmPassword?.length}
					errorMessage={editForm.errors.confirmPassword?.[0]}
					disabled={isOwnProfile && !isCurrentPasswordValidated}
				/>
			</div>

			{#if isOwnProfile && !isCurrentPasswordValidated}
				<div class="text-xs text-center text-(--admin-text-muted) dark:text-surface-50 ps-1">
					<iconify-icon icon="mdi:lock" class="inline-block align-text-bottom me-1"></iconify-icon>
					{usereditform_unlock_hint()}
				</div>
			{/if}
		{/if}
		<!-- Role Select -->
		{#if !isOwnProfile}
			<div class="flex flex-col gap-2 sm:flex-row">
				<div class="border-b text-center sm:w-1/4 sm:border-0 sm:text-start">
					{usereditform_role()}
				</div>
				<div class="flex-auto">
					<div
						class="flex flex-wrap justify-center gap-2 sm:justify-start"
						role="radiogroup"
						aria-label={usereditform_select_role()}
					>
						{#if roles && roles.length > 0}
							{#each roles as r (r._id)}
								<Button
									variant="outline"
									type="button"
									role="radio"
									aria-checked={editForm.data.role === r._id}
									tabindex={editForm.data.role === r._id ? 0 : -1}
									class={
										editForm.data.role === r._id
											? 'bg-tertiary-500 text-white dark:bg-primary-500 dark:text-surface-950'
											: 'border-surface-500/30 text-(--admin-text-muted) opacity-70'
									}
									onclick={() => (editForm.data.role = r._id)}
									onkeydown={(e: KeyboardEvent) => {
										if (['ArrowRight', 'ArrowDown'].includes(e.key)) {
											e.preventDefault();
											const next = (roles.indexOf(r) + 1) % roles.length;
											editForm.data.role = roles[next]._id;
											(
												(e.currentTarget as HTMLElement).parentElement?.children[
													next
												] as HTMLElement
											).focus();
										} else if (['ArrowLeft', 'ArrowUp'].includes(e.key)) {
											e.preventDefault();
											const prev = (roles.indexOf(r) - 1 + roles.length) % roles.length;
											editForm.data.role = roles[prev]._id;
											(
												(e.currentTarget as HTMLElement).parentElement?.children[
													prev
												] as HTMLElement
											).focus();
										}
									}}
								>
									{#if editForm.data.role === r._id}
										<iconify-icon icon="fa:check" width={16}></iconify-icon>
									{/if}
									<span class="capitalize">{r.name}</span>
								</Button>
							{/each}
						{/if}
					</div>
				</div>
			</div>
		{:else}
			<div class="flex flex-col gap-2 sm:flex-row">
				<div class="border-b text-center sm:w-1/4 sm:border-0 sm:text-start">
					{usereditform_role()}
				</div>
				<div class="flex-auto">
					<div
						class="rounded bg-surface-500/10 p-3 text-sm text-(--admin-text-muted) dark:bg-surface-900/20"
					>
						<div class="flex items-center">
							<iconify-icon icon="mdi:information" width={16} class="me-2 shrink-0"></iconify-icon>
							<div>
								<strong>{usereditform_current_role()}</strong>
								{roles?.find((r: { _id: string; name?: string }) => r._id === editForm.data.role)
									?.name || editForm.data.role}
								<br />
								<em>{usereditform_cannot_change_role()}</em>
							</div>
						</div>
					</div>
				</div>
			</div>
		{/if}
	</form>

	<footer
		class="modal-footer sticky z-10 -bottom-4 -mx-4 mt-2 flex flex-wrap items-center justify-between gap-4 border-t border-surface-500/20 bg-(--admin-bg-card) p-4 sm:-bottom-6 sm:-mx-6"
	>
		<div class="flex items-center gap-4">
			<!-- Cancel -->
			<Button variant="outline" type="button" onclick={() => closeDialog()}>
				{button_cancel()}
			</Button>

			<!-- Delete User Button (only if perm allows) -->
			{#if showDeleteButton}
				<Button variant="error" type="button" onclick={deleteUser}>
					<iconify-icon icon="icomoon-free:bin" width={24}></iconify-icon>
					<span class="hidden sm:block">{button_delete()}</span>
				</Button>
			{/if}
		</div>

		<!-- Save -->
		<Button variant="tertiary" type="submit" form="change_user_form">{button_save()}</Button>
	</footer>
</div>
