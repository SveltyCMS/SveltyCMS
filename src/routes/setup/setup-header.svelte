<!--
@file src/routes/setup/SetupHeader.svelte
@component Enhanced Header component for the setup wizard.
Middle-ground height (h-[38px]), fixed dropdown borders, and right-aligned mobile menu.
-->
<script lang="ts">
	import Button from '@components/ui/button.svelte';
	// Native UI
	import Dropdown from '@components/ui/dropdown.svelte';

	// Components
	import SiteName from '@src/components/site-name.svelte';
	import SystemTooltip from '@src/components/system/system-tooltip.svelte';
	import ThemeToggle from '@src/components/theme-toggle.svelte';
	import VersionCheck from '@src/components/version-check.svelte';
	import { memoizeLazyLoader } from '@utils/lazy-module';

	const loadAccessibilityHelp = memoizeLazyLoader(
		() => import('@src/components/system/accessibility-help.svelte')
	);
	// Paraglide Messages
	import {
		applayout_accessibility_help,
		applayout_systemlanguage,
		setup_heading_subtitle_after,
		setup_heading_subtitle_before
	} from '@src/paraglide/messages';
	import { getLanguageName } from '@utils/language-utils';
	// Utils
	import { modalState } from '@utils/modal.svelte';

	let { siteName, systemLanguages, currentLanguageTag, onselectLanguage = () => {} } = $props();

	let langSearch = $state('');

	const filteredLanguages = $derived(
		systemLanguages
			.filter((lang: string) => lang !== currentLanguageTag)
			.filter((lang: string) => {
				const searchLower = langSearch.toLowerCase();
				return (
					getLanguageName(lang).toLowerCase().includes(searchLower) ||
					lang.toLowerCase().includes(searchLower)
				);
			})
	);

	function selectLanguage(lang: string) {
		onselectLanguage(lang);
		langSearch = ''; // Reset search on selection
	}
</script>

<div class="shrink-0 bg-(--admin-bg-card) py-2 text-(--admin-text-body)">
	<!-- Row 1: Branding and Controls (Grid on desktop, flex on mobile) -->
	<div class="flex flex-col gap-4 lg:grid lg:grid-cols-3 lg:items-center lg:gap-4">
		<!-- Branding: Left on desktop, between on mobile -->
		<div class="flex items-center justify-between lg:justify-start">
			<div class="flex items-center gap-2 sm:gap-4">
				<a
					aria-label="SveltyCMS home"
					href="https://github.com/SveltyCMS/SveltyCMS"
					target="_blank"
					rel="noopener noreferrer"
					class="shrink-0"
				>
					<img src="/SveltyCMS_Logo.svg" alt="SveltyCMS Logo" class="h-9 w-auto sm:h-12" />
				</a>
				<div class="flex min-w-0 flex-col justify-center overflow-hidden">
					<h1 class="truncate text-lg font-bold leading-normal sm:text-2xl lg:text-3xl">
						<a
							aria-label="Documentation"
							href="https://docs.sveltycms.com"
							target="_blank"
							rel="noopener noreferrer"
						>
							<SiteName {siteName} highlight="CMS" />
						</a>
					</h1>
					<div class="mt-0.5 flex lg:hidden"><VersionCheck compact={true} /></div>
				</div>
			</div>

			<!-- Mobile Controls (Visible only on mobile inside this flex row) -->
			<div class="flex items-center gap-1.5 sm:gap-2 lg:hidden">
				<div class="language-selector relative text-(--admin-text-body)">
					<SystemTooltip title={applayout_systemlanguage?.() || 'Change system language'}>
						<Dropdown position="bottom-end" closeOnSelect={false} class="p-0! w-[75vw] max-w-64">
							{#snippet trigger()}
								<Button
									variant="outline"
									type="button"
									class="h-10 rounded px-2 py-0 sm:px-3 gap-1 text-(--admin-text-body)"
								>
									<span class="text-[10px] font-bold sm:text-sm">
										<span class="hidden sm:inline">{getLanguageName(currentLanguageTag)}</span>
										<span class="sm:hidden">{currentLanguageTag.toUpperCase()}</span>
									</span>
									<iconify-icon
										icon="mdi:chevron-down"
										class="ms-1 h-4 w-4 transition-transform"
									></iconify-icon>
								</Button>
							{/snippet}
							<div
								class="border-b border-(--admin-border-default) bg-(--admin-bg-sidebar) px-3 py-2 text-center text-[10px] font-bold uppercase tracking-widest text-tertiary-500 dark:text-primary-500 -mx-2"
							>
								{applayout_systemlanguage()}
							</div>
							<div class="custom-scrollbar max-h-64 overflow-y-auto">
								{#each filteredLanguages as lang (lang)}
									<Button
										variant="transparent"
										type="button"
										onclick={() => selectLanguage(lang)}
										class="flex w-full! items-center justify-between! px-3! py-2! h-auto! text-start rounded hover:bg-(--admin-border-subtle) transition-colors font-normal!"
									>
										<span class="text-sm font-medium">{getLanguageName(lang)}</span>
										<span class="text-xs font-bold text-tertiary-500 dark:text-primary-500">
											{lang.toUpperCase()}
										</span>
									</Button>
								{/each}
							</div>
						</Dropdown>
					</SystemTooltip>
				</div>
				<ThemeToggle showTooltip={true} tooltipPlacement="bottom" iconSize={20} variant="ghost" />
			</div>
		</div>

		<!-- Center: Subtitle (Desktop only) -->
		<div class="hidden lg:flex justify-center">
			<p class="text-center text-sm leading-snug text-(--admin-text-body) xl:text-base font-medium">
				{setup_heading_subtitle_before()}
				<SiteName {siteName} highlight="CMS" />
				{setup_heading_subtitle_after()}
			</p>
		</div>

		<!-- Right: Action Buttons Group (Desktop only) -->
		<div class="hidden items-center justify-end gap-1.5 sm:gap-2 lg:flex">
			<!-- Desktop Controls (Copied from above for clean grid layout) -->
			<div class="language-selector relative text-(--admin-text-body)">
				<SystemTooltip title={applayout_systemlanguage?.() || 'Change system language'}>
					<Dropdown position="bottom-end" closeOnSelect={false} class="p-0! w-64">
						{#snippet trigger()}
							<Button
								variant="outline"
								type="button"
								class="h-10 rounded px-3 gap-1 text-(--admin-text-body)"
							>
								<span class="text-sm font-bold">{getLanguageName(currentLanguageTag)}</span>
								<iconify-icon
									icon="mdi:chevron-down"
									class="ms-1 h-4 w-4 transition-transform"
								></iconify-icon>
							</Button>
						{/snippet}
						<div
							class="border-b border-(--admin-border-default) bg-(--admin-bg-sidebar) px-3 py-2 text-center text-[10px] font-bold uppercase tracking-widest text-tertiary-500 dark:text-primary-500 -mx-2"
						>
							{applayout_systemlanguage()}
						</div>
						<div class="custom-scrollbar max-h-64 overflow-y-auto">
							{#each filteredLanguages as lang (lang)}
								<Button
									variant="transparent"
									type="button"
									onclick={() => selectLanguage(lang)}
									class="flex w-full! items-center justify-between! px-3! py-2! h-auto! text-start rounded hover:bg-(--admin-border-subtle) transition-colors font-normal!"
								>
									<span class="text-sm font-medium">{getLanguageName(lang)}</span>
									<span class="text-xs font-bold text-tertiary-500 dark:text-primary-500">
										{lang.toUpperCase()}
									</span>
								</Button>
							{/each}
						</div>
					</Dropdown>
				</SystemTooltip>
			</div>

			<SystemTooltip title={applayout_accessibility_help()}>
				<Button
					variant="outline"
					type="button"
					onclick={async () => {
						const { default: AccessibilityHelp } = await loadAccessibilityHelp();
						modalState.trigger(AccessibilityHelp);
					}}
					aria-label={applayout_accessibility_help()}
					class="h-10 w-10 rounded text-(--admin-text-body)"
				>
					<iconify-icon icon="mdi:accessibility" width="20"></iconify-icon>
				</Button>
			</SystemTooltip>

			<ThemeToggle
				showTooltip={true}
				tooltipPlacement="bottom"
				iconSize={20}
				buttonClass="h-10 w-10"
			/>
		</div>
	</div>

	<!-- Row 2: Description (Mobile only) -->
	<div class="mt-2 lg:hidden">
		<p class="text-center text-xs leading-snug text-(--admin-text-body) sm:text-base">
			{setup_heading_subtitle_before()}
			<SiteName {siteName} highlight="CMS" />
			{setup_heading_subtitle_after()}
		</p>
	</div>
</div>
