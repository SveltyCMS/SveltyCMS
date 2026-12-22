<!--
@file src/widgets/custom/seo/components/seo-analysis-panel.svelte
@component
**SEO Analysis Panel**
Displays the overall score and a scrollable list of suggestions.
Designed to be used in a dashboard layout (e.g. side-by-side with preview).
-->

<script lang="ts">
	import { logger } from '@utils/logger';
	import Button from '@components/ui/button.svelte';
	import Loader from '@components/ui/loader.svelte';
	import {
		common_analysis,
		common_no_data,
		common_readability,
		seo_analysis_excellent,
		seo_analysis_fix,
		seo_analysis_good_start,
		seo_analysis_needs_work,
		seo_analysis_analyzing,
		seo_analysis_no_issues,
		seo_analysis_word_count,
		seo_analysis_min_read,
		seo_analysis_suggestions,
		seo_analysis_internal_linking,
		seo_analysis_find_suggestions,
		seo_analysis_searching,
		seo_analysis_copy_relative_url,
		seo_analysis_link_hint,
		seo_analysis_run_hint,
		seo_analysis_toggle_aria
	} from '@src/paraglide/messages';
	import { slide } from 'svelte/transition';
	import SystemTooltip from '@src/components/system/system-tooltip.svelte';
	import type { SeoAnalysisResult } from '../seo-types';
	import { getReadingEaseDescription } from '@src/utils/readability';
	import { clientJsonHeaders } from '@utils/security/client-csrf';
	interface Props {
		analysisResult: SeoAnalysisResult | null;
		content?: string;
		currentId?: string;
		collectionId?: string;
		class?: string;
		expanded?: boolean;
		isAnalyzing?: boolean;
		onOpenModal?: () => void;
	}

	let {
		analysisResult,
		content = '',
		currentId = '',
		collectionId = '',
		class: className = '',
		expanded = $bindable(false),
		isAnalyzing = false,
		onOpenModal
	}: Props = $props();

	let linkSuggestions = $state<Array<{ title: string; url: string; score: number }>>([]);
	let isFetchingLinks = $state(false);
	let abortController: AbortController | null = null;

	async function fetchLinkSuggestions() {
		if (!content) return;

		// Cancel any in-flight request
		if (abortController) {
			abortController.abort();
		}

		abortController = new AbortController();
		isFetchingLinks = true;

		try {
			const response = await fetch('/api/seo/link-suggestions', {
				method: 'POST',
				headers: clientJsonHeaders(),
				body: JSON.stringify({ content, currentId, collectionId }),
				signal: abortController.signal
			});

			if (!response.ok) throw new Error('Network response was not ok');

			const data = await response.json();
			linkSuggestions = data.suggestions || [];
		} catch (err: unknown) {
			if ((err as any).name === 'AbortError') {
				logger.debug('Fetch aborted');
			} else {
				logger.error('Failed to fetch link suggestions', err);
			}
		} finally {
			isFetchingLinks = false;
			abortController = null;
		}
	}
</script>

<div
	class="card bg-white/50 dark:bg-surface-900/50 backdrop-blur-sm border border-(--admin-border-default) rounded flex flex-col overflow-hidden {className} transition-all duration-300 {onOpenModal
		? 'h-full justify-center'
		: expanded
			? 'h-125'
			: 'h-16'}"
>
	<button
		type="button"
		class="flex flex-col items-center justify-center gap-2 w-full h-full p-3 bg-white dark:bg-surface-900 hover:bg-surface-200 dark:hover:bg-surface-800 transition-colors text-center rounded"
		onclick={() => {
			if (onOpenModal) {
				onOpenModal();
			} else {
				expanded = !expanded;
			}
		}}
		aria-label={onOpenModal ? 'Open detailed SEO analysis report' : seo_analysis_toggle_aria()}
		aria-expanded={onOpenModal ? undefined : expanded}
	>
		<div class="flex items-center justify-center gap-2 min-w-0">
			<iconify-icon
				icon="mdi:google-analytics"
				width="22"
				class="text-tertiary-500 dark:text-primary-500 shrink-0"
			></iconify-icon>
			<h3 class="h3 text-base! font-semibold truncate">{common_analysis()}</h3>
		</div>

		{#if analysisResult}
			<div class="flex items-center justify-center gap-2 shrink-0">
				<span
					class="font-bold text-sm whitespace-nowrap {analysisResult.score.overall >= 80
						? 'text-success-500'
						: analysisResult.score.overall >= 50
							? 'text-warning-500'
							: 'text-error-500'}"
				>
					{Number.isNaN(analysisResult.score.overall) ? '0' : analysisResult.score.overall}%
				</span>
				<span class="text-xs opacity-70 whitespace-nowrap">
					{#if analysisResult.score.overall >= 80}
						{seo_analysis_excellent()}
					{:else if analysisResult.score.overall >= 50}
						{seo_analysis_good_start()}
					{:else}
						{seo_analysis_needs_work()}
					{/if}
				</span>
				{#if onOpenModal}
					<iconify-icon icon="mdi:open-in-new" class="text-surface-400 shrink-0"></iconify-icon>
				{:else if expanded}
					<iconify-icon icon="mdi:chevron-up" class="text-surface-400 shrink-0"></iconify-icon>
				{:else}
					<iconify-icon icon="mdi:chevron-down" class="text-surface-400 shrink-0"></iconify-icon>
				{/if}
			</div>
		{:else}
			<div class="text-xs opacity-50">
				{#if isAnalyzing}
					{seo_analysis_analyzing()}
				{:else}
					{common_no_data()}
				{/if}
			</div>
		{/if}
	</button>

	{#if expanded}
		{#if isAnalyzing}
			<div class="flex-1 flex flex-col items-center justify-center text-surface-400 opacity-50 p-4">
				<Loader
					variant="circle"
					width="size-8"
					height="size-8"
					class="mb-2"
					ariaLabel={seo_analysis_analyzing()}
				/>
				<span class="text-xs">{seo_analysis_analyzing()}</span>
			</div>
		{:else if analysisResult}
			<!-- Metrics Summary -->
			<div class="grid grid-cols-2 gap-2 p-3 bg-surface-500/10 border-b border-surface-500/10">
				<div
					class="card p-2 bg-surface-500/10 dark:bg-surface-800/50 rounded-(--admin-radius-input)"
				>
					<div class="text-[10px] uppercase opacity-50 font-bold">{common_readability()}</div>
					<div class="text-sm font-bold">{analysisResult.readability.fleschKincaidScore}</div>
					<div class="text-[9px] opacity-70 leading-tight">
						{getReadingEaseDescription(analysisResult.readability.fleschKincaidScore)}
					</div>
				</div>
				<div
					class="card p-2 bg-surface-500/10 dark:bg-surface-800/50 rounded-(--admin-radius-input)"
				>
					<div class="text-[10px] uppercase opacity-50 font-bold">{seo_analysis_word_count()}</div>
					<div class="text-sm font-bold">{analysisResult.readability.wordCount}</div>
					<div class="text-[9px] opacity-70">
						~{analysisResult.readability.readingTime}
						{seo_analysis_min_read()}
					</div>
				</div>
			</div>

			<!-- Scrollable Suggestions -->
			<div class="flex-1 overflow-y-auto p-4 space-y-4 custom-scrollbar" transition:slide>
				<div>
					<h4 class="text-xs font-bold uppercase opacity-50 mb-2">{seo_analysis_suggestions()}</h4>
					<div class="space-y-2">
						{#if analysisResult.suggestions.length > 0}
							{#each analysisResult.suggestions as suggestion (suggestion.id)}
								{const suggestionIcon = $derived(
									suggestion.type === 'error'
										? 'mdi:alert-circle'
										: suggestion.type === 'warning'
											? 'mdi:alert'
											: 'mdi:information'
								)}
								<div
									class="card border-s-4 p-3 rounded-(--admin-radius-input) {suggestion.type ===
									'error'
										? 'border-error-500 bg-error-500/10'
										: suggestion.type === 'warning'
											? 'border-warning-500 bg-warning-500/10'
											: 'border-tertiary-500 dark:border-primary-500 bg-tertiary-500/10 dark:bg-primary-500/10'}"
								>
									<div class="flex items-start gap-2">
										<div class="mt-0.5 shrink-0">
											<iconify-icon
												icon={suggestionIcon}
												width="16"
												class={
													suggestion.type === 'error'
														? 'text-error-500'
														: suggestion.type === 'warning'
															? 'text-warning-500'
															: 'text-tertiary-500 dark:text-primary-500'
												}
											></iconify-icon>
										</div>
										<div class="flex-1 min-w-0">
											<SystemTooltip title={suggestion.title}>
												<div class="font-bold text-sm truncate dark:text-surface-50">
													{suggestion.title}
												</div>
											</SystemTooltip>
											<SystemTooltip title={suggestion.description}>
												<p class="text-xs opacity-80 line-clamp-2 dark:text-surface-400">
													{suggestion.description}
												</p>
											</SystemTooltip>
											{#if suggestion.fix}
												<div
													class="mt-1.5 text-[10px] font-mono bg-surface-500/10 dark:bg-surface-700 p-1.5 rounded-(--admin-radius-input) opacity-80"
												>
													<strong>{seo_analysis_fix()}</strong>
													{suggestion.fix}
												</div>
											{/if}
										</div>
									</div>
								</div>
							{/each}
						{:else}
							<div
								class="flex items-center gap-2 rounded-(--admin-radius-card) border border-success-500/30 bg-success-500/50 p-3 text-success-600 dark:border-success-500/40 dark:bg-success-900/20 dark:text-success-400"
							>
								<iconify-icon icon="mdi:check-circle" class="text-xl"></iconify-icon>
								<span class="text-sm">{seo_analysis_no_issues()}</span>
							</div>
						{/if}
					</div>
				</div>

				<!-- Internal Link Suggestions -->
				<div class="pt-2 border-t border-surface-500/10">
					<div class="flex items-center justify-between mb-2">
						<h4 class="text-xs font-bold uppercase opacity-50">
							{seo_analysis_internal_linking()}
						</h4>
						<Button
							variant="primary"
							onclick={fetchLinkSuggestions}
							disabled={isFetchingLinks}
							size="sm"
							class="py-0.5 px-2 text-[10px]"
						>
							{isFetchingLinks ? seo_analysis_searching() : seo_analysis_find_suggestions()}
						</Button>
					</div>

					{#if linkSuggestions.length > 0}
						<div class="space-y-2">
							{#each linkSuggestions as link (link.url)}
								<div
									class="card p-2 bg-(--admin-bg-chip) text-(--admin-text-body) text-xs flex items-center justify-between gap-2 group"
								>
									<div class="truncate flex-1">
										<div class="font-bold truncate">{link.title}</div>
										<div class="opacity-50 text-[10px] truncate">{link.url}</div>
									</div>
									<Button
										variant="ghost"
										size="sm"
										class="p-1 opacity-0 group-hover:opacity-100 transition-opacity"
										title={seo_analysis_copy_relative_url()}
										aria-label={seo_analysis_copy_relative_url()}
										onclick={() => {
											navigator.clipboard.writeText(link.url);
										}}
									>
										<iconify-icon icon="mdi:content-copy" width="14"></iconify-icon>
									</Button>
								</div>
							{/each}
						</div>
					{:else if !isFetchingLinks}
						<p class="text-[10px] opacity-40 italic text-center py-2">
							{seo_analysis_link_hint()}
						</p>
					{/if}
				</div>
			</div>
		{:else}
			<div class="flex-1 flex flex-col items-center justify-center text-surface-400 opacity-50 p-4">
				<span class="text-xs">{seo_analysis_run_hint()}</span>
			</div>
		{/if}
	{/if}
</div>

<style>
	.custom-scrollbar::-webkit-scrollbar {
		width: 6px;
	}
	.custom-scrollbar::-webkit-scrollbar-track {
		background: transparent;
	}
	.custom-scrollbar::-webkit-scrollbar-thumb {
		background-color: var(--color-surface-400, rgba(156, 163, 175, 0.5));
		border-radius: 20px;
	}
</style>
