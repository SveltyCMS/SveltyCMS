<!--
  @file src/plugins/smart-importer/ui/migration-wizard.svelte
  @component
  **Smart AI-Driven Migration Pro — Visual Step Wizard**

  Five-step guided migration flow:
  1. Upload & Detect → Auto-detect format, AI field analysis
  2. Visual Mapping → TransformationTree with drag source→target fields
  3. Dry Run → Validate without writing
  4. Import → Streaming SSE progress per collection
  5. Review & Rollback → Summary with rollback capability

  ### Features:
  - multi-step wizard with step indicators
  - drag-drop file upload with auto-detection (36+ formats)
  - visual field mapping tree (confidence-coded)
  - SSE real-time progress streaming
  - dry-run validation before import
  - transaction rollback
-->
<script lang="ts">
	import { toast } from '@src/stores/toast.svelte';
	import { logger } from '@utils/logger';
	import { SseFrameBuffer, parseSseData } from '@utils/sse-client';
	import { clientJsonHeaders } from '@utils/security/client-csrf';
	import { formatNumber, formatTime } from '@utils/format-date';
	import { fade, slide } from 'svelte/transition';
	import AdminCard from '@components/admin-card.svelte';
	import AdminPageShell from '@components/admin-page-shell.svelte';
	import SystemTooltip from '@components/system/system-tooltip.svelte';
	import HelpIcon from '@components/ui/help-icon.svelte';
	import Button from '@components/ui/button.svelte';
	import Input from '@components/ui/input.svelte';
	import Checkbox from '@components/ui/checkbox.svelte';
	import Progress from '@components/ui/progress.svelte';
	import {
		inferTargetCollectionFromMigration,
		inferTargetCollectionsForContentTypes
	} from '@plugins/smart-importer/infer-collection';
	import {
		describeImportCompletion,
		postDetectAction,
		postDryRunAction,
		postRollbackAction
	} from '@plugins/smart-importer/ui/migration-form-actions';

	// ============================================================================
	// Props & State
	// ============================================================================

	let step = $state(1);
	let howItWorksOpen = $state(typeof window !== 'undefined' ? window.innerWidth >= 768 : true);
	let file = $state<File | null>(null);
	let isDragging = $state(false);
	let detectedFormat = $state('');
	let estimatedCount = $state(0);
	let dryRunReport = $state<{
		totalRows: number;
		acceptedRows: number;
		rejectedRows: number;
		errors: Array<{ row: number; reason: string }>;
	} | null>(null);
	let isProcessing = $state(false);
	let targetCollection = $state('');
	let contentTypeTargets = $state<Record<string, string>>({});

	// Field mappings (from AI analysis)
	let fieldMappings = $state<
		Array<{ source: string; target: string; confidence: number; type: string }>
	>([]);

	// Selection state
	let selectedContentTypes = $state<Set<string>>(new Set());
	let availableContentTypes = $state<string[]>([]);
	let contentTypeCounts = $state<Record<string, number>>({});
	let mediaCount = $state(0);
	let skippedCount = $state(0);
	// Mirror referenced attachments + featured images + embedded <img> (default on).
	let importMedia = $state(true);
	const importMediaDescription = $derived(
		mediaCount > 0
			? `${formatNumber(mediaCount)} attachment(s) and featured images referenced in this export will be downloaded into the media library.`
			: 'Download attachments, featured images, and embedded images into the media library.'
	);

	// Import progress (SSE)
	let importPhase = $state('');
	let importPercent = $state(0);
	let importCurrent = $state(0);
	let importTotal = $state(0);
	let importLog = $state<Array<{ time: string; level: string; message: string }>>([]);

	// Results
	let importResult = $state<any>(null);
	let transactionToken = $state('');
	const completionSummary = $derived(importResult ? describeImportCompletion(importResult) : null);
	const hasPageActions = $derived(step > 1 || Boolean(file));

	// Selection toggle state
	let selectAllContentTypes = $state(true);

	const formatLabels: Record<string, string> = {
		wordpress: 'WordPress (WXR XML)',
		drupal: 'Drupal (JSON:API / YAML / CSV)',
		strapi: 'Strapi (JSON)',
		directus: 'Directus (JSON)',
		sveltycms: 'SveltyCMS (JSON)',
		contentful: 'Contentful (JSON)',
		sanity: 'Sanity.io (NDJSON)',
		ghost: 'Ghost (JSON)',
		webflow: 'Webflow (CSV)',
		shopify: 'Shopify (JSON)',
		storyblok: 'Storyblok (JSON)',
		prismic: 'Prismic (JSON)',
		csv: 'CSV / Spreadsheet',
		unknown: 'Unknown'
	};

	// ============================================================================
	// Step Navigation
	// ============================================================================

	function goToStep(n: number) {
		if (n < 1 || n > 5) return;
		if (n === 2 && !file) return;
		if (n === 3 && fieldMappings.length === 0) return;
		step = n;
	}

	// ============================================================================
	// Step 1: File Upload & AI Analysis
	// ============================================================================

	function handleDragOver(e: DragEvent) {
		e.preventDefault();
		isDragging = true;
	}
	function handleDragLeave() {
		isDragging = false;
	}

	function handleDrop(e: DragEvent) {
		e.preventDefault();
		isDragging = false;
		const f = e.dataTransfer?.files?.[0];
		if (f) selectFile(f);
	}

	function handleFileInput(e: Event) {
		const input = e.target as HTMLInputElement;
		const f = input.files?.[0];
		if (f) selectFile(f);
	}

	async function selectFile(f: File) {
		file = f;
		importResult = null;
		step = 1;

		try {
			const formData = new FormData();
			formData.set('file', f);

			const data = await postDetectAction(formData);

			if (data.success) {
				detectedFormat = data.format || '';
				estimatedCount = data.estimatedCount || 0;
				fieldMappings = data.fieldMappings || [];
				availableContentTypes = data.contentTypes || [];
				selectedContentTypes = new Set(availableContentTypes);
				contentTypeCounts = data.contentTypeCounts || {};
				mediaCount = data.mediaCount || 0;
				skippedCount = data.skippedCount || 0;
				const detectedTargets =
					data.contentTypeTargets && Object.keys(data.contentTypeTargets).length > 0
						? { ...data.contentTypeTargets }
						: inferTargetCollectionsForContentTypes({
								format: detectedFormat,
								contentTypes: availableContentTypes
							});
				contentTypeTargets = detectedTargets;
				const firstType = availableContentTypes.find((ct) => selectedContentTypes.has(ct));
				if (data.suggestedTargetCollection) {
					targetCollection = data.suggestedTargetCollection;
				} else {
					targetCollection =
						(firstType && detectedTargets[firstType]) ||
						inferTargetCollectionFromMigration({
							format: detectedFormat,
							contentTypes: availableContentTypes
						});
				}
				logger.info(`Migration: detected "${detectedFormat}" with ${estimatedCount} items`);
			} else {
				toast.error(data.error || 'Format detection failed');
			}
		} catch (err) {
			toast.error('Failed to analyze file');
		}
	}

	function clearFile() {
		file = null;
		detectedFormat = '';
		estimatedCount = 0;
		availableContentTypes = [];
		selectedContentTypes = new Set();
		contentTypeCounts = {};
		contentTypeTargets = {};
		mediaCount = 0;
		skippedCount = 0;
		step = 1;
		fieldMappings = [];
	}

	function ensureTargetsForSelectedTypes() {
		const missing = availableContentTypes.filter(
			(ct) => selectedContentTypes.has(ct) && !contentTypeTargets[ct]?.trim()
		);
		if (missing.length === 0) return;
		const inferred = inferTargetCollectionsForContentTypes({
			format: detectedFormat,
			contentTypes: missing
		});
		contentTypeTargets = { ...contentTypeTargets, ...inferred };
	}

	function syncTargetCollectionFromSelection() {
		const selected = [...selectedContentTypes];
		if (!detectedFormat || selected.length === 0) return;
		const first = selected[0];
		targetCollection =
			contentTypeTargets[first]?.trim() ||
			inferTargetCollectionFromMigration({
				format: detectedFormat,
				contentTypes: availableContentTypes,
				selectedContentTypes: selected
			});
	}

	function updateContentTypeTarget(type: string, value: string) {
		contentTypeTargets = { ...contentTypeTargets, [type]: value };
		const firstSelected = [...selectedContentTypes][0] ?? availableContentTypes[0];
		if (type === firstSelected) targetCollection = value;
	}

	function buildContentTypeTargetsPayload(): Record<string, string> {
		const selected = availableContentTypes.filter((ct) => selectedContentTypes.has(ct));
		if (availableContentTypes.length <= 1) {
			const only = selected[0] ?? availableContentTypes[0];
			const value = targetCollection.trim();
			return only && value ? { [only]: value } : {};
		}
		const targets: Record<string, string> = {};
		for (const ct of selected) {
			const value = contentTypeTargets[ct]?.trim();
			if (value) targets[ct] = value;
		}
		return targets;
	}

	function toggleContentType(type: string) {
		const next = new Set(selectedContentTypes);
		if (next.has(type)) next.delete(type);
		else next.add(type);
		selectedContentTypes = next;
		selectAllContentTypes = next.size === availableContentTypes.length;
		ensureTargetsForSelectedTypes();
		syncTargetCollectionFromSelection();
	}

	function toggleAllContentTypes() {
		if (selectAllContentTypes) {
			selectedContentTypes = new Set();
			selectAllContentTypes = false;
		} else {
			selectedContentTypes = new Set(availableContentTypes);
			selectAllContentTypes = true;
		}
		ensureTargetsForSelectedTypes();
		syncTargetCollectionFromSelection();
	}

	// ============================================================================
	// Step 2: Visual Mapping (delegates to TransformationTree)
	// ============================================================================

	function updateMapping(source: string, target: string) {
		fieldMappings = fieldMappings.map((m) => (m.source === source ? { ...m, target } : m));
	}

	function getConfidenceColor(conf: number): string {
		if (conf >= 80) return 'text-tertiary-500 dark:text-primary-500';
		if (conf >= 50) return 'text-warning-500';
		return 'text-error-500';
	}

	// ============================================================================
	// Step 3: Dry Run
	// ============================================================================

	async function runDryRun() {
		if (!file) return;
		isProcessing = true;
		try {
			const formData = new FormData();
			formData.set('file', file);
			formData.set('format', detectedFormat);
			formData.set('targetCollection', targetCollection);
			formData.set('contentTypes', JSON.stringify([...selectedContentTypes]));
			formData.set('contentTypeTargets', JSON.stringify(buildContentTypeTargetsPayload()));
			formData.set('mappings', JSON.stringify(fieldMappings));

			const data = await postDryRunAction(formData);

			if (data.success) {
				const items = typeof data.estimatedItems === 'number' ? data.estimatedItems : undefined;
				if (typeof items === 'number') estimatedCount = items;
				const report = data.importReport as typeof dryRunReport;
				dryRunReport = report && typeof report === 'object' ? report : null;
				if (dryRunReport && dryRunReport.rejectedRows > 0) {
					toast.warning(
						`Dry run: ${formatNumber(items ?? 0)} valid, ${formatNumber(dryRunReport.rejectedRows)} malformed row(s) skipped`
					);
				} else {
					toast.success(`Dry run: ${items} items would be imported`);
				}
				goToStep(4);
			} else {
				toast.error(data.error || 'Validation failed');
			}
		} catch (err) {
			toast.error('Dry run failed');
		} finally {
			isProcessing = false;
		}
	}

	// ============================================================================
	// Step 4: Import with SSE Progress
	// ============================================================================

	async function startImport() {
		if (!file) return;
		isProcessing = true;
		importLog = [];
		importPercent = 0;
		importPhase = 'Starting...';

		try {
			const formData = new FormData();
			formData.set('file', file);
			formData.set('format', detectedFormat);
			formData.set('targetCollection', targetCollection);
			formData.set('contentTypes', JSON.stringify([...selectedContentTypes]));
			formData.set('contentTypeTargets', JSON.stringify(buildContentTypeTargetsPayload()));
			formData.set('mappings', JSON.stringify(fieldMappings));
			formData.set('importMedia', importMedia ? 'true' : 'false');

			addLog('info', 'Starting import (SSE stream)...');

			const response = await fetch('/api/migration/import', {
				method: 'POST',
				headers: { 'X-CSRF-Token': clientJsonHeaders()['X-CSRF-Token'] || '' },
				body: formData
			});
			if (!response.ok) {
				const errText = await response.text();
				addLog('error', errText || `HTTP ${response.status}`);
				toast.error(errText || 'Import failed');
				return;
			}

			const reader = response.body?.getReader();
			if (!reader) throw new Error('No response stream');

			const decoder = new TextDecoder();
			// Per-stream buffer: a frame split across chunks is reassembled before it is
			// parsed, and comment frames (keep-alive) are dropped instead of parsed.
			const frames = new SseFrameBuffer();

			while (true) {
				const { done, value } = await reader.read();
				if (done) break;

				for (const frame of frames.push(decoder.decode(value, { stream: true }))) {
					const parsed = parseSseData(frame.data);
					if (!parsed.ok) continue;

					const payload = parsed.value as any;

					if (payload.type === 'progress') {
						importPhase = payload.phase || 'processing';
						importCurrent = payload.current ?? importCurrent;
						importTotal = payload.total ?? importTotal;
						importPercent =
							payload.percent ?? (importTotal > 0 ? (importCurrent / importTotal) * 100 : 0);
					} else if (payload.type === 'complete') {
						importResult = payload;
						transactionToken = payload.transactionToken || '';
						importPercent = 100;
						importPhase = 'completed';
						estimatedCount = (payload.imported || 0) + (payload.failed || 0);
						if (payload.scaffold?.collectionId) {
							targetCollection = payload.scaffold.collectionId;
						}
						const summary = describeImportCompletion(payload);
						if (summary.failed > 0 || summary.mediaFailed > 0) {
							const mediaNote =
								summary.mediaFailed > 0 ? `, ${summary.mediaFailed} media failed` : '';
							addLog(
								'error',
								`${summary.heading}: ${payload.imported || 0} imported, ${summary.failed} failed${mediaNote}`
							);
							const issueCount = summary.failed + summary.mediaFailed;
							toast.warning(
								`Import finished with ${issueCount} issue${issueCount === 1 ? '' : 's'}`
							);
						} else {
							addLog('success', `Import complete: ${payload.imported || 0} imported, 0 failed`);
							toast.success(`Import complete! ${payload.imported || 0} items imported`);
						}
						goToStep(5);
					} else if (payload.type === 'error') {
						addLog('error', payload.error || 'Import failed');
						toast.error(payload.error || 'Import failed');
					}
				}
			}
		} catch (err: any) {
			addLog('error', `Error: ${err.message}`);
			toast.error('Import failed');
		} finally {
			isProcessing = false;
		}
	}

	function addLog(level: string, message: string) {
		importLog = [...importLog, { time: formatTime(new Date()), level, message }];
	}

	// ============================================================================
	// Step 5: Rollback
	// ============================================================================

	async function rollbackMigration() {
		if (!transactionToken) return;
		try {
			const formData = new FormData();
			formData.set('transactionToken', transactionToken);

			const data = await postRollbackAction(formData);

			if (data.success) {
				toast.success('Migration rolled back successfully');
				importResult = null;
				transactionToken = '';
				step = 2; // Go back to mapping
			} else {
				toast.error(data.message || data.error || 'Rollback failed');
			}
		} catch (err) {
			toast.error('Rollback failed');
		}
	}

	// ============================================================================
	// Helpers
	// ============================================================================

	function formatFileSize(bytes: number): string {
		if (bytes < 1024) return `${bytes} B`;
		if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
		return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	}

	const confidenceLabels: Record<string, string> = {
		wordpress: 'mdi:wordpress',
		drupal: 'mdi:drupal',
		strapi: 'mdi:headless-cms',
		directus: 'mdi:rabbit',
		sveltycms: 'mdi:database-outline',
		contentful: 'mdi:file-document-outline',
		sanity: 'mdi:file-document-outline',
		ghost: 'mdi:ghost',
		webflow: 'mdi:web',
		shopify: 'mdi:shopping',
		storyblok: 'mdi:view-dashboard',
		prismic: 'mdi:file-code',
		csv: 'mdi:table-large',
		unknown: 'mdi:help-circle-outline'
	};
</script>

{#snippet helpTrigger(text: string, label: string)}
	<!-- Name the trigger "Help: …" so it never duplicates the field's own accessible name.
	     `tabindex={0}` makes the `?` itself the keyboard stop (the wrapper is skipped
	     once the tooltip has a focusable child). -->
	<SystemTooltip title={text}>
		<HelpIcon ariaLabel={`Help: ${label}`} tabindex={0} />
	</SystemTooltip>
{/snippet}

{#snippet targetCollectionLabel()}
	<span class="inline-flex items-center gap-1.5">
		Target Collection
		{@render helpTrigger(
			'The destination collection. Keep the suggested slug or type an existing collection. A new collection is scaffolded from the mapped fields when it does not exist.',
			'Target Collection'
		)}
	</span>
{/snippet}

{#snippet stepActions()}
	{#if step === 1}
		{#if file}
			<Button variant="primary" onclick={() => goToStep(2)} disabled={fieldMappings.length === 0}>
				Next: Map Fields →
			</Button>
		{/if}
	{:else if step === 2}
		<Button variant="outline" onclick={() => goToStep(1)}>← Back</Button>
		<Button variant="primary" onclick={() => goToStep(3)} disabled={fieldMappings.length === 0}>
			Next: Validate →
		</Button>
	{:else if step === 3}
		<Button variant="outline" onclick={() => goToStep(2)}>← Back to Mapping</Button>
		<Button variant="primary" onclick={runDryRun} disabled={isProcessing}>
			{isProcessing ? 'Validating...' : 'Run Dry Run'}
		</Button>
	{:else if step === 4}
		{#if !importResult}
			<Button variant="outline" onclick={() => goToStep(3)}>← Back</Button>
			<Button variant="primary" onclick={startImport} disabled={isProcessing}>
				{isProcessing ? 'Importing...' : 'Start Import'}
			</Button>
		{:else}
			<Button variant="primary" onclick={() => goToStep(5)}>View Results →</Button>
		{/if}
	{:else if step === 5}
		<Button variant="outline" onclick={() => goToStep(2)}>← Adjust & Re-import</Button>
		<Button
			variant="primary"
			onclick={() => {
				file = null;
				step = 1;
				importResult = null;
				transactionToken = '';
			}}
		>
			Start New Migration
		</Button>
		{#if transactionToken}
			<Button variant="error" onclick={rollbackMigration}>↩ Rollback This Migration</Button>
		{/if}
	{/if}
{/snippet}

{#snippet pageActions()}
	{#if hasPageActions}
		<div class="hidden items-center gap-2 lg:flex">
			{@render stepActions()}
		</div>
	{/if}
{/snippet}

<AdminPageShell
	title="Smart AI-Driven Migration Pro"
	icon="mdi:database-import-outline"
	showBackButton={true}
	backUrl="/config"
	fullHeight={true}
	flushContent={true}
	titleCompact={true}
	actions={hasPageActions ? pageActions : undefined}
>
	<div class="flex min-h-0 flex-1 flex-col gap-2 -mt-1 sm:mt-0">
		<div class="shrink-0 space-y-2">
			<!-- First-run orientation: collapsed on mobile so the upload/wizard is immediately visible. -->
			<details
				class="group rounded border border-tertiary-500/30 bg-tertiary-500/10 dark:border-primary-500/30 dark:bg-primary-500/10"
				bind:open={howItWorksOpen}
				data-testid="migration-how-it-works"
			>
				<summary
					class="flex cursor-pointer list-none items-center gap-2 p-2.5 sm:p-4 text-xs sm:text-sm font-semibold text-(--admin-text-body) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--admin-focus-ring)"
				>
					<iconify-icon
						icon="mdi:lightbulb-on-outline"
						width="18"
						class="shrink-0 text-tertiary-500 dark:text-primary-500"
					></iconify-icon>
					How migration works
					<iconify-icon
						icon="mdi:chevron-down"
						width="18"
						class="ms-auto shrink-0 opacity-60 transition-transform group-open:rotate-180"
					></iconify-icon>
				</summary>
				<div
					class="space-y-3 border-t border-tertiary-500/30 px-3 pb-3 pt-3 sm:px-4 sm:pb-4 sm:pt-4 dark:border-primary-500/30"
				>
					<p class="text-xs sm:text-sm text-(--admin-text-body)">
						Upload one export file from your current CMS. The wizard detects the platform, proposes
						a field mapping, validates without writing, then imports with live progress. Your source
						file is never modified, and nothing is written before step 4.
					</p>
					<ol class="grid gap-2 text-xs sm:grid-cols-5">
						{#each
							[
								{
									title: 'Upload',
									text: 'Pick one export file; the format is detected automatically.'
								},
								{ title: 'Map fields', text: 'Review the suggested source → target fields.' },
								{ title: 'Validate', text: 'Dry-run every row without writing.' },
								{ title: 'Import', text: 'Write the drafts with live progress.' },
								{ title: 'Review', text: 'Check the result and roll back if needed.' }
							] as item, index (item.title)
						}
							<li class="rounded border border-tertiary-500/30 bg-(--admin-bg-card) p-2">
								<span class="block font-semibold text-(--admin-text-body)">
									{index + 1}. {item.title}
								</span>
								<span class="mt-0.5 block text-(--admin-text-muted)">{item.text}</span>
							</li>
						{/each}
					</ol>
					<div class="space-y-1 text-xs text-(--admin-text-muted)">
						<p>
							<strong class="text-(--admin-text-body)">Standard export formats:</strong> WordPress
							(WXR export via Tools → Export), Strapi, Directus, Contentful (JSON exports), Shopify
							(product CSV), and generic CSV or TSV files with a header row are supported for data
							portability.
						</p>
						<p>
							<strong class="text-(--admin-text-body)">Large file?</strong> Browser uploads are
							capped by the server request limit (15 MB minimum). For bigger exports use the CLI:
							<code class="rounded bg-surface-500/10 px-1 py-0.5 font-mono">
								bun run migrate import --file=export.csv --format=csv --collection=posts
							</code>
						</p>
					</div>
				</div>
			</details>

			<!-- Step Indicators -->
			<div
				class="flex flex-wrap items-center justify-center gap-1.5 sm:gap-2 text-sm"
				aria-label="Migration wizard steps"
			>
				{#each ['Upload', 'Map Fields', 'Validate', 'Import', 'Review'] as label, i (i)}
					{const s = $derived(i + 1)}
					<button
						onclick={() => goToStep(s)}
						disabled={s > step + 1 || (s === 2 && !file) || (s >= 3 && fieldMappings.length === 0)}
						class="flex items-center gap-1.5 px-2.5 py-1 sm:px-3 sm:py-1.5 rounded-full transition-all text-xs font-medium
              {step === s
							? 'bg-tertiary-500 text-white dark:bg-primary-500 dark:text-surface-950'
							: step > s
								? 'bg-tertiary-500/20 text-tertiary-600 dark:bg-primary-500/20 dark:text-primary-500 cursor-pointer'
								: 'bg-surface-500/10 text-surface-400 dark:bg-surface-800 dark:text-surface-600'}"
						aria-label="Step {s}: {label}"
						aria-current={step === s ? 'step' : undefined}
					>
						<span
							class="flex h-4 w-4 sm:h-5 sm:w-5 items-center justify-center rounded-full text-[10px] font-bold
              {step > s
								? 'bg-tertiary-500 text-white dark:bg-primary-500 dark:text-surface-950'
								: step === s
									? 'bg-white/20'
									: 'bg-surface-300 dark:bg-surface-700'}"
						>
							{step > s ? '✓' : s}
						</span>
						{label}
					</button>
					{#if i < 4}
						<span class="hidden sm:inline text-surface-300 dark:text-surface-600">→</span>
					{/if}
				{/each}
			</div>
		</div>

		<div
			class="flex min-h-0 flex-1 flex-col {step === 2
				? 'overflow-hidden'
				: 'overflow-y-auto pb-4 pe-0.5'}"
		>
			<AdminCard
				class="flex flex-col border border-surface-500/30 bg-white p-3.5 sm:p-6 shadow-xs dark:border-surface-500/40 dark:bg-surface-900/20 {step ===
				2
					? 'min-h-0 flex-1'
					: 'min-h-full'}"
			>
				<div class="flex flex-1 flex-col {step === 2 ? 'min-h-0' : ''}">
					<!-- ================================================================ -->
					<!-- STEP 1: Upload & Detect -->
					<!-- ================================================================ -->
					{#if step === 1}
						{#if !file}
							<!-- Drop Zone -->
							<div
								class="relative flex min-h-64 flex-1 flex-col items-center justify-center rounded border-2 border-dashed p-10 text-center transition-all duration-200 cursor-pointer {isDragging
									? 'border-tertiary-500 dark:border-primary-500 bg-tertiary-500/10 scale-[1.02]'
									: 'border-surface-500/30 dark:border-surface-600 hover:border-surface-500'}"
								ondragover={handleDragOver}
								ondragleave={handleDragLeave}
								ondrop={handleDrop}
								role="button"
								tabindex="0"
								aria-label="Drop your CMS export file here or click to browse"
								onkeydown={(e) => {
									if ((e.target as HTMLElement)?.closest("[aria-label^='Help:']")) return;
									if (e.key === 'Enter' || e.key === ' ') {
										e.preventDefault();
										document.getElementById('migration-file-input')?.click();
									}
								}}
								onclick={(e) => {
									if ((e.target as HTMLElement)?.closest("[aria-label^='Help:']")) return;
									document.getElementById('migration-file-input')?.click();
								}}
							>
								<div class="flex flex-col items-center gap-4" in:fade={{ duration: 300 }}>
									<div
										class="flex h-16 w-16 items-center justify-center rounded-full bg-surface-500/10 dark:bg-surface-800"
									>
										<iconify-icon
											icon="mdi:file-upload-outline"
											width="32"
											class="text-tertiary-500 dark:text-primary-500"
											aria-hidden="true"
										></iconify-icon>
									</div>
									<div>
										<p class="font-medium text-surface-600 dark:text-surface-400">
											Drop your CMS export file here
										</p>
										<p
											class="mt-1 inline-flex flex-wrap items-center justify-center gap-1.5 text-sm text-surface-500"
										>
											<span>36+ platforms: WXR, JSON, YAML, CSV, TSV, NDJSON</span>
											{@render helpTrigger(
												'Format and field mapping are detected from the file. A generic CSV maps its header row and keeps unknown columns as their own fields.',
												'Supported files'
											)}
										</p>
									</div>
									<Button variant="primary" size="md" aria-label="Browse files">
										Browse Files
									</Button>
								</div>
								<input
									id="migration-file-input"
									type="file"
									accept=".xml,.wxr,.json,.yaml,.yml,.csv,.tsv,.ndjson"
									class="hidden"
									onchange={handleFileInput}
									aria-label="Select a CMS export file to import"
								/>
							</div>
						{:else}
							<!-- File Detected -->
							<div
								class="rounded border border-surface-500/30 bg-surface-500/10 p-6 dark:border-surface-500/40 dark:bg-surface-800/50"
								in:slide={{ duration: 300 }}
							>
								<div class="flex items-start justify-between">
									<div class="flex items-center gap-4">
										<div
											class="flex h-14 w-14 items-center justify-center rounded bg-tertiary-500/10 dark:bg-primary-500/10"
										>
											<iconify-icon
												icon={confidenceLabels[detectedFormat] || 'mdi:file-outline'}
												width="28"
												class="text-tertiary-600 dark:text-primary-500"
												aria-hidden="true"
											></iconify-icon>
										</div>
										<div>
											<h3 class="text-lg font-semibold text-surface-900 dark:text-white">
												{file.name}
											</h3>
											<p class="text-sm text-surface-500">{formatFileSize(file.size)}</p>
											{#if detectedFormat !== 'unknown'}
												<span
													class="mt-2 inline-flex items-center gap-1 rounded-full bg-tertiary-500/10 px-2.5 py-1 text-xs font-medium text-tertiary-600 dark:bg-primary-500/10 dark:text-primary-500"
												>
													<iconify-icon
														icon="mdi:check-circle"
														width="14"
														aria-hidden="true"
													></iconify-icon>
													{formatLabels[detectedFormat] || detectedFormat}
												</span>
												{#if estimatedCount > 0}
													<span class="ms-2 text-xs text-surface-500">
														~{formatNumber(estimatedCount)} entries
													</span>
												{/if}
											{/if}
										</div>
									</div>
									<Button
										variant="transparent"
										type="button"
										rounded
										onclick={clearFile}
										class="size-9 shrink-0 p-0! min-w-0 text-(--admin-text-muted) hover:bg-surface-500/10 hover:text-(--admin-text-body)"
										aria-label="Remove file"
										data-testid="migration-file-remove"
									>
										<iconify-icon icon="mdi:close" width="20" aria-hidden="true"></iconify-icon>
									</Button>
								</div>

								<!-- Large-file guidance: the API body guard rejects anything above the
						     hardware-derived limit, so name the CLI path before a failed upload. -->
								{#if file.size > 15 * 1024 * 1024}
									<p
										class="mt-4 flex items-start gap-2 rounded border border-warning-500/30 bg-warning-500/10 p-3 text-xs text-warning-500"
										data-testid="migration-large-file-hint"
									>
										<iconify-icon
											icon="mdi:alert-outline"
											width="16"
											class="mt-0.5 shrink-0"
										></iconify-icon>
										<span>
											This file may exceed the browser upload limit (15 MB minimum). If detection
											fails, use the CLI:
											<code class="font-mono">
												bun run migrate import --file={file.name} --format=csv --collection={targetCollection ||
													'imported_data'}
											</code>.
										</span>
									</p>
								{/if}

								<!-- Content Type Selection -->
								{#if availableContentTypes.length > 1}
									<div class="mt-5 border-t border-surface-500/30 pt-4 dark:border-surface-500/40">
										<div class="flex items-center justify-between mb-2">
											<h4
												class="flex items-center gap-1.5 text-sm font-semibold text-surface-600 dark:text-surface-400"
											>
												Content Types Found
												{@render helpTrigger(
													'Only the selected content types are imported. Deselect a type to skip it without changing the source file.',
													'Content types'
												)}
											</h4>
											<button
												aria-label="Toggle all content types"
												onclick={toggleAllContentTypes}
												class="text-xs text-tertiary-500 hover:underline"
											>
												{selectAllContentTypes ? 'Deselect All' : 'Select All'}
											</button>
										</div>
										<div class="flex flex-wrap gap-2">
											{#each availableContentTypes as ct (ct)}
												<button
													onclick={() => toggleContentType(ct)}
													class="px-3 py-1.5 rounded text-xs font-medium transition-all border
                        {selectedContentTypes.has(ct)
														? 'border-tertiary-500 bg-tertiary-500/10 text-tertiary-600 dark:border-primary-500 dark:bg-primary-500/10 dark:text-primary-500'
														: 'border-surface-500/30 bg-surface-500/10 text-surface-500 dark:border-surface-500/40 dark:bg-surface-800'}"
													aria-pressed={selectedContentTypes.has(ct)}
													aria-label="Toggle {ct}"
												>
													{ct}{#if contentTypeCounts[ct] !== undefined}
														<span class="opacity-70">({formatNumber(contentTypeCounts[ct])})</span>
													{/if}
												</button>
											{/each}
										</div>
										{#if mediaCount > 0 || skippedCount > 0}
											<p
												class="mt-2 text-xs text-(--admin-text-muted)"
												data-testid="migration-skipped-items"
											>
												{[
													mediaCount > 0
														? `${formatNumber(mediaCount)} attachment${mediaCount === 1 ? '' : 's'} handled as media, not content`
														: '',
													skippedCount > 0
														? `${formatNumber(skippedCount)} navigation item${skippedCount === 1 ? '' : 's'} skipped`
														: ''
												]
													.filter(Boolean)
													.join(' · ')}
											</p>
										{/if}
									</div>
								{/if}

								<!-- Target Collection -->
								<div class="mt-4 space-y-3">
									{#if availableContentTypes.length > 1}
										<h4
											class="flex items-center gap-1.5 text-sm font-semibold text-surface-600 dark:text-surface-400"
										>
											Target Collections
											{@render helpTrigger(
												'Each selected content type can import into its own collection. A collection is scaffolded from the mapped fields when it does not exist.',
												'Target Collections'
											)}
										</h4>
										{#each
											availableContentTypes.filter((ct) => selectedContentTypes.has(ct)) as ct (ct)
										}
											<Input
												label={`Target collection for ${ct}`}
												type="text"
												placeholder="Collection id (e.g. post, pages)"
												value={contentTypeTargets[ct] ?? ''}
												oninput={(e) =>
													updateContentTypeTarget(ct, (e.target as HTMLInputElement).value)
												}
											/>
										{/each}
									{:else}
										<Input
											label="Target Collection"
											labelSnippet={targetCollectionLabel}
											type="text"
											placeholder="Auto-detected from source content type (e.g. post, page)"
											bind:value={targetCollection}
										/>
									{/if}
								</div>

								{#if fieldMappings.length === 0}
									<p
										class="mt-4 text-xs text-(--admin-text-muted)"
										data-testid="migration-mapping-missing"
									>
										No fields detected yet. Check that the file has a header row, or use the CLI for
										large exports.
									</p>
								{/if}
							</div>
						{/if}

						<!-- ================================================================ -->
						<!-- STEP 2: Visual Field Mapping -->
						<!-- ================================================================ -->
					{:else if step === 2}
						<div class="flex min-h-0 flex-1 flex-col gap-4">
							<div
								class="flex shrink-0 flex-col gap-2 sm:flex-row sm:items-center sm:justify-between"
							>
								<div>
									<h3
										class="flex items-center gap-1.5 text-lg font-semibold text-surface-900 dark:text-white"
									>
										Field Mapping
										{@render helpTrigger(
											'Confidence is how sure the suggested mapping is. Green (≥80%) is usually safe; review yellow and red rows before importing. Unknown columns keep their own name instead of being dropped.',
											'Field mapping confidence'
										)}
									</h3>
									<p class="text-sm text-surface-500">
										{fieldMappings.length} fields detected — adjust targets below
									</p>
								</div>
								<div class="flex gap-2 text-xs">
									<span
										class="px-2 py-1 rounded bg-tertiary-500/10 text-tertiary-600 dark:bg-primary-500/10 dark:text-primary-500"
									>
										🟢 {fieldMappings.filter((m) => m.confidence >= 80).length} High
									</span>
									<span class="px-2 py-1 rounded bg-warning-500/10 text-warning-600">
										🟡
										{fieldMappings.filter((m) => m.confidence >= 50 && m.confidence < 80).length}
										Medium
									</span>
									<span class="px-2 py-1 rounded bg-error-500/10 text-error-600">
										🔴 {fieldMappings.filter((m) => m.confidence < 50).length} Low
									</span>
								</div>
							</div>

							<!-- Mapping Table -->
							<div
								class="min-h-0 flex-1 overflow-y-auto rounded border border-surface-500/30 dark:border-surface-500/40"
							>
								<table class="w-full text-sm" aria-label="Field mapping table">
									<thead class="sticky top-0 bg-(--admin-bg-overlay)">
										<tr>
											<th class="px-4 py-2 text-start text-xs font-medium text-surface-500 w-[40%]">
												Source Field
											</th>
											<th class="px-2 py-2 text-center text-xs font-medium text-surface-500 w-8">
												→
											</th>
											<th class="px-4 py-2 text-start text-xs font-medium text-surface-500 w-[40%]">
												Target Field
											</th>
											<th class="px-4 py-2 text-center text-xs font-medium text-surface-500">
												Confidence
											</th>
										</tr>
									</thead>
									<tbody class="divide-y divide-surface-100 dark:divide-surface-700">
										{#each fieldMappings as mapping (mapping.source)}
											<tr class="hover:bg-surface-500/10 dark:hover:bg-surface-800/50">
												<td
													class="px-4 py-2.5 font-mono text-xs text-surface-600 dark:text-surface-400"
												>
													{mapping.source}
												</td>
												<td class="px-2 py-2.5 text-center text-surface-400">→</td>
												<td class="px-4 py-2.5">
													<input
														aria-label="Source URL"
														type="text"
														value={mapping.target}
														oninput={(e) =>
															updateMapping(mapping.source, (e.target as HTMLInputElement).value)
														}
														class="w-full rounded border border-surface-500/30 bg-transparent px-2 py-1 font-mono text-xs text-surface-600 focus:border-tertiary-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-(--admin-focus-ring) dark:border-surface-600 dark:text-surface-400 dark:focus:border-primary-500"
													/>
												</td>
												<td class="px-4 py-2.5 text-center">
													<span
														class="inline-flex items-center gap-1 text-xs font-medium {getConfidenceColor(
															mapping.confidence
														)}"
													>
														{mapping.confidence}%
													</span>
												</td>
											</tr>
										{/each}
									</tbody>
								</table>
							</div>
						</div>

						<!-- ================================================================ -->
						<!-- STEP 3: Dry Run Validation -->
						<!-- ================================================================ -->
					{:else if step === 3}
						<div
							class="flex flex-1 flex-col items-center justify-center space-y-6 py-8 text-center"
						>
							<div
								class="flex h-20 w-20 items-center justify-center rounded-full bg-warning-500/10 mx-auto"
							>
								<iconify-icon
									icon="mdi:shield-check-outline"
									width="40"
									class="text-warning-500"
									aria-hidden="true"
								></iconify-icon>
							</div>
							<div>
								<h3
									class="flex items-center justify-center gap-1.5 text-xl font-semibold text-surface-900 dark:text-white"
								>
									Validate Before Import
									{@render helpTrigger(
										'A dry run parses and validates every row without writing to the database. It reports schema differences and rows that would be skipped, so you can fix the mapping first.',
										'Dry run'
									)}
								</h3>
								<p class="mt-2 text-sm text-surface-500 max-w-md mx-auto">
									Dry run validates {formatNumber(estimatedCount)} entries without writing to the
									database.
									{availableContentTypes.length > 0
										? ` Checking ${selectedContentTypes.size} content type(s).`
										: ''}
								</p>
								{#if dryRunReport && dryRunReport.rejectedRows > 0}
									<div
										class="mx-auto mt-3 max-w-2xl rounded border border-warning-500/30 bg-warning-500/10 p-3 text-start text-xs text-warning-500 dark:border-warning-500/40"
									>
										<p class="font-medium">
											{dryRunReport.rejectedRows} malformed row(s) will be skipped:
										</p>
										<ul class="mt-1 list-disc ps-5">
											{#each dryRunReport.errors.slice(0, 5) as error (error.row)}
												<li>Row {error.row}: {error.reason}</li>
											{/each}
										</ul>
									</div>
								{/if}
							</div>

							{#if isProcessing}
								<div class="flex justify-center py-4">
									<div
										class="h-6 w-6 animate-spin rounded-full border-2 border-tertiary-500 border-t-transparent"
									></div>
								</div>
							{/if}
						</div>

						<!-- ================================================================ -->
						<!-- STEP 4: Import with Progress -->
						<!-- ================================================================ -->
					{:else if step === 4}
						<div class="space-y-6">
							<div class="text-center">
								<h3
									class="flex items-center justify-center gap-1.5 text-xl font-semibold text-surface-900 dark:text-white"
								>
									{completionSummary ? completionSummary.heading : 'Ready to Import'}
									{@render helpTrigger(
										'Import keeps each entry\u2019s source status and streams progress. The source file stays unchanged; roll back the whole transaction when Pro rollback is available.',
										'Import and rollback'
									)}
								</h3>
								<p class="mt-1 text-sm text-surface-500">
									{formatNumber(estimatedCount)} entries → {targetCollection || 'detecting…'}
								</p>
								{#if completionSummary && completionSummary.failed > 0}
									<div
										class="mx-auto mt-3 max-w-2xl rounded border border-error-500/30 bg-error-500/10 p-3 text-start text-xs text-error-500 dark:border-error-500/40"
									>
										<p class="font-medium">
											{completionSummary.failed} entr{completionSummary.failed === 1 ? 'y' : 'ies'}
											could not be written:
										</p>
										<ul class="mt-1 list-disc ps-5">
											{#each completionSummary.reasons as reason (reason)}
												<li>{reason}</li>
											{/each}
										</ul>
									</div>
								{/if}
								{#if dryRunReport && dryRunReport.rejectedRows > 0}
									<div
										class="mx-auto mt-3 max-w-2xl rounded border border-warning-500/30 bg-warning-500/10 p-3 text-start text-xs text-warning-500 dark:border-warning-500/40"
									>
										<p class="font-medium">
											{dryRunReport.rejectedRows} malformed row(s) will be skipped:
										</p>
										<ul class="mt-1 list-disc ps-5">
											{#each dryRunReport.errors.slice(0, 5) as error (error.row)}
												<li>Row {error.row}: {error.reason}</li>
											{/each}
										</ul>
									</div>
								{/if}
							</div>

							{#if !importResult}
								<Checkbox
									bind:checked={importMedia}
									variant="card"
									label="Import media"
									description={importMediaDescription}
								/>
							{/if}

							<!-- Progress Bar -->
							<div class="space-y-2">
								<div class="flex items-center justify-between text-sm">
									<span class="text-surface-600 dark:text-surface-400 capitalize">
										{importPhase || 'Ready'}
									</span>
									<span class="font-mono text-surface-500">{Math.round(importPercent)}%</span>
								</div>
								<Progress value={importPercent} max={100} aria-label="Import progress" />
								{#if importCurrent > 0}
									<p class="text-xs text-surface-500">
										{formatNumber(importCurrent)} / {formatNumber(importTotal)}
									</p>
								{/if}
							</div>

							<!-- Log -->
							{#if importLog.length > 0}
								<div
									class="max-h-48 overflow-y-auto rounded border border-surface-500/30 bg-surface-500/10 p-3 font-mono text-xs dark:border-surface-500/40 dark:bg-surface-900/50"
								>
									{#each importLog as entry (entry.time + entry.message)}
										<div
											class="flex gap-2 {entry.level === 'error'
												? 'text-error-500'
												: entry.level === 'success'
													? 'text-tertiary-500'
													: 'text-surface-500'}"
										>
											<span class="shrink-0 text-surface-400">{entry.time}</span>
											<span>{entry.message}</span>
										</div>
									{/each}
								</div>
							{/if}
						</div>

						<!-- ================================================================ -->
						<!-- STEP 5: Review & Rollback -->
						<!-- ================================================================ -->
					{:else if step === 5}
						<div class="space-y-6">
							<div class="text-center">
								<div
									class="flex h-16 w-16 items-center justify-center rounded-full bg-tertiary-500/10 mx-auto mb-3"
								>
									<iconify-icon
										icon="mdi:check-all"
										width="32"
										class="text-tertiary-500 dark:text-primary-500"
										aria-hidden="true"
									></iconify-icon>
								</div>
								<h3 class="text-xl font-semibold text-surface-900 dark:text-white">
									{completionSummary?.heading ?? 'Migration Complete'}
								</h3>
								<p class="mt-1 text-sm text-surface-500">
									{completionSummary &&
									(completionSummary.failed > 0 || completionSummary.mediaFailed > 0)
										? 'Some entries or media could not be imported — review the reasons below.'
										: 'All entries imported with their source status'}
								</p>
							</div>

							<!-- Stats Grid -->
							<div class="grid grid-cols-3 gap-2 sm:gap-4">
								<div class="rounded bg-tertiary-500/10 p-4 text-center dark:bg-primary-500/10">
									<p class="text-2xl font-bold text-tertiary-600 dark:text-primary-500">
										{importResult?.imported || 0}
									</p>
									<p class="text-xs text-surface-500">Imported</p>
								</div>
								<div class="rounded bg-warning-500/10 p-4 text-center">
									<p class="text-2xl font-bold text-warning-600">{importResult?.failed || 0}</p>
									<p class="text-xs text-surface-500">Failed</p>
								</div>
								<div class="rounded bg-surface-500/10 p-4 text-center dark:bg-surface-800">
									<p class="text-2xl font-bold text-surface-600 dark:text-surface-400">
										{estimatedCount}
									</p>
									<p class="text-xs text-surface-500">Total</p>
								</div>
							</div>

							{#if
								completionSummary &&
								(completionSummary.failed > 0 || completionSummary.mediaFailed > 0)
							}
								<div
									class="rounded border border-error-500/30 bg-error-500/10 p-4 text-sm text-error-500 dark:border-error-500/40"
								>
									<p class="font-medium">Reasons</p>
									<ul class="mt-1 list-disc ps-5 text-xs">
										{#each completionSummary.reasons as reason (reason)}
											<li>{reason}</li>
										{/each}
									</ul>
								</div>
							{/if}

							<!-- Transaction Info -->
							{#if transactionToken}
								<div
									class="rounded border border-surface-500/30 bg-surface-500/10 p-4 dark:border-surface-500/40 dark:bg-surface-800/50"
								>
									<p class="text-xs font-mono text-surface-500">Transaction: {transactionToken}</p>
									<p class="mt-1 text-xs text-surface-500">
										Imported entries keep the status from the source export. Review them before
										publishing.
									</p>
								</div>
							{/if}
						</div>
					{/if}
				</div>
			</AdminCard>
		</div>

		{#if hasPageActions}
			<div
				class="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-surface-500/30 bg-(--admin-bg-page) px-1 pb-[max(0.5rem,env(safe-area-inset-bottom))] pt-2 dark:border-surface-500/40 lg:hidden"
				data-testid="migration-actions-footer"
			>
				{@render stepActions()}
			</div>
		{/if}
	</div>
</AdminPageShell>
