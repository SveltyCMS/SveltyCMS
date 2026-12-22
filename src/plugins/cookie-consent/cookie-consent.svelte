<!--
 @file src/plugins/cookie-consent/cookie-consent.svelte
 @component Cookie Consent Banner – GDPR compliant.
 Displays a granular cookie selection UI with accessibility and Svelte 5 runes.
-->

<script lang="ts">
	import Button from '@components/ui/button.svelte';
	import Toggle from '@components/ui/toggle.svelte';
	import {
		cookie_analytics_desc,
		cookie_analytics_title,
		cookie_button_accept,
		cookie_button_customize,
		cookie_button_reject,
		cookie_button_save,
		cookie_description,
		cookie_heading,
		cookie_marketing_desc,
		cookie_marketing_title,
		cookie_necessary_desc,
		cookie_necessary_title,
		cookie_privacy_policy
	} from '@src/paraglide/messages';
	import { page } from '$app/state';
	import { consentStore } from './consent-store.svelte';
	import { fade, slide } from 'svelte/transition';

	// Banner and detail visibility state
	let showBanner = $state(false);
	let showDetails = $state(false);

	// Local "draft" preferences for the customization view
	let preferences = $state({
		analytics: consentStore.analytics,
		marketing: consentStore.marketing
	});

	// The setup wizard and login/invite routes must never be covered by the cookie banner.
	const onSetup = $derived(page.url.pathname.startsWith('/setup'));
	const onLogin = $derived(page.url.pathname.startsWith('/login'));

	// The admin backend owns its own diagnostics/cookie settings; advertising a marketing
	// consent prompt there is wrong copy AND its fixed bottom-start dock overlapped the
	// sidebar footer controls. Consent is only asked on the public site (SV-051).
	const inAdminBackend = $derived(page.route?.id?.startsWith('/(app)') ?? false);

	// A Live Preview iframe renders the public site through a signed `preview_token`;
	// the banner must not cover the page being previewed (the operator already
	// consented on the real public site, and a consent dock inside the frame hides
	// the content they are editing). The normal public site never carries the token,
	// so GDPR consent logging on real visitors is unaffected.
	const inPreview = $derived(page.url.searchParams.has('preview_token'));

	// Trigger banner appearance after a short delay if no response yet.
	// The setup wizard is deliberately excluded: its API surface sits behind the
	// system-state gate (POST /api/plugins/cookie-consent/consent ⇒ 503 while the
	// site is not provisioned), and there is nothing to consent to before the
	// site exists. After setup the banner appears on every other route, so GDPR
	// audit logging is unaffected.
	$effect(() => {
		if (onSetup || onLogin || inAdminBackend || inPreview || consentStore.responded) {
			showBanner = false;
			return;
		}

		const timer = setTimeout(() => {
			showBanner = true;
		}, 600);
		return () => clearTimeout(timer);
	});

	// Update local state if the store changes (e.g., from another component)
	$effect(() => {
		preferences.analytics = consentStore.analytics;
		preferences.marketing = consentStore.marketing;
	});

	function handleAcceptAll() {
		consentStore.acceptAll();
		showBanner = false;
	}

	function handleRejectAll() {
		consentStore.rejectAll();
		showBanner = false;
	}

	function handleSavePreferences() {
		consentStore.update({
			analytics: preferences.analytics,
			marketing: preferences.marketing
		});
		showBanner = false;
	}

	// Allows re-opening the banner from an external component (like a footer link)
	export function openConsentBanner() {
		showDetails = false;
		showBanner = true;
	}
</script>

{#if showBanner && !onSetup && !onLogin && !inAdminBackend && !inPreview && !consentStore.responded}
	<div
		transition:fade={{ duration: 300 }}
		class="fixed inset-x-0 z-9999 p-2 sm:p-4 md:w-full md:max-w-md {onSetup
			? 'bottom-16 md:bottom-20 md:inset-s-auto md:inset-e-6'
			: 'bottom-0 md:bottom-6 md:inset-s-6 md:inset-e-auto'}"
		role="dialog"
		aria-modal="true"
		aria-labelledby="cookie-heading"
		aria-describedby="cookie-description"
	>
		<div
			class="rounded border border-surface-500/30 bg-white p-3 shadow-2xl dark:border-surface-500/40 dark:bg-surface-900"
		>
			<!-- Header -->
			<div class="flex items-start gap-3">
				<div class="hidden text-5xl sm:block" aria-hidden="true">🍪</div>
				<div class="flex-1 text-center">
					<h2
						id="cookie-heading"
						class="text-base font-bold text-surface-900 sm:text-xl dark:text-surface-100"
					>
						{cookie_heading()}
					</h2>

					<p
						id="cookie-description"
						class="mt-1 text-xs text-surface-600 sm:mt-2 sm:text-sm dark:text-surface-400"
					>
						{cookie_description()}
					</p>
				</div>
			</div>

			{#if showDetails}
				<div
					transition:slide
					class="mt-4 space-y-5 border-t border-surface-500/30 py-5 dark:border-surface-500/40"
				>
					<!-- Necessary (always on) -->
					<div class="flex items-center justify-between">
						<div>
							<div class="font-medium text-surface-900 dark:text-surface-100">
								{cookie_necessary_title()}
							</div>
							<div class="text-xs text-surface-500 dark:text-surface-400">
								{cookie_necessary_desc()}
							</div>
						</div>
						<Toggle value={true} disabled />
					</div>

					<!-- Analytics -->
					<div class="flex items-center justify-between">
						<div>
							<div class="font-medium text-surface-900 dark:text-surface-100">
								{cookie_analytics_title()}
							</div>
							<div class="text-xs text-surface-500 dark:text-surface-400">
								{cookie_analytics_desc()}
							</div>
						</div>
						<Toggle bind:value={preferences.analytics} />
					</div>

					<!-- Marketing -->
					<div class="flex items-center justify-between">
						<div>
							<div class="font-medium text-surface-900 dark:text-surface-100">
								{cookie_marketing_title()}
							</div>
							<div class="text-xs text-surface-500 dark:text-surface-400">
								{cookie_marketing_desc()}
							</div>
						</div>
						<Toggle bind:value={preferences.marketing} />
					</div>
				</div>
			{/if}

			<!-- Actions -->
			<div class="mt-3 grid grid-cols-3 gap-2 sm:mt-6 sm:flex sm:flex-row sm:gap-3">
				{#if showDetails}
					<Button onclick={handleSavePreferences} variant="primary" class="col-span-3 flex-1">
						{cookie_button_save()}
					</Button>
				{:else}
					<Button onclick={() => (showDetails = true)} variant="secondary" class="flex-1">
						{cookie_button_customize()}
					</Button>
					<Button onclick={handleRejectAll} variant="secondary" class="flex-1">
						{cookie_button_reject()}
					</Button>
					<Button
						onclick={handleAcceptAll}
						variant="primary"
						class="flex-1"
						data-testid="cookie-accept-all"
					>
						{cookie_button_accept()}
					</Button>
				{/if}
			</div>

			<p class="mt-2 text-center text-xs text-surface-600 dark:text-surface-400">
				<a
					href="/privacy-policy"
					class="text-surface-600 underline underline-offset-2 hover:text-tertiary-500 dark:text-primary-500"
				>
					{cookie_privacy_policy()}
				</a>
			</p>
		</div>
	</div>
{/if}
