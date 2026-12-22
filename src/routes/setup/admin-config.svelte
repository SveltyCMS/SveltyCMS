<!--
@file src/routes/setup/AdminConfig.svelte
@component
@description Administrator account setup step

### Props
- `adminUser`
- `validationErrors`
- `passwordRequirements`
- `checkPasswordRequirements`

### Features
- Real-time validation
- Password strength meter
- Password visibility toggle
- Form submission handling

-->
<script lang="ts">
	import Input from '@components/ui/input.svelte';
	import Button from '@components/ui/button.svelte';
	import HelpIcon from '@components/ui/help-icon.svelte';
	import SystemTooltip from '@src/components/system/system-tooltip.svelte';
	import {
		form_confirmpassword,
		form_email,
		form_password,
		form_username,
		formSchemas_Passwordmatch,
		setup_admin_placeholder_confirm_password,
		setup_admin_placeholder_email,
		setup_admin_placeholder_password,
		setup_admin_placeholder_username,
		setup_help_admin_confirm_password,
		setup_help_admin_email,
		setup_help_admin_password,
		setup_help_admin_password_requirements_account_note,
		setup_help_admin_password_requirements_character,
		setup_help_admin_password_requirements_length,
		setup_help_admin_password_requirements_letter,
		setup_help_admin_password_requirements_match,
		setup_help_admin_password_requirements_number,
		setup_help_admin_username
	} from '@src/paraglide/messages';
	import type { ValidationErrors } from '@src/stores/setup-store.svelte.ts';
	import { setupAdminSchema } from '@utils/schemas';
	import { safeParse } from 'valibot';

	// Props from parent
	let {
		adminUser = $bindable(),
		validationErrors,
		passwordRequirements,
		checkPasswordRequirements, // This is still called by oninput
		onnext
	} = $props(); // Now uses imported type

	// Local states for password show/hide visibility toggles
	let showAdminPassword = $state(false);
	let showConfirmPassword = $state(false);

	import { SvelteSet } from 'svelte/reactivity';

	// Local real-time validation state
	let touchedFields = $state(new SvelteSet<string>());
	let localValidationErrors = $state<Record<string, string>>({});

	const validationResult = $derived(
		safeParse(setupAdminSchema, {
			username: adminUser.username,
			email: adminUser.email,
			password: adminUser.password,
			confirmPassword: adminUser.confirmPassword
		})
	);

	// Removed unused getIsValid() function.

	// Update local validation errors
	$effect(() => {
		const newErrors: ValidationErrors = {};
		if (!validationResult.success) {
			for (const issue of validationResult.issues) {
				const path = issue.path?.[0]?.key as string;
				if (path) {
					newErrors[path] = issue.message;
				}
			}
		}
		localValidationErrors = newErrors;
	});

	// Merge local errors (for touched fields) with parent errors (from API)
	const displayErrors = $derived.by(() => {
		const errors: ValidationErrors = {};
		for (const field of touchedFields) {
			if (localValidationErrors[field]) {
				errors[field] = localValidationErrors[field];
			}
		}
		return { ...errors, ...validationErrors };
	});

	// Password-strength score at component scope so it tracks every keystroke.
	const passwordScore = $derived(
		Object.values(passwordRequirements as Record<string, boolean>).filter(Boolean).length
	);

	// Localized list of the rules the current password still fails.
	const passwordRuleErrors = $derived.by(() => {
		const missing: string[] = [];
		if (!passwordRequirements.length) missing.push(setup_help_admin_password_requirements_length());
		if (!passwordRequirements.letter) missing.push(setup_help_admin_password_requirements_letter());
		if (!passwordRequirements.number) missing.push(setup_help_admin_password_requirements_number());
		if (!passwordRequirements.special)
			missing.push(setup_help_admin_password_requirements_character());
		return missing.join(' · ');
	});

	const passwordError = $derived(
		displayErrors.password ? passwordRuleErrors || displayErrors.password : undefined
	);

	const confirmPasswordError = $derived.by(() => {
		if (!displayErrors.confirmPassword) return undefined;
		if (adminUser.password !== adminUser.confirmPassword) return formSchemas_Passwordmatch();
		return displayErrors.confirmPassword;
	});

	function handleBlur(fieldName: string) {
		touchedFields.add(fieldName);
	}

	function handleSubmit(e: SubmitEvent) {
		e.preventDefault();
		if (onnext && typeof onnext === 'function') {
			onnext();
		}
	}
</script>

<div class="fade-in">
	<div class="mb-4">
		<p
			class="text-sm text-center md:text-start text-tertiary-500 dark:text-primary-500 sm:text-base"
		>
			{setup_help_admin_username?.() ||
				'Create your administrator account with full access to manage content, users, and system settings.'}
		</p>
	</div>

	<form onsubmit={handleSubmit} class="space-y-4">
		<div class="grid grid-cols-1 gap-4 md:grid-cols-2 items-start">
			<!-- Username -->
			<div>
				<label for="admin-username" class="mb-1 flex items-center gap-1 text-sm font-medium">
					<iconify-icon
						icon="mdi:account"
						width="18"
						class="text-tertiary-500 dark:text-primary-500"
						aria-hidden="true"
					></iconify-icon>
					<span class="text-(--admin-text-body)">{form_username?.() || 'Username'}</span>
					<SystemTooltip title={setup_help_admin_username()}>
						<HelpIcon ariaLabel={setup_help_admin_username?.() || 'Help: Username'} />
					</SystemTooltip>
				</label>

				<Input
					id="admin-username"
					bind:value={adminUser.username}
					onblur={() => {
						const trimmed = adminUser.username.trim();
						if (trimmed !== adminUser.username) {
							adminUser.username = trimmed;
						}
						handleBlur('username');
					}}
					type="text"
					autocomplete="username"
					placeholder={setup_admin_placeholder_username?.() || 'Enter username'}
					error={displayErrors.username}
					required
				/>
			</div>

			<!-- Email -->
			<div>
				<label for="admin-email" class="mb-1 flex items-center gap-1 text-sm font-medium">
					<iconify-icon
						icon="mdi:email"
						width="18"
						class="text-tertiary-500 dark:text-primary-500"
						aria-hidden="true"
					></iconify-icon>
					<span class="text-(--admin-text-body)">{form_email?.() || 'Email'}</span>
					<SystemTooltip title={setup_help_admin_email()}>
						<HelpIcon ariaLabel={setup_help_admin_email?.() || 'Help: Email'} />
					</SystemTooltip>
				</label>

				<Input
					id="admin-email"
					bind:value={adminUser.email}
					onblur={() => {
						const trimmed = adminUser.email.trim();
						if (trimmed !== adminUser.email) {
							adminUser.email = trimmed;
						}
						handleBlur('email');
					}}
					type="email"
					autocomplete="email"
					placeholder={setup_admin_placeholder_email?.() || 'admin@example.com'}
					error={displayErrors.email}
					required
				/>
			</div>

			<!-- Password -->
			<div>
				<label for="admin-password" class="mb-1 flex items-center gap-1 text-sm font-medium">
					<iconify-icon
						icon="mdi:key-variant"
						width="18"
						class="text-tertiary-500 dark:text-primary-500"
						aria-hidden="true"
					></iconify-icon>
					<span class="text-(--admin-text-body)">{form_password()}</span>
					<SystemTooltip title={setup_help_admin_password()}>
						<HelpIcon ariaLabel={setup_help_admin_password?.() || 'Help: Password'} />
					</SystemTooltip>
				</label>

				<Input
					id="admin-password"
					bind:value={adminUser.password}
					oninput={checkPasswordRequirements}
					onblur={() => handleBlur('password')}
					type={showAdminPassword ? 'text' : 'password'}
					autocomplete="new-password"
					placeholder={setup_admin_placeholder_password?.() || 'Enter secure password'}
					error={passwordError}
					required
				>
					{#snippet post()}
						<Button
							variant="transparent"
							type="button"
							size="sm"
							tabindex={-1}
							onclick={() => (showAdminPassword = !showAdminPassword)}
							aria-label={showAdminPassword ? 'Hide password' : 'Show password'}
							class="w-full! h-full! p-0! min-w-0 text-(--admin-text-muted)! hover:text-(--admin-text-body)"
						>
							<iconify-icon
								icon={showAdminPassword ? 'mdi:eye-off' : 'mdi:eye'}
								width="18"
								height="18"
								aria-hidden="true"
							></iconify-icon>
						</Button>
					{/snippet}
				</Input>

				<!-- Password Strength Meter -->
				{#if adminUser.password}
					<div class="space-y-4">
						<div
							class="flex h-1.5 w-full gap-1 overflow-hidden rounded-full bg-(--admin-border-subtle)"
						>
							<div
								class="h-full transition-all duration-500 {passwordScore >= 1
									? 'bg-error-500'
									: ''}"
								style="width: 20%"
								aria-hidden="true"
							></div>
							<div
								class="h-full transition-all duration-500 {passwordScore >= 2
									? 'bg-warning-500'
									: ''}"
								style="width: 20%"
								aria-hidden="true"
							></div>
							<div
								class="h-full transition-all duration-500 {passwordScore >= 3
									? 'bg-warning-500'
									: ''}"
								style="width: 20%"
								aria-hidden="true"
							></div>
							<div
								class="h-full transition-all duration-500 {passwordScore >= 4
									? 'bg-tertiary-500 dark:bg-primary-500'
									: ''}"
								style="width: 20%"
								aria-hidden="true"
							></div>
							<div
								class="h-full transition-all duration-500 {passwordScore >= 5
									? 'bg-success-500'
									: ''}"
								style="width: 20%"
								aria-hidden="true"
							></div>
						</div>
						<div class="flex justify-between text-[10px] font-bold uppercase tracking-wider">
							<span class={passwordScore >= 1 ? 'text-error-500' : 'text-(--admin-text-muted)'}>
								Weak
							</span>
							<span class={passwordScore >= 3 ? 'text-warning-500' : 'text-(--admin-text-muted)'}>
								Moderate
							</span>
							<span class={passwordScore >= 5 ? 'text-success-500' : 'text-(--admin-text-muted)'}>
								Strong
							</span>
						</div>
					</div>
				{/if}
			</div>

			<!-- Confirm Password -->
			<div>
				<label
					for="admin-confirm-password"
					class="mb-1 flex items-center gap-1 text-sm font-medium"
				>
					<iconify-icon
						icon="mdi:key"
						width="18"
						class="text-tertiary-500 dark:text-primary-500"
						aria-hidden="true"
					></iconify-icon>
					<span class="text-(--admin-text-body)">
						{form_confirmpassword?.() || 'Confirm Password'}
					</span>
					<SystemTooltip title={setup_help_admin_confirm_password()}>
						<HelpIcon
							ariaLabel={setup_help_admin_confirm_password?.() || 'Help: Confirm Password'}
						/>
					</SystemTooltip>
				</label>

				<Input
					id="admin-confirm-password"
					bind:value={adminUser.confirmPassword}
					oninput={checkPasswordRequirements}
					onblur={() => handleBlur('confirmPassword')}
					type={showConfirmPassword ? 'text' : 'password'}
					autocomplete="new-password"
					placeholder={setup_admin_placeholder_confirm_password?.() || 'Confirm your password'}
					error={confirmPasswordError}
					required
				>
					{#snippet post()}
						<Button
							variant="transparent"
							type="button"
							size="sm"
							tabindex={-1}
							onclick={() => (showConfirmPassword = !showConfirmPassword)}
							aria-label={
								showConfirmPassword ? 'Hide password confirmation' : 'Show password confirmation'
							}
							class="w-full! h-full! p-0! min-w-0 text-(--admin-text-muted)! hover:text-(--admin-text-body)"
						>
							<iconify-icon
								icon={showConfirmPassword ? 'mdi:eye-off' : 'mdi:eye'}
								width="18"
								height="18"
								aria-hidden="true"
							></iconify-icon>
						</Button>
					{/snippet}
				</Input>
			</div>
		</div>

		<!-- Password Requirements Box -->
		<div
			class="mt-4 rounded border border-x-6 border-tertiary-500 bg-(--admin-bg-card) p-4 shadow-xl dark:border-primary-500"
		>
			<h4
				class="mb-2 text-center text-sm font-bold tracking-tight text-(--admin-text-body)"
				id="password-reqs-heading"
			>
				{setup_help_admin_password?.() || 'Password Requirements'}
			</h4>
			<ul class="space-y-2 text-sm" aria-labelledby="password-reqs-heading">
				<li
					class="flex items-center font-semibold {passwordRequirements.length
						? 'text-tertiary-500 dark:text-primary-500'
						: 'text-(--admin-text-muted)'}"
				>
					<span
						class="me-2 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full border {passwordRequirements.length
							? 'border-primary-500/30 bg-primary-500/10 text-tertiary-500 dark:text-primary-500'
							: 'border-(--admin-border-default) bg-(--admin-bg-chip) text-(--admin-text-muted)'}"
					>
						{#if passwordRequirements.length}
							<iconify-icon
								icon="mdi:check-bold"
								class="h-3.5 w-3.5"
								aria-hidden="true"
							></iconify-icon>
						{/if}
					</span>
					{setup_help_admin_password_requirements_length?.() || 'Minimum 12 characters'}
					<span class="sr-only">, {passwordRequirements.length ? 'complete' : 'incomplete'}.</span>
				</li>
				<li
					class="flex items-center font-semibold {passwordRequirements.letter
						? 'text-tertiary-500 dark:text-primary-500'
						: 'text-(--admin-text-muted)'}"
				>
					<span
						class="me-2 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full border {passwordRequirements.letter
							? 'border-primary-500/30 bg-primary-500/10 text-tertiary-500 dark:text-primary-500'
							: 'border-(--admin-border-default) bg-(--admin-bg-chip) text-(--admin-text-muted)'}"
					>
						{#if passwordRequirements.letter}
							<iconify-icon
								icon="mdi:check-bold"
								class="h-3.5 w-3.5"
								aria-hidden="true"
							></iconify-icon>
						{/if}
					</span>
					{setup_help_admin_password_requirements_letter?.() || 'At least one letter (A-Z or a-z)'}
					<span class="sr-only">, {passwordRequirements.letter ? 'complete' : 'incomplete'}.</span>
				</li>
				<li
					class="flex items-center font-semibold {passwordRequirements.number
						? 'text-tertiary-500 dark:text-primary-500'
						: 'text-(--admin-text-muted)'}"
				>
					<span
						class="me-2 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full border {passwordRequirements.number
							? 'border-primary-500/30 bg-primary-500/10 text-tertiary-500 dark:text-primary-500'
							: 'border-(--admin-border-default) bg-(--admin-bg-chip) text-(--admin-text-muted)'}"
					>
						{#if passwordRequirements.number}
							<iconify-icon
								icon="mdi:check-bold"
								class="h-3.5 w-3.5"
								aria-hidden="true"
							></iconify-icon>
						{/if}
					</span>
					{setup_help_admin_password_requirements_number?.() || 'At least one number (0-9)'}
					<span class="sr-only">, {passwordRequirements.number ? 'complete' : 'incomplete'}.</span>
				</li>
				<li
					class="flex items-center font-semibold {passwordRequirements.special
						? 'text-tertiary-500 dark:text-primary-500'
						: 'text-(--admin-text-muted)'}"
				>
					<span
						class="me-2 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full border {passwordRequirements.special
							? 'border-primary-500/30 bg-primary-500/10 text-tertiary-500 dark:text-primary-500'
							: 'border-(--admin-border-default) bg-(--admin-bg-chip) text-(--admin-text-muted)'}"
					>
						{#if passwordRequirements.special}
							<iconify-icon
								icon="mdi:check-bold"
								class="h-3.5 w-3.5"
								aria-hidden="true"
							></iconify-icon>
						{/if}
					</span>
					{setup_help_admin_password_requirements_character?.() ||
						'At least one special character (@$!%*#?&)'}
					<span class="sr-only">, {passwordRequirements.special ? 'complete' : 'incomplete'}.</span>
				</li>
				<li
					class="flex items-center font-semibold {passwordRequirements.match
						? 'text-tertiary-500 dark:text-primary-500'
						: 'text-(--admin-text-muted)'}"
				>
					<span
						class="me-2 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full border {passwordRequirements.match
							? 'border-primary-500/30 bg-primary-500/10 text-tertiary-500 dark:text-primary-500'
							: 'border-(--admin-border-default) bg-(--admin-bg-chip) text-(--admin-text-muted)'}"
					>
						{#if passwordRequirements.match}
							<iconify-icon
								icon="mdi:check-bold"
								class="h-3.5 w-3.5"
								aria-hidden="true"
							></iconify-icon>
						{/if}
					</span>
					{setup_help_admin_password_requirements_match?.() || 'Passwords match'}
					<span class="sr-only">, {passwordRequirements.match ? 'complete' : 'incomplete'}.</span>
				</li>
				<li
					class="mt-2 flex items-center justify-center border-t border-(--admin-border-default) pt-2 font-bold text-(--admin-text-body)"
				>
					<span class="me-2 inline-flex h-5 w-5 items-center justify-center">
						<iconify-icon
							icon="mdi:shield-check"
							width="18"
							class="text-error-500"
							aria-hidden="true"
						></iconify-icon>
					</span>
					{setup_help_admin_password_requirements_account_note?.() ||
						'This account will have full administrative privileges'}
				</li>
			</ul>
		</div>
	</form>
</div>
