<!--
@file src/widgets/custom/seo/input.svelte
@description SEO Widget Input Component.
Handles meta tags, social previews, and schema markup with multi-language support and SEO analysis.
-->

<script lang="ts">
	import { logger } from '@utils/logger';
	import { page } from '$app/state';
	import { publicEnv } from '@src/stores/global-settings.svelte.ts';
	import {
		common_advanced,
		common_basic,
		common_social,
		seo_input_get_license,
		seo_input_locked_body,
		seo_input_locked_title,
		seo_input_main_keyword,
		seo_input_og_description_placeholder,
		seo_input_og_heading,
		seo_input_og_title_placeholder,
		seo_input_page_description,
		seo_input_page_title,
		seo_input_purchase_license,
		seo_input_robots_placeholder,
		seo_input_schema_aria,
		seo_input_schema_heading,
		seo_input_schema_hint,
		seo_input_slug_placeholder,
		seo_input_trial_active,
		seo_input_trial_body,
		seo_input_twitter_card_heading,
		seo_input_twitter_description_placeholder,
		seo_input_twitter_title_placeholder
	} from '@src/paraglide/messages';
	import type { Locale } from '@src/paraglide/runtime';
	// Stores & Props
	import { locale } from '@src/stores/locale-store.svelte';
	import { onMount } from 'svelte';

	// Lucide Icons

	import { attachTokenTarget } from '@src/services/token/token-target';
	import type { SeoWidgetData } from '.';
	import Tabs from '@components/ui/tabs';
	import SeoAnalysisPanel from './components/seo-analysis-panel.svelte';
	import AnalysisModal from './components/analysis-modal.svelte';
	import SeoField from './components/seo-field.svelte';
	// Components
	import SeoPreview from './components/seo-preview.svelte';
	import SocialPreview from './components/social-preview.svelte';
	import CwvPanel from './components/cwv-panel.svelte';
	// Logic
	import { analyzeSeo } from './seo-analyzer';
	import { collections } from '@src/stores/collection-store.svelte';

	interface Props {
		field: any;
		validationError?: string | null;
		value?: SeoWidgetData;
	}

	let { field, value = $bindable(), validationError: _validationError }: Props = $props();

	// --- State ---
	let activeTab = $state<'basic' | 'social' | 'advanced'>('basic');
	let seoPreviewMobile = $state(false);
	let analysisResults: any = $state(null);
	let showAnalysisModal = $state(false); // Modal overlay for detailed analysis report
	let isAnalyzing = $state(false);

	// License State
	let licenseStatus = $state<{
		active: boolean;
		daysRemaining: number | null;
		hasLicense: boolean;
	}>({
		active: true,
		daysRemaining: null,
		hasLicense: false
	});
	let isCheckingLicense = $state(true);

	const createDefaultSeoData = (): SeoWidgetData => ({
		title: '',
		description: '',
		focusKeyword: '',
		robotsMeta: 'index, follow',
		canonicalUrl: '',
		ogTitle: '',
		ogDescription: '',
		ogImage: '',
		twitterCard: 'summary_large_image',
		twitterTitle: '',
		twitterDescription: '',
		twitterImage: '',
		schemaMarkup: ''
	});

	// Multi-language handling: fields.svelte already slices translated fields by active language
	let availableLanguages = $state<string[]>([]);
	const lang = $derived((locale.contentLanguage || 'en') as Locale);
	const langData = $derived<SeoWidgetData>(
		value && typeof value === 'object' ? value : createDefaultSeoData()
	);

	// Optimized features lookup
	const enabledFeatures = $derived(new Set((field as any).defaults?.features || []));
	const hasFeature = (f: string) => enabledFeatures.has(f);

	// Pre-compute translation percentages from the full multi-language field map when available
	const translationStats = $derived.by(() => {
		if (availableLanguages.length === 0) return {};
		const activeEntry = collections.activeValue as Record<string, unknown> | null;
		const rawFieldVal = field?.db_fieldName ? activeEntry?.[field.db_fieldName] : undefined;
		const allLangs =
			rawFieldVal && typeof rawFieldVal === 'object'
				? (rawFieldVal as Record<string, SeoWidgetData | undefined>)
				: undefined;
		const stats: Record<string, number> = {};
		const fields: Array<keyof SeoWidgetData> = [
			'title',
			'description',
			'focusKeyword',
			'ogTitle',
			'ogDescription',
			'twitterTitle',
			'twitterDescription',
			'schemaMarkup'
		];

		for (const f of fields) {
			const populated = availableLanguages.filter((l) => {
				const slice = l === lang ? langData : allLangs?.[l];
				return Boolean(slice?.[f]?.trim());
			}).length;
			stats[f] = Math.round((populated / availableLanguages.length) * 100);
		}
		return stats;
	});

	// --- Lifecycle ---
	onMount(() => {
		// Initialize single-language value structure if missing (never nest under value[lang])
		if (!value || typeof value !== 'object') {
			value = createDefaultSeoData();
		}

		// Get available languages from config/store if possible
		if (publicEnv.AVAILABLE_CONTENT_LANGUAGES) {
			availableLanguages = [
				publicEnv.DEFAULT_CONTENT_LANGUAGE || 'en',
				...publicEnv.AVAILABLE_CONTENT_LANGUAGES
			];
		} else {
			availableLanguages = ['en'];
		}

		// Fetch License Status with abort-on-unmount
		const controller = new AbortController();
		fetch('/api/system/license-status?type=widget&id=seo', { signal: controller.signal })
			.then((res) => res.json())
			.then((data) => {
				if (!controller.signal.aborted) licenseStatus = data;
			})
			.catch((err) => {
				if (!controller.signal.aborted) logger.error('Failed to check SEO license status:', err);
			})
			.finally(() => {
				if (!controller.signal.aborted) isCheckingLicense = false;
			});

		return () => controller.abort();
	});

	// --- Analysis Trigger Optimization ---
	// Only run analysis when relevant fields change to improve performance
	$effect(() => {
		if (!langData) {
			return;
		}

		// Create dependency on relevant fields only
		void langData.title;
		void langData.description;
		void langData.focusKeyword;
		void langData.canonicalUrl;
		void langData.robotsMeta;

		// Debounce slightly to avoid rapid updates
		const timeout = setTimeout(() => {
			runAnalysis();
		}, 300);

		return () => clearTimeout(timeout);
	});

	// --- Actions ---

	async function runAnalysis() {
		if (!langData) return;
		isAnalyzing = true;

		const activeValue = collections.activeValue as any;
		const contentBody = String(activeValue?.content || activeValue?.body || '');

		try {
			analysisResults = await analyzeSeo(langData, contentBody);
		} catch (e) {
			logger.error('SEO Analysis failed', e);
		} finally {
			isAnalyzing = false;
		}
	}

	// --- Actions ---
	const updateField = (fieldName: keyof SeoWidgetData, newVal: string) => {
		const current = value && typeof value === 'object' ? value : createDefaultSeoData();
		value = { ...current, [fieldName]: newVal };
	};

	const isTranslated = $derived(!!field.translated);
	const placeholder = '{"@context": "https://schema.org", "@type": "Article", ...}';
</script>

<div class="space-y-4 relative">
	{#if !isCheckingLicense}
		{#if !licenseStatus.hasLicense && licenseStatus.active && licenseStatus.daysRemaining !== null}
			<div
				class="alert bg-warning-500/10 text-warning-600 dark:text-warning-400 flex items-center justify-between p-3 sm:p-4 rounded border border-warning-500/30"
			>
				<div class="flex items-center gap-2">
					<iconify-icon icon="mdi:clock-alert-outline" width="24"></iconify-icon>
					<span>
						<strong>{seo_input_trial_active()}</strong>{' '}
						{seo_input_trial_body({ days: licenseStatus.daysRemaining })}
					</span>
				</div>
				<a
					href="https://marketplace.sveltycms.com"
					target="_blank"
					rel="noopener noreferrer"
					class="preset-filled-warning-500 rounded text-sm px-3 py-1 font-medium shadow-xs"
				>
					{seo_input_get_license()}
				</a>
			</div>
		{/if}
	{/if}
	<!-- Top Area: Preview (75%) & Analysis (25%) -->
	<div class="grid grid-cols-1 md:grid-cols-4 gap-3 items-stretch border-t border-surface-500 pt-3">
		<!-- Left: Preview (Main) -->
		<div class="md:col-span-3 space-y-3">
			<SeoPreview
				title={langData?.title || ''}
				description={langData?.description || ''}
				hostUrl={`${page.url.origin || publicEnv.HOST_PROD}/${langData?.canonicalUrl || ''}`}
				bind:SeoPreviewToggle={seoPreviewMobile}
			/>
		</div>

		<!-- Right: Analysis Panel (compact with modal trigger) -->
		<div class="md:col-span-1">
			<SeoAnalysisPanel
				analysisResult={analysisResults}
				{isAnalyzing}
				onOpenModal={() => (showAnalysisModal = true)}
				content={
					typeof (collections.activeValue as any)?.content === 'string'
						? (collections.activeValue as any).content
						: typeof (collections.activeValue as any)?.body === 'string'
							? (collections.activeValue as any).body
							: ''
				}
				currentId={String(collections.activeValue?._id || '')}
				collectionId={String(collections.active?._id || '')}
			/>
		</div>
	</div>

	<!-- Modal for detailed SEO analysis -->
	<AnalysisModal bind:show={showAnalysisModal} analysisResult={analysisResults} />

	<!-- Bottom Area: Tabs & Inputs -->
	<div
		class="card p-2.5 sm:p-4 bg-white/50 dark:bg-surface-900/50 backdrop-blur-sm relative overflow-hidden rounded border border-(--admin-border-default)"
	>
		<Tabs bind:value={activeTab} class="w-full">
			<Tabs.List class="mb-4">
				<Tabs.Trigger value="basic">{common_basic()}</Tabs.Trigger>
				<Tabs.Trigger value="social">{common_social()}</Tabs.Trigger>
				<Tabs.Trigger value="advanced">{common_advanced()}</Tabs.Trigger>
			</Tabs.List>

			{#if !isCheckingLicense && !licenseStatus.active && activeTab !== 'basic'}
				<div
					class="card p-4 sm:p-6 my-2 text-center border border-error-500/30 bg-error-500/10 dark:bg-error-900/20 rounded"
				>
					<iconify-icon
						icon="mdi:lock-outline"
						width="40"
						class="text-error-500 mb-3"
					></iconify-icon>
					<h3 class="h3 font-bold mb-2">{seo_input_locked_title()}</h3>
					<p class="mb-4 text-sm">
						{seo_input_locked_body()}
					</p>
					<div class="flex flex-col gap-2 sm:flex-row">
						<a
							href="/config/extensions"
							class="preset-filled-primary-500 w-full text-center py-2 px-4 rounded font-medium shadow-xs"
						>
							Activate License
						</a>
						<a
							href="https://marketplace.sveltycms.com"
							target="_blank"
							rel="noopener noreferrer"
							class="preset-filled-error-500 w-full text-center py-2 px-4 rounded font-medium shadow-xs"
						>
							{seo_input_purchase_license()}
						</a>
					</div>
				</div>
			{/if}

			{#if langData}
				<Tabs.Content value="basic" class="mt-4 space-y-4">
					<SeoField
						id="seo-title"
						label="Title"
						value={langData.title}
						{field}
						{lang}
						translated={isTranslated}
						translationPct={translationStats.title || 0}
						onUpdate={(v: string) => updateField('title', v)}
						maxLength={60}
						optimalMin={50}
						optimalMax={60}
						placeholder={seo_input_page_title()}
					/>

					<SeoField
						id="seo-description"
						label="Description"
						type="textarea"
						value={langData.description}
						{field}
						{lang}
						translated={isTranslated}
						translationPct={translationStats.description || 0}
						onUpdate={(v: string) => updateField('description', v)}
						maxLength={160}
						optimalMin={150}
						optimalMax={160}
						placeholder={seo_input_page_description()}
					/>

					<SeoField
						id="seo-focusKeyword"
						label="Focus Keyword"
						value={langData.focusKeyword}
						{field}
						{lang}
						translated={isTranslated}
						translationPct={translationStats.focusKeyword || 0}
						onUpdate={(v: string) => updateField('focusKeyword', v)}
						placeholder={seo_input_main_keyword()}
					>
						<!-- Example of using slot for extra icon if needed -->
					</SeoField>
				</Tabs.Content>

				{#if hasFeature('social')}
					<Tabs.Content value="social" class="mt-4 space-y-4">
						<div class="grid grid-cols-1 lg:grid-cols-2 gap-6">
							<div class="space-y-4">
								<h3 class="h3 font-bold">{seo_input_og_heading()}</h3>

								<SeoField
									id="seo-ogTitle"
									label="OG Title"
									value={langData.ogTitle || ''}
									{field}
									{lang}
									translated={isTranslated}
									translationPct={translationStats.ogTitle || 0}
									onUpdate={(v: string) => updateField('ogTitle', v)}
									placeholder={seo_input_og_title_placeholder()}
								/>

								<SeoField
									id="seo-ogDescription"
									label="OG Description"
									type="textarea"
									value={langData.ogDescription || ''}
									{field}
									{lang}
									translated={isTranslated}
									translationPct={translationStats.ogDescription || 0}
									onUpdate={(v: string) => updateField('ogDescription', v)}
									placeholder={seo_input_og_description_placeholder()}
								/>
							</div>

							<div class="space-y-4">
								<h3 class="h3 font-bold">{seo_input_twitter_card_heading()}</h3>

								<SeoField
									id="seo-twitterTitle"
									label="Twitter Title"
									value={langData.twitterTitle || ''}
									{field}
									{lang}
									translated={isTranslated}
									translationPct={translationStats.twitterTitle || 0}
									onUpdate={(v: string) => updateField('twitterTitle', v)}
									placeholder={seo_input_twitter_title_placeholder()}
								/>

								<SeoField
									id="seo-twitterDescription"
									label="Twitter Description"
									type="textarea"
									value={langData.twitterDescription || ''}
									{field}
									{lang}
									translated={isTranslated}
									translationPct={translationStats.twitterDescription || 0}
									onUpdate={(v: string) => updateField('twitterDescription', v)}
									placeholder={seo_input_twitter_description_placeholder()}
								/>
							</div>
						</div>

						<div class="mt-6 pt-4 border-t border-surface-500/30">
							<SocialPreview
								ogTitle={langData.ogTitle || langData.title}
								ogDescription={langData.ogDescription || langData.description}
								twitterTitle={langData.twitterTitle || langData.title}
								twitterDescription={langData.twitterDescription || langData.description}
								hostUrl={publicEnv.HOST_PROD}
							/>
						</div>
					</Tabs.Content>
				{/if}

				{#if hasFeature('advanced')}
					<Tabs.Content value="advanced" class="mt-4 space-y-4">
						<SeoField
							id="seo-robotsMeta"
							label="Robots Meta"
							value={langData.robotsMeta || ''}
							{field}
							{lang}
							translated={isTranslated}
							translationPct={translationStats.robotsMeta || 0}
							onUpdate={(v: string) => updateField('robotsMeta', v)}
							placeholder={seo_input_robots_placeholder()}
						>
							{#snippet icon()}
								<iconify-icon icon="mdi:robot-happy-outline" width="24"></iconify-icon>
							{/snippet}
						</SeoField>

						<SeoField
							id="seo-canonicalUrl"
							label="Canonical URL"
							value={langData.canonicalUrl || ''}
							{field}
							{lang}
							translated={isTranslated}
							translationPct={translationStats.canonicalUrl || 0}
							onUpdate={(v: string) => updateField('canonicalUrl', v)}
							placeholder={seo_input_slug_placeholder()}
						>
							{#snippet icon()}
								<iconify-icon icon="mdi:link-variant" width="24"></iconify-icon>
							{/snippet}
						</SeoField>

						<!-- Page experience readout (display-only; measured via the PageSpeed Insights API) -->
						<CwvPanel url={langData.canonicalUrl || ''} />

						<!-- Schema Markup (Textarea) -->
						<div class="space-y-2">
							<div class="flex items-center justify-between mb-1">
								<div class="flex items-center gap-2">
									<label for="seo-schemaMarkup" class="font-bold text-sm">
										{seo_input_schema_heading()}
									</label>
									<iconify-icon icon="mdi:code-json" width="24"></iconify-icon>
								</div>
								{#if isTranslated}
									<div class="flex items-center gap-1 text-xs">
										<iconify-icon icon="bi:translate" width="24"></iconify-icon>
										<span class="font-medium text-tertiary-500 dark:text-primary-500">
											{lang.toUpperCase()}
										</span>
										<span class="font-medium text-surface-400 dark:text-surface-400">
											({translationStats.schemaMarkup || 0}%)
										</span>
									</div>
								{/if}
							</div>
							<div class="relative">
								<textarea
									aria-label={seo_input_schema_aria()}
									id="seo-schemaMarkup"
									class="textarea font-mono text-xs"
									rows="10"
									{placeholder}
									value={langData.schemaMarkup || ''}
									oninput={(e) =>
										updateField('schemaMarkup', (e.currentTarget as HTMLTextAreaElement).value)
									}
									{@attach attachTokenTarget(() => ({
										name: field.db_fieldName,
										label: field.label,
										collection: field.collection
									}))}
								></textarea>
							</div>
							<p class="text-xs text-surface-400 dark:text-surface-400">
								{seo_input_schema_hint()}
							</p>
						</div>
					</Tabs.Content>
				{/if}
			{/if}
		</Tabs>
	</div>
</div>
