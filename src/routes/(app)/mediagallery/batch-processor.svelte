<!--
@file src/routes/(app)/mediagallery/batch-processor.svelte
@component
**Batch image transformation panel (filter presets + uniform resize)**

### Props
- `selectedIds` (SvelteSet<string>): The gallery selection at the time the panel opens.
- `imageIds` (string[]): The selected rows that are images. Sharp only processes
  images, so non-image selections are counted and skipped before the request.
- `imageNames` (Record<string, string>): id → filename, used to name failed rows
  without exposing a database id.
- `onClose` (function): Dismisses the panel.

### Features:
- Filters (`vivid`, `bw`, `sepia`, `dramatic`) and a uniform width, matching
  `POST /api/media/batch-process` (`{ ids, operation, params }`).
- Image-only pre-flight: states how many selected assets will be skipped and
  disables the run button when the selection holds no images.
- Reports the server's per-asset outcome (`processed` / `failed`) and keeps the
  panel open with an accessible failure list when any asset failed.
- "Retry failed" re-sends only the failed ids; the panel closes only on full success.
- Refreshes gallery data after a run so dimensions/thumbnails re-render.
-->

<script lang="ts">
	import { toast } from '@src/stores/toast.svelte.ts';
	import { logger } from '@utils/logger';
	import { clientJsonHeaders } from '@utils/security/client-csrf';
	import { refreshAll } from '$app/navigation';
	import { adminSlide } from '@utils/admin-transitions';
	import type { SvelteSet } from 'svelte/reactivity';
	import AdminCard from '@components/admin-card.svelte';
	import Button from '@components/ui/button.svelte';
	import Input from '@components/ui/input.svelte';
	import Select from '@components/ui/select.svelte';
	import {
		button_close,
		mediagallery_batch_apply_filter,
		mediagallery_batch_configure,
		mediagallery_batch_engine,
		mediagallery_batch_failed_assets,
		mediagallery_batch_filter_preset,
		mediagallery_batch_processor,
		mediagallery_batch_resize,
		mediagallery_batch_resize_width,
		mediagallery_batch_retry_failed,
		mediagallery_batch_run,
		mediagallery_batch_select_action
	} from '@src/paraglide/messages';

	interface Props {
		selectedIds: SvelteSet<string>;
		imageIds: string[];
		/** id → filename so a failed row reads by name instead of a database id. */
		imageNames?: Record<string, string>;
		onClose: () => void;
	}

	let { selectedIds, imageIds, imageNames = {}, onClose }: Props = $props();

	interface BatchResultEntry {
		id: string;
		success: boolean;
		error?: string;
	}

	interface BatchFailure {
		id: string;
		error: string;
	}

	const imageCount = $derived(imageIds.length);
	const skippedCount = $derived(Math.max(0, selectedIds.size - imageCount));

	const widthInputId = $props.id();

	let operation = $state<'filter' | 'resize'>('filter');
	let filterPreset = $state('vivid');
	let width = $state(1200);
	let isProcessing = $state(false);
	let errorMessage = $state('');
	let failures = $state<BatchFailure[]>([]);

	const presetOptions = [
		{ value: 'vivid', label: 'Vivid' },
		{ value: 'bw', label: 'B&W' },
		{ value: 'sepia', label: 'Sepia' },
		{ value: 'dramatic', label: 'Dramatic' }
	];

	async function runBatch(idsOverride?: string[]) {
		const ids = idsOverride ?? [...imageIds];
		if (isProcessing || ids.length === 0) return;

		isProcessing = true;
		errorMessage = '';
		// A fresh attempt (including a retry) starts from a clean failure list.
		failures = [];

		try {
			const response = await fetch('/api/media/batch-process', {
				method: 'POST',
				headers: clientJsonHeaders(),
				body: JSON.stringify({
					ids,
					operation,
					params: operation === 'filter' ? { filterPreset } : { width: Number(width) }
				})
			});

			const payload = (await response.json().catch(() => null)) as {
				success?: boolean;
				message?: string;
				code?: string;
				data?: {
					processed?: number;
					failed?: number;
					results?: BatchResultEntry[];
				};
			} | null;

			if (!response.ok || !payload?.success) {
				errorMessage = payload?.message ?? `Batch processing failed (HTTP ${response.status}).`;
				toast.error(errorMessage);
				return;
			}

			const processed = payload.data?.processed ?? 0;
			const failed = payload.data?.failed ?? 0;
			const results = Array.isArray(payload.data?.results) ? payload.data.results : [];

			if (failed > 0) {
				const failedResults = results.filter((entry) => !entry.success);
				failures =
					failedResults.length > 0
						? failedResults.map((entry) => ({
								id: entry.id,
								error:
									typeof entry.error === 'string' && entry.error.trim()
										? entry.error.trim()
										: 'Processing failed'
							}))
						: ids.slice(0, failed).map((id) => ({ id, error: 'Processing failed' }));
				toast.warning(`Processed ${processed} of ${ids.length} assets — ${failed} failed.`);
			} else {
				failures = [];
				toast.success(`Processed ${processed} ${processed === 1 ? 'asset' : 'assets'}.`);
			}

			if (processed > 0) {
				await refreshAll();
			}
			// Partial failures leave the panel open so their retry stays reachable.
			if (failed === 0) onClose();
		} catch (err) {
			logger.error('Batch processing request failed', err);
			errorMessage = 'Batch processing encountered an error.';
			toast.error(errorMessage);
		} finally {
			isProcessing = false;
		}
	}

	async function retryFailed() {
		if (isProcessing) return;
		const ids = failures.map((failure) => failure.id);
		if (ids.length === 0) return;
		await runBatch(ids);
	}
</script>

<div class="pointer-events-none fixed inset-x-0 bottom-0 z-50 p-3 sm:p-4">
	<div in:adminSlide={{ distance: 48 }}>
		<AdminCard
			id="media-batch-processor"
			class="pointer-events-auto mx-auto w-full max-w-4xl border border-(--admin-border-default) p-4 shadow-2xl sm:p-6"
			data-testid="batch-processor"
		>
			<div class="mb-4 flex items-center justify-between gap-3 sm:mb-6">
				<div class="flex min-w-0 items-center gap-3">
					<div
						class="flex size-10 shrink-0 items-center justify-center rounded-full bg-tertiary-600 font-bold text-white dark:bg-primary-500 dark:text-surface-950"
						aria-hidden="true"
					>
						{imageCount}
					</div>
					<div class="min-w-0">
						<h3 class="truncate text-base font-bold sm:text-lg">
							{mediagallery_batch_processor()}
						</h3>
						<p
							class="truncate font-mono text-[10px] uppercase tracking-widest text-(--admin-text-muted)"
						>
							{mediagallery_batch_engine()}
						</p>
					</div>
				</div>
				<Button
					variant="surface"
					onclick={onClose}
					aria-label={button_close()}
					class="min-w-0 shrink-0 p-0!"
				>
					<iconify-icon icon="mdi:close" width="20"></iconify-icon>
				</Button>
			</div>

			<div class="grid grid-cols-1 gap-4 md:grid-cols-3 md:gap-6">
				<!-- Step 1: Operation -->
				<div class="space-y-2">
					<span
						class="block text-[10px] font-bold uppercase tracking-widest text-(--admin-text-muted)"
					>
						{mediagallery_batch_select_action()}
					</span>
					<div
						class="flex gap-2 md:flex-col"
						role="group"
						aria-label={mediagallery_batch_select_action()}
					>
						<Button
							variant={operation === 'filter' ? 'primary' : 'surface'}
							onclick={() => (operation = 'filter')}
							size="sm"
							aria-pressed={operation === 'filter'}
							class="flex-1 justify-start gap-2 md:flex-none"
							data-testid="batch-operation-filter"
						>
							<iconify-icon icon="mdi:auto-fix" width="18"></iconify-icon>
							{mediagallery_batch_apply_filter()}
						</Button>
						<Button
							variant={operation === 'resize' ? 'primary' : 'surface'}
							onclick={() => (operation = 'resize')}
							size="sm"
							aria-pressed={operation === 'resize'}
							class="flex-1 justify-start gap-2 md:flex-none"
							data-testid="batch-operation-resize"
						>
							<iconify-icon icon="mdi:resize" width="18"></iconify-icon>
							{mediagallery_batch_resize()}
						</Button>
					</div>
				</div>

				<!-- Step 2: Params -->
				<div class="space-y-2 md:border-x md:border-(--admin-border-default) md:px-6">
					<span
						class="block text-[10px] font-bold uppercase tracking-widest text-(--admin-text-muted)"
					>
						{mediagallery_batch_configure()}
					</span>
					{#if operation === 'filter'}
						<Select
							label={mediagallery_batch_filter_preset()}
							bind:value={filterPreset}
							options={presetOptions}
							size="sm"
							placeholder=""
							data_testid="batch-filter-preset"
						/>
					{:else}
						<Input
							id={widthInputId}
							type="number"
							min={32}
							max={4096}
							step={1}
							bind:value={width}
							label="Width (px)"
							aria-label={mediagallery_batch_resize_width()}
							data-testid="batch-width"
						/>
					{/if}
				</div>

				<!-- Step 3: Run -->
				<div class="flex flex-col justify-end gap-2">
					{#if skippedCount > 0}
						<p
							class="text-xs text-(--admin-text-muted)"
							role="note"
							data-testid="batch-skipped-note"
						>
							{skippedCount} non-image {skippedCount === 1 ? 'asset' : 'assets'} will be skipped.
						</p>
					{/if}
					{#if errorMessage}
						<p
							class="text-xs text-error-600 dark:text-error-400"
							role="alert"
							data-testid="batch-error"
						>
							{errorMessage}
						</p>
					{/if}
					<Button
						variant="primary"
						onclick={() => void runBatch()}
						disabled={isProcessing || imageCount === 0}
						aria-busy={isProcessing}
						class="w-full gap-2"
						data-testid="batch-run"
					>
						{#if !isProcessing}
							<iconify-icon icon="mdi:play-circle" width="20"></iconify-icon>
						{/if}
						{mediagallery_batch_run()}
						{imageCount}
						{imageCount === 1 ? 'image' : 'images'}
					</Button>
					{#if imageCount === 0}
						<p class="text-xs text-(--admin-text-muted)">Select at least one image.</p>
					{/if}
				</div>
			</div>

			{#if failures.length > 0}
				<div
					class="mt-4 rounded-md border border-error-500/30 bg-error-500/10 p-3 dark:bg-error-900/20"
					role="region"
					aria-label={mediagallery_batch_failed_assets()}
					aria-live="polite"
					data-testid="batch-failures"
				>
					<div class="mb-2 flex flex-wrap items-center justify-between gap-2">
						<p
							class="text-xs font-bold uppercase tracking-widest text-error-600 dark:text-error-400"
						>
							{failures.length}
							{failures.length === 1 ? 'asset failed' : 'assets failed'}
						</p>
						<Button
							variant="tertiary"
							size="sm"
							onclick={() => void retryFailed()}
							disabled={isProcessing}
							aria-busy={isProcessing}
							data-testid="batch-retry-failed"
						>
							{mediagallery_batch_retry_failed()}
						</Button>
					</div>
					<ul class="space-y-1">
						{#each failures as failure (failure.id)}
							<li class="text-xs" data-testid="batch-failure-row">
								<span class="font-medium text-(--admin-text-body)" dir="auto">
									{imageNames[failure.id] ?? failure.id}
								</span>
								<span class="text-(--admin-text-muted)"> — {failure.error}</span>
							</li>
						{/each}
					</ul>
				</div>
			{/if}
		</AdminCard>
	</div>
</div>
