<!--
@file src/routes/login/+page.svelte
@component
**Authentication Form Component handles both SignIn and SignUp functionality for the SveltyCMS**

### Props:
 - `data`: { hasAdminUser: boolean, demoMode: boolean, showDatabaseError: boolean }
 - `dev`: boolean

### Features:
 - Dual SignIn and SignUp functionality with dynamic form switching
 - Dynamic language selection with a debounced input field or dropdown for multiple languages
 - Demo mode support with auto-reset timer displayed when active
 - Initial form display adapts based on environment variables (`SEASON`, `DEMO`, and `hasAdminUser`)
 - Reset state functionality for easy return to initial screen
 - SignUp and the version pill are lazy-loaded, so the initial chunk carries only the default SignIn pane
 - Accessibility features for language selection and form navigation
-->

<script lang="ts">
	// Native UI
	import Dropdown from '@components/ui/dropdown.svelte';
	import SveltyCMSLogoFull from '@src/components/system/icons/svelty-cms-logo-full.svelte';
	// Paraglide Messages
	import {
		applayout_systemlanguage,
		applayout_search_language,
		db_error_description,
		db_error_reason_label,
		db_error_refresh_page,
		db_error_reset_confirm,
		db_error_reset_setup,
		db_error_solution_1,
		db_error_solution_2,
		db_error_solution_3,
		db_error_solution_4,
		db_error_solutions_title,
		db_error_title,
		login_demo_message,
		login_demo_nextreset,
		login_demo_title
	} from '@src/paraglide/messages';
	import { locales as bundledLocales } from '@src/paraglide/runtime';
	import { applySystemLanguage, mergeSystemLanguages } from '@utils/system-locale';
	import { getPublicSetting, publicEnv } from '@src/stores/global-settings.svelte';
	// Stores
	import { systemLanguage } from '@src/stores/locale-store.svelte';
	import { toast } from '@src/stores/toast.svelte.ts';
	import { getLanguageName } from '@utils/language-utils';
	import { showConfirm } from '@utils/modal.svelte';
	import { memoizeLazyLoader } from '@utils/lazy-module';
	import { logger } from '@utils/logger';
	import { onMount } from 'svelte';
	import { sanitizeCss } from '@utils/theme-merge';
	// SvelteKit
	import { page } from '$app/state';
	// Components
	import SignIn from './components/sign-in.svelte';
	import Button from '@components/ui/button.svelte';
	import type { PageData } from './$types';

	// SignIn is the default pane and stays static; SignUp backs the chooser's second
	// lane and only mounts once the pane is active or the chooser warmed it, and the
	// decorative version pill + seasonal overlay load after first paint.
	const loadSignUp = memoizeLazyLoader(() => import('./components/sign-up.svelte'));
	const loadVersionCheck = memoizeLazyLoader(() => import('@src/components/version-check.svelte'));
	const loadSeasons = memoizeLazyLoader(
		() => import('@src/components/system/icons/seasons.svelte')
	);

	// Props
	const { data } = $props();
	const loginBranding = $derived(
		(data as { loginBranding?: import('@utils/theme-merge').LoginBranding }).loginBranding
	);
	const twoFAChallenge = $derived(
		(
			data as PageData & {
				twoFAChallenge?: { userId: string; pending2faToken: string } | null;
			}
		).twoFAChallenge ?? null
	);
	const safeCustomCss = $derived(
		loginBranding?.brandedLogin ? sanitizeCss(loginBranding.customCss) : undefined
	);

	// Derive hasAdminUser to make it reactive (fixes state_referenced_locally warning)
	const hasAdminUser = $derived(data.hasAdminUser);
	const returningUser = $derived(data.returningUser);
	// `?season=<key>` previews a seasonal decoration without changing the clock.
	const seasonPreview = $derived(page.url.searchParams.get('season'));

	// Invite links used to land on the Sign In / Sign Up chooser, so an invited
	// user had to pick Sign Up themselves (retest m7). Default to the Sign Up form
	// whenever the loader recognised an invitation (valid token) or reported an
	// invitation error worth showing. The back button still reveals the chooser.
	const isInviteEntry = $derived(
		Boolean(
			(data as { isInviteFlow?: boolean }).isInviteFlow ||
			(data as { inviteError?: string }).inviteError
		)
	);

	// Check for reset password URL parameters (initially false, updated by effect)
	let hasResetParams = $state(false);

	// Initial active state: an invitation opens the Sign Up form directly;
	// returning users (a session cookie is present — see +page.server.ts) land on
	// the Sign In form; new visitors start at the Sign In / Sign Up chooser.
	let active: undefined | 0 | 1 = $state(undefined);
	$effect(() => {
		active = isInviteEntry ? 1 : returningUser ? 0 : undefined;
	});

	// SignUp owns the chooser's Sign Up lane (icon included), so the lane must mount
	// for the chooser to stay navigable. Warm it right after hydration and keep it
	// mounted once seen, mirroring how `active === 1` renders it directly.
	let signUpWarmed = $state(false);
	let versionCheckReady = $state(false);

	function warmSignUp() {
		if (signUpWarmed) return;
		signUpWarmed = true;
		void loadSignUp().catch((error: unknown) => {
			logger.debug('[Login] Sign up module preload failed:', error);
		});
	}

	onMount(() => {
		// Returning users (active 0) and invite links (active 1) never need the chooser
		// warm; everything else lands on the two-lane chooser after hydration.
		if (active === undefined) warmSignUp();

		// The version pill is presentational on /login: defer its chunk to an idle frame
		// so it never competes with hydration. Absolute placement means no layout shift.
		let idleHandle: number | undefined;
		let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

		const showVersionCheck = () => {
			idleHandle = undefined;
			timeoutHandle = undefined;
			versionCheckReady = true;
		};

		if (typeof window.requestIdleCallback === 'function') {
			idleHandle = window.requestIdleCallback(showVersionCheck, { timeout: 2000 });
		} else {
			timeoutHandle = setTimeout(showVersionCheck, 0);
		}

		return () => {
			if (idleHandle !== undefined && typeof window.cancelIdleCallback === 'function') {
				window.cancelIdleCallback(idleHandle);
			}
			if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
		};
	});

	// Update active state when URL parameters are detected
	$effect(() => {
		if (typeof window !== 'undefined') {
			const urlParams = new URLSearchParams(window.location.search);
			const token = urlParams.get('token');
			const email = urlParams.get('email');
			const hasParams = !!(token && email);

			if (hasParams !== hasResetParams) {
				hasResetParams = hasParams;
				if (hasResetParams) {
					active = 0; // Show SignIn component for reset password
				}
			}
		}
	});

	// Background state - mutable for user interactions
	let background = $state('#242728');
	const darkBackground = $derived(loginBranding?.accentColor || '#242728');

	// Initialize background based on conditions
	$effect(() => {
		// Only set initial background, don't override user interactions
		if (active === undefined && !hasResetParams) {
			if (data.demoMode) {
				background = darkBackground;
			} else if (publicEnv.SEASONS) {
				background = 'white';
			} else if (hasAdminUser) {
				background = 'white';
			} else {
				background = darkBackground;
			}
		}
	});

	// Update background when hasResetParams changes
	$effect(() => {
		if (hasResetParams) {
			background = 'white'; // White background for reset password form
		}
	});

	// Invitation entries use the dark Sign Up card.
	$effect(() => {
		if (isInviteEntry) {
			background = darkBackground;
		}
	});

	let timeRemaining = $state({ minutes: 0, seconds: 0 });
	let searchQuery = $state('');
	let isDropdownOpen = $state(false);
	let searchInput: HTMLInputElement | null = $state(null);
	let isTransitioning = $state(false);
	let debounceTimeout: ReturnType<typeof setTimeout> | undefined = $state();

	// Derived state using $derived rune
	const availableLanguages = $derived(
		mergeSystemLanguages(
			(getPublicSetting('LOCALES') as string[] | undefined) ??
				(publicEnv.LOCALES as string[] | undefined),
			bundledLocales
		).sort((a, b) => getLanguageName(a, 'en').localeCompare(getLanguageName(b, 'en')))
	);

	const filteredLanguages = $derived(
		availableLanguages
			.filter((lang) => lang !== currentLanguage)
			.filter(
				(lang: string) =>
					getLanguageName(lang, systemLanguage.value)
						.toLowerCase()
						.includes(searchQuery.toLowerCase()) ||
					getLanguageName(lang, 'en').toLowerCase().includes(searchQuery.toLowerCase())
			)
	);

	// Ensure a valid language is always used
	const currentLanguage = $derived(
		systemLanguage.value && availableLanguages.includes(systemLanguage.value)
			? systemLanguage.value
			: availableLanguages[0] || 'en'
	);

	// Language selection
	function handleLanguageSelection(lang: string) {
		clearTimeout(debounceTimeout);
		debounceTimeout = setTimeout(() => {
			// Persist via locale store (legacy `app` bridge was removed with store.svelte.ts)
			systemLanguage.set(lang);
			applySystemLanguage(lang);
			isDropdownOpen = false;
			searchQuery = '';
		}, 100); // Reduced delay for faster feedback
	}

	// Function to handle clicks outside of the language selector
	function handleClickOutside(event: MouseEvent) {
		const target = event.target as HTMLElement;
		if (!target.closest('.language-selector')) {
			isDropdownOpen = false;
			searchQuery = '';
		}
	}

	// Side effects using $effect rune
	$effect(() => {
		if (typeof window !== 'undefined' && isDropdownOpen) {
			window.addEventListener('click', handleClickOutside);
			// Focus search input when dropdown opens
			setTimeout(() => searchInput?.focus(), 0);
			return () => window.removeEventListener('click', handleClickOutside);
		}
	});

	// Demo mode timer management
	function calculateTimeRemaining() {
		const now = new Date();
		const minutes = now.getMinutes();
		const seconds = now.getSeconds();
		const ttlMinutes = publicEnv.DEMO_TTL || 60;
		const timePassed = (minutes % ttlMinutes) * 60 + seconds;
		const timeRemainingInSeconds = ttlMinutes * 60 - timePassed;
		return {
			minutes: Math.floor(timeRemainingInSeconds / 60),
			seconds: timeRemainingInSeconds % 60
		};
	}

	// Function to update the time remaining every second
	function updateTimeRemaining() {
		timeRemaining = calculateTimeRemaining();
	}

	// Set up the interval to update the countdown every second
	$effect(() => {
		let interval: ReturnType<typeof setInterval> | undefined;
		if (data.demoMode) {
			updateTimeRemaining();
			interval = setInterval(updateTimeRemaining, 1000);
			return () => {
				if (interval) {
					clearInterval(interval);
				}
			};
		}
	});

	// State management functions
	function resetToInitialState() {
		if (isTransitioning) {
			return;
		}
		isTransitioning = true;
		// The chooser always renders the Sign Up lane after a back step.
		warmSignUp();
		active = undefined;
		background = data.demoMode
			? darkBackground
			: getPublicSetting('SEASONS')
				? darkBackground
				: hasAdminUser
					? 'white'
					: darkBackground;
		setTimeout(() => {
			isTransitioning = false;
		}, 300);
	}

	// Special case for the first user on fresh installation
	function handleSignInClick(event: Event | undefined = undefined) {
		if (event) {
			event.stopPropagation();
		}
		if (isTransitioning) {
			return;
		}
		isTransitioning = true;

		if (hasAdminUser) {
			active = 0; // Show SignIn for existing users
			background = 'white';
		} else {
			active = 1; // Show SignUp for fresh installation
			background = darkBackground;
		}

		setTimeout(() => {
			isTransitioning = false;
		}, 400); // Match CSS transition duration
	}

	// Handle SignUp click
	function handleSignUpClick(event: Event | undefined = undefined) {
		warmSignUp();
		if (event) {
			event.stopPropagation();
		}
		if (isTransitioning) {
			return;
		}
		isTransitioning = true;
		active = 1;
		background = darkBackground;
		setTimeout(() => {
			isTransitioning = false;
		}, 400); // Match CSS transition duration
	}

	// Handle pointer enter events
	function handleSignInPointerEnter() {
		if (active === undefined && !data.demoMode && !getPublicSetting('SEASONS')) {
			background = 'white';
		}
	}

	function handleSignUpPointerEnter() {
		warmSignUp();
		if (active === undefined && !data.demoMode && !getPublicSetting('SEASONS')) {
			background = darkBackground;
		}
	}
</script>

<svelte:head>
	<meta name="robots" content="noindex, nofollow" />
	{#if safeCustomCss}
		<svelte:element this={'style'}>
			{safeCustomCss}
		</svelte:element>
	{/if}
</svelte:head>

<div
	class={`flex min-h-lvh w-full overflow-y-auto transition-colors duration-300`}
	style="background-color: {background}"
	role="main"
	aria-label="Authentication Page"
>
	{#if active === undefined}
		<div class="pointer-events-none fixed inset-0 z-10" aria-hidden="true">
			{#if versionCheckReady}
				<svelte:boundary>
					{const { default: Seasons } = await loadSeasons()}
					<Seasons {seasonPreview} />
				</svelte:boundary>
			{/if}
		</div>
	{/if}

	<!-- Database Error Display -->
	{#if data.showDatabaseError}
		<div class="fixed inset-0 z-50 flex items-center justify-center bg-(--admin-bg-backdrop) p-4">
			<div
				class="max-w-2xl rounded border border-(--admin-border-default) bg-(--admin-bg-overlay) p-8 text-(--admin-text-body) shadow-xl"
			>
				<div class="mb-4 flex items-center gap-3">
					<svg class="h-8 w-8 text-error-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
						<path
							stroke-linecap="round"
							stroke-linejoin="round"
							stroke-width="2"
							d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"
						/>
					</svg>
					<h2 class="text-2xl font-bold text-error-500">{db_error_title()}</h2>
				</div>

				<p class="mb-4 text-lg">{db_error_description()}</p>

				<div class="mb-4 rounded bg-(--admin-bg-chip) p-4">
					<p class="font-semibold">{db_error_reason_label()}</p>
					<p class="text-sm">{data.errorReason}</p>
				</div>

				<div class="mb-6">
					<h3 class="mb-2 font-semibold">{db_error_solutions_title()}</h3>
					<ul class="list-inside list-disc space-y-1 text-sm">
						<li>{db_error_solution_1()}</li>
						<li>{db_error_solution_2()}</li>
						<li>{db_error_solution_3()}</li>
						<li>{db_error_solution_4()}</li>
					</ul>
				</div>

				{#if data.canReset}
					<div class="flex gap-4">
						<Button
							variant="warning"
							type="button"
							onclick={async () => {
								const confirmed = await showConfirm({
									title: db_error_reset_setup(),
									body: db_error_reset_confirm(),
									confirmText: db_error_reset_setup(),
									theme: { variant: 'filled', color: 'warning' }
								});
								if (confirmed) {
									const { resetSetup } = await import('./auth.remote');
									const result = await resetSetup();
									if (result.success) {
										window.location.href = '/setup';
									} else {
										toast.error('Failed to reset setup: ' + (result.message || 'Unknown error'));
									}
								}
							}}
							aria-label={db_error_reset_setup()}
						>
							{db_error_reset_setup()}
						</Button>
						<Button variant="secondary" type="button" onclick={() => window.location.reload()}>
							{db_error_refresh_page()}
						</Button>
					</div>
				{/if}
			</div>
		</div>
	{/if}

	<!-- SignIn and SignUp Forms -->
	<SignIn
		bind:active
		onClick={handleSignInClick}
		onPointerEnter={handleSignInPointerEnter}
		onBack={resetToInitialState}
		firstCollectionPath={data.firstCollectionPath || ''}
		redirectTo={(data as any).redirectTo || ''}
		branding={loginBranding}
		{twoFAChallenge}
	/>

	{#if active === 1 || signUpWarmed}
		<svelte:boundary>
			{const { default: SignUp } = await loadSignUp()}
			<SignUp
				bind:active
				isInviteFlow={data.isInviteFlow || false}
				token={data.token || ''}
				invitedEmail={data.invitedEmail || ''}
				inviteError={data.inviteError || ''}
				onClick={handleSignUpClick}
				onPointerEnter={handleSignUpPointerEnter}
				onBack={resetToInitialState}
				firstCollectionPath={data.firstCollectionPath || ''}
				branding={loginBranding}
			/>
		</svelte:boundary>
	{/if}

	{#if active == undefined}
		{#if data.demoMode}
			<!-- DEMO MODE -->
			<div
				class={[
					'absolute inset-x-0 bottom-2.75 mx-auto flex w-fit min-w-87.5 -translate-y-1/2 flex-col items-center justify-center rounded bg-error-500 p-3 text-center text-white transition-opacity duration-300 sm:bottom-12',
					isTransitioning && 'opacity-50'
				]}
				aria-live="polite"
				aria-atomic="true"
				role="status"
				aria-label="Demo mode active. Timer showing time remaining until next reset."
			>
				<p class="text-2xl font-bold">{login_demo_title()}</p>
				<p>{login_demo_message()}</p>
				<p class="text-xl font-bold">
					{login_demo_nextreset()}
					<!-- Announce remaining time in an accessible format -->
					<span
						aria-label="Time remaining: {timeRemaining.minutes} minutes and {timeRemaining.seconds} seconds"
					>
						{timeRemaining.minutes}:{timeRemaining.seconds < 10
							? `0${timeRemaining.seconds}`
							: timeRemaining.seconds}
					</span>
				</p>
			</div>
		{/if}

		<!-- CMS Logo / Tenant Branding -->
		<div
			class="absolute inset-x-0 top-1/4 flex -translate-y-1/2 flex-col items-center justify-center transition-[filter] duration-300"
			style="filter: drop-shadow(0 6px 10px {background === 'white'
				? 'rgba(0, 0, 0, 0.3)'
				: 'rgba(0, 0, 0, 0.85)'});"
		>
			{#if loginBranding?.brandedLogin && loginBranding.logoUrl}
				<img src={loginBranding.logoUrl} alt={loginBranding.siteName} class="h-16 object-contain" />
			{:else}
				<SveltyCMSLogoFull siteName={loginBranding?.siteName} />
			{/if}
			{#if
				loginBranding?.brandedLogin &&
				loginBranding.siteName &&
				loginBranding.siteName !== 'SveltyCMS'
			}
				<!-- Caption sits across the white/dark split chooser seam, so pair semantic
				     foreground tokens with an opaque pill backdrop for guaranteed contrast in
				     both light and dark modes (never white-on-white or dark-on-dark). -->
				<div
					class="mt-2 max-w-[min(90vw,22rem)] rounded-full border border-surface-500/30 bg-white/95 px-4 py-1 text-center text-lg leading-snug font-bold wrap-break-word text-surface-900 shadow-sm dark:border-surface-500/40 dark:bg-surface-900/95 dark:text-surface-50"
					title={loginBranding.siteName}
				>
					{loginBranding.siteName}
				</div>
			{/if}
		</div>

		<!-- Language Select -->
		<div
			class={[
				'language-selector absolute bottom-1/4 inset-x-0 flex justify-center transition-opacity duration-300',
				isTransitioning && 'opacity-50'
			]}
		>
			<Dropdown
				position="bottom"
				closeOnSelect={false}
				class="p-3! w-60 bg-black/90! border-white/10! dark:bg-black/90! dark:border-white/10! backdrop-blur-md! rounded! shadow-2xl"
			>
				{#snippet trigger()}
					<button
						type="button"
						class="flex items-center justify-between gap-3 text-white bg-black/75 hover:bg-black/85 px-5 py-2.5 rounded-full transition-colors shadow-lg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
					>
						<span class="text-base font-semibold">{getLanguageName(currentLanguage)}</span>
						<iconify-icon icon="mdi:chevron-down" width={24} aria-hidden="true"></iconify-icon>
					</button>
				{/snippet}
				<!-- Header to inform user about System Language context -->
				<div
					class="px-3 py-1.5 text-[10px] font-bold text-white uppercase tracking-widest text-center border-b border-white/10 mb-2"
				>
					{applayout_systemlanguage()}
				</div>

				{#if
					Array.isArray(getPublicSetting('LOCALES')) &&
					(getPublicSetting('LOCALES') as any[]).length > 5
				}
					<div class="px-2 pb-2 mb-2 border-b border-white/10">
						<input
							aria-label={applayout_search_language()}
							type="text"
							bind:this={searchInput}
							bind:value={searchQuery}
							placeholder={applayout_search_language()}
							class="w-full rounded bg-white/10 px-3 py-2 text-sm placeholder:text-white/40 focus:outline-none focus:ring-1 focus:ring-white/20 text-white border-none"
							onclick={(e) => e.stopPropagation()}
						/>
					</div>

					<div class="max-h-64 divide-y divide-white/10 overflow-y-auto">
						{#each filteredLanguages as lang (lang)}
							<Button
								variant="ghost"
								onclick={() => handleLanguageSelection(lang)}
								aria-label={getLanguageName(lang)}
								class="w-full px-3 py-2 text-start rounded cursor-pointer hover:bg-white/10 text-white transition-colors"
							>
								<div class="flex w-full items-center justify-between">
									<span class="text-sm font-medium text-white/90">
										{getLanguageName(lang)}
									</span>
									<span class="text-xs font-bold text-primary-500">{lang.toUpperCase()}</span>
								</div>
							</Button>
						{/each}
					</div>
				{:else}
					<div class="flex flex-col gap-1">
						{#each availableLanguages.filter((l) => l !== currentLanguage) as lang (lang)}
							<Button
								variant="ghost"
								onclick={() => handleLanguageSelection(lang)}
								aria-label={getLanguageName(lang)}
								class="w-full px-3 py-2 text-start rounded cursor-pointer hover:bg-white/10 text-white transition-colors"
							>
								<div class="flex w-full items-center justify-between">
									<span class="text-sm font-medium text-white/90">
										{getLanguageName(lang)}
									</span>
									<span class="text-xs font-bold text-primary-500">{lang.toUpperCase()}</span>
								</div>
							</Button>
						{/each}
					</div>
				{/if}
			</Dropdown>
		</div>
		<!-- CMS Version -->
		<div class="absolute inset-x-0 bottom-5 flex justify-center">
			{#if versionCheckReady}
				<svelte:boundary>
					{const { default: VersionCheck } = await loadVersionCheck()}
					<VersionCheck transparent={true} />
				</svelte:boundary>
			{/if}
		</div>
	{/if}
</div>

<style>
	/* Scrollbar styling */
	.overflow-y-auto {
		scrollbar-color: rgba(156, 163, 175, 0.5) transparent;
		scrollbar-width: thin;
	}

	.overflow-y-auto::-webkit-scrollbar {
		width: 6px;
	}

	.overflow-y-auto::-webkit-scrollbar-track {
		background: transparent;
	}

	.overflow-y-auto::-webkit-scrollbar-thumb {
		background-color: rgba(156, 163, 175, 0.5);
		border-radius: 3px;
	}
</style>
