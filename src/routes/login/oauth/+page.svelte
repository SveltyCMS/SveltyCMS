<!--
@src/routes/login/oauth/+page.svelte
@description OAuth login page
-->

<script lang="ts">
	// Components
	import SveltyCMSLogoFull from '@src/components/system/icons/svelty-cms-logo-full.svelte';
	import FloatingInput from '@components/ui/floating-input.svelte';
	// ParaglideJS
	import {
		button_cancel,
		button_send,
		oauth_entertoken,
		oauth_signup,
		registration_token,
		signup_registrationtoken
	} from '@src/paraglide/messages';
	// Stores
	import { globalLoadingStore, loadingOperations } from '@src/stores/loading-store.svelte.ts';
	// Programmatic `fetch(form.action)` to `?/OAuth` receives a SvelteKit ActionResult
	// envelope (`redirect` / `failure` / `error`); `deserialize` is the framework decoder.
	// oxlint-disable-next-line eslint/no-restricted-imports
	import { deserialize } from '$app/forms';
	import type { PageData } from './$types';
	import Button from '@components/ui/button.svelte';

	interface Props {
		data: PageData;
	}

	const { data }: Props = $props();

	let token = $state('');
	let formError = $state('');
	const isFormValid = $derived(!data.requiresToken || (token.length >= 16 && token.length <= 48));

	// Handle form submission
	async function handleSubmit(event: SubmitEvent) {
		event.preventDefault();
		if (data.requiresToken && !isFormValid) {
			formError = 'Invalid token length';
			return;
		}

		formError = '';

		await globalLoadingStore
			.withLoading(
				loadingOperations.authentication,
				async () => {
					const form = event.target as HTMLFormElement;
					const formData = new FormData(form);
					const response = await fetch(form.action, {
						method: 'POST',
						body: formData
					});

					if (response.redirected && response.url) {
						window.location.assign(response.url);
						return;
					}

					const text = await response.text();
					let result: ReturnType<
						typeof deserialize<Record<string, unknown>, { message?: string }>
					> | null = null;
					try {
						result = deserialize<Record<string, unknown>, { message?: string }>(text);
					} catch {
						// catch-allow: non-ActionResult error page falls through to HTTP status check
					}

					if (result?.type === 'redirect') {
						const target = new URL(result.location, window.location.origin);
						if (target.protocol === 'https:' || target.protocol === 'http:') {
							window.location.assign(target.href);
							return;
						}
						throw new Error('Invalid OAuth redirect URL');
					}

					if (result?.type === 'error') {
						throw new Error(
							(typeof result.error?.message === 'string' && result.error.message) ||
								'OAuth authentication failed'
						);
					}

					if (result?.type === 'failure') {
						throw new Error(result.data?.message || 'OAuth authentication failed');
					}

					if (!response.ok) {
						throw new Error('OAuth authentication failed');
					}
				},
				'OAuth.handleSubmit'
			)
			.catch((error) => {
				formError = error instanceof Error ? error.message : 'Authentication failed';
			});
	}

	// Handle cancel button
	function handleCancel() {
		window.history.back();
	}
</script>

<div class="grid min-h-lvh w-full place-items-center bg-[#242728]">
	<form
		class="m-2 flex flex-col items-center gap-2 rounded border border-surface-500/30 bg-white p-2 shadow-xs sm:p-6 dark:border-surface-500/40 dark:bg-surface-900"
		method="post"
		action="?/OAuth"
		onsubmit={handleSubmit}
	>
		<!-- CSS Logo -->
		<div class="flex justify-center">
			<SveltyCMSLogoFull />
		</div>

		{#if data.requiresToken}
			<!-- Token Input Form -->
			<label>
				<h2 class="mb-2 text-center text-xl font-bold text-tertiary-500 dark:text-primary-500">
					{oauth_entertoken()}
				</h2>
				<FloatingInput
					id="token"
					name="token"
					type="text"
					required
					bind:value={token}
					label={registration_token?.() || signup_registrationtoken?.()}
					icon="mdi:key-chain"
					autocomplete="off"
					minlength={16}
					maxlength={64}
				/>
			</label>
		{/if}

		<!-- Error Message -->
		{#if formError}
			<p id="error-message" class="text-error-500" role="alert">{formError}</p>
		{/if}

		<div class="mt-2 flex w-full justify-between gap-1 sm:gap-2">
			<!-- Cancel Button -->
			<Button variant="outline" type="button" onclick={handleCancel} aria-label={button_cancel()}
				>{button_cancel()}</Button
			>

			<!-- Submit Button -->
			<Button
				variant="primary"
				type="submit"
				disabled={!isFormValid || globalLoadingStore.isLoading}
				aria-label={button_send()}
				class="items-center"
			>
				<iconify-icon icon="flat-color-icons:google" width={24} aria-hidden="true"></iconify-icon>
				<span>{oauth_signup()}</span>
			</Button>
		</div>
	</form>
</div>
