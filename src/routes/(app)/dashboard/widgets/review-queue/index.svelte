<!-- copy:ignore-file -->
<!--
@file src/routes/(app)/dashboard/widgets/review-queue/index.svelte
@component
**Review Queue Widget — Workflow entries waiting for your review**

### Props
- `label` (string): Widget label (default: 'Review Queue')
- `theme` ('light' | 'dark'): Active theme mode
- `icon` (string): Iconify icon identifier (default: 'mdi:clipboard-check-outline')
- `widgetId` (string | undefined): Unique tile instance id
- `size` (WidgetSize): Controls layout — h:1 compact chip bar, h:2+ scrollable review list
- `onSizeChange` ((newSize: WidgetSize) => void): Resize callback
- `onRemove` (() => void): Remove tile callback

### Features:
- Fetches `/api/workflows?queue=mine` through sandboxed `BaseWidget`
- Displays pending count badge, entry title, collection name, and current workflow state pill
- Direct `<a href={item.editUrl}>` links to open and review each entry
- Accessible empty state and adaptive compact (h:1) / rich (h:2+) layouts
-->
<script lang="ts" module>
	export const widgetMeta = {
		name: 'Review Queue',
		icon: 'mdi:clipboard-check-outline',
		description: 'Content entries waiting for your workflow review',
		defaultSize: { w: 1, h: 2 }
	};
</script>

<script lang="ts">
	import type { WidgetSize } from '@src/content/types';
	import BaseWidget from '../../base-widget.svelte';
	import Badge from '@components/ui/badge.svelte';
	import { contentLanguage } from '@src/stores/locale-store.svelte';

	interface ReviewQueueItem {
		id?: string;
		entryId?: string;
		collectionId?: string;
		collectionName?: string;
		collection?: string;
		title?: string | Record<string, unknown>;
		entryTitle?: string;
		currentState?: string;
		stateLabel?: string;
		currentStateLabel?: string;
		stateColor?: string;
		editUrl?: string;
	}

	interface Props {
		label?: string;
		theme?: 'light' | 'dark';
		icon?: string;
		widgetId?: string;
		size?: WidgetSize;
		onSizeChange?: (newSize: WidgetSize) => void;
		onRemove?: () => void;
	}

	const {
		label = 'Review Queue',
		theme = 'light',
		icon = 'mdi:clipboard-check-outline',
		widgetId = undefined,
		size = { w: 1, h: 2 },
		onSizeChange = () => {},
		onRemove = () => {}
	}: Props = $props();

	const isCompact = $derived(size.h === 1);
	const HEX_COLOR_RE = /^#[0-9a-fA-F]{3,8}$/;

	function isRecord(value: unknown): value is Record<string, unknown> {
		return typeof value === 'object' && value !== null && !Array.isArray(value);
	}

	function extractQueueItems(payload: unknown): ReviewQueueItem[] {
		if (Array.isArray(payload)) return payload as ReviewQueueItem[];
		if (!isRecord(payload)) return [];
		if (Array.isArray(payload.data)) return payload.data as ReviewQueueItem[];
		if (isRecord(payload.data) && Array.isArray(payload.data.items)) {
			return payload.data.items as ReviewQueueItem[];
		}
		if (Array.isArray(payload.items)) return payload.items as ReviewQueueItem[];
		return [];
	}

	function resolveTitle(item: ReviewQueueItem, lang: string): string {
		const raw = item.title ?? item.entryTitle;
		if (typeof raw === 'string' && raw.trim()) return raw.trim();
		if (isRecord(raw)) {
			const localized = raw[lang] ?? raw.en;
			if (typeof localized === 'string' && localized.trim()) return localized.trim();
			const first = Object.values(raw).find((val) => typeof val === 'string' && val.trim());
			if (typeof first === 'string') return first.trim();
		}
		return item.entryId || item.id || 'Untitled entry';
	}

	function resolveCollection(item: ReviewQueueItem): string {
		return item.collectionName || item.collection || item.collectionId || 'Collection';
	}

	function resolveStateLabel(item: ReviewQueueItem): string {
		return item.stateLabel || item.currentStateLabel || item.currentState || 'In Review';
	}

	function resolveEditUrl(item: ReviewQueueItem, lang: string): string {
		if (typeof item.editUrl === 'string' && item.editUrl.startsWith('/')) {
			return item.editUrl;
		}
		const col = encodeURIComponent(item.collectionId || item.collection || '');
		const id = encodeURIComponent(item.entryId || item.id || '');
		return `/${lang || 'en'}/collection/${col}?edit=${id}`;
	}

	function safeStateColor(color?: string): string | null {
		return typeof color === 'string' && HEX_COLOR_RE.test(color) ? color : null;
	}
</script>

<BaseWidget
	{label}
	{theme}
	endpoint="/api/workflows?queue=mine"
	pollInterval={30000}
	{icon}
	{widgetId}
	{size}
	{onSizeChange}
	onCloseRequest={onRemove}
>
	{#snippet children({ data })}
		{const items = $derived(extractQueueItems(data))}

		{#if items.length === 0}
			<div class="flex h-full flex-col items-center justify-center py-6 text-center" role="status">
				<iconify-icon
					icon="mdi:clipboard-check-outline"
					width={32}
					class="mb-2 text-(--admin-text-muted) opacity-40"
					aria-hidden="true"
				></iconify-icon>
				<p class="text-sm font-medium text-(--admin-text-muted)">
					No entries waiting for your review
				</p>
			</div>
		{:else if isCompact}
			<div
				class="flex h-full items-center gap-2 overflow-hidden"
				role="region"
				aria-label="Review queue"
			>
				<Badge variant="primary" size="sm" class="shrink-0 tabular-nums">
					{items.length}
				</Badge>
				<div class="h-5 w-px shrink-0 bg-(--admin-bg-chip)"></div>
				<div class="flex flex-1 items-center gap-1.5 overflow-x-auto scrollbar-none">
					{#each items as item, idx (item.entryId || item.id || item.editUrl || idx)}
						{const href = $derived(resolveEditUrl(item, contentLanguage.value))}
						{const title = $derived(resolveTitle(item, contentLanguage.value))}
						{const stateLabel = $derived(resolveStateLabel(item))}
						{const dotColor = $derived(safeStateColor(item.stateColor))}
						<a
							{href}
							data-preload="hover"
							class="flex shrink-0 items-center gap-1.5 rounded-full border border-transparent bg-surface-500/10 px-2.5 py-1 text-xs transition-colors hover:border-surface-500/30 hover:bg-surface-500/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-tertiary-500 dark:hover:border-surface-500/40 dark:focus-visible:ring-primary-500"
							title={`${title} — ${stateLabel}`}
						>
							{#if dotColor}
								<span
									class="size-2 shrink-0 rounded-full"
									style="background-color: {dotColor}"
								></span>
							{:else}
								<span class="size-2 shrink-0 rounded-full bg-warning-500"></span>
							{/if}
							<span class="max-w-28 truncate font-medium text-(--admin-text-body)">{title}</span>
							<span class="text-[10px] text-(--admin-text-muted)">{stateLabel}</span>
						</a>
					{/each}
				</div>
			</div>
		{:else}
			<div
				class="flex h-full flex-col gap-2 overflow-hidden"
				role="region"
				aria-label="Review queue"
			>
				<div class="flex items-center justify-between gap-2 px-1">
					<span class="text-xs font-medium text-(--admin-text-muted)">
						{items.length === 1 ? '1 entry pending' : `${items.length} entries pending`}
					</span>
					<Badge variant="primary" size="sm" class="tabular-nums">
						{items.length}
					</Badge>
				</div>

				<div
					class="flex-1 space-y-1.5 overflow-y-auto pe-1 custom-scroll"
					role="list"
					aria-label="Entries waiting for your review"
				>
					{#each items as item, idx (item.entryId || item.id || item.editUrl || idx)}
						{const href = $derived(resolveEditUrl(item, contentLanguage.value))}
						{const title = $derived(resolveTitle(item, contentLanguage.value))}
						{const collection = $derived(resolveCollection(item))}
						{const stateLabel = $derived(resolveStateLabel(item))}
						{const dotColor = $derived(safeStateColor(item.stateColor))}
						<div role="listitem">
							<a
								{href}
								data-preload="hover"
								class="group flex items-center gap-2.5 rounded border border-transparent bg-surface-500/10 px-3 py-2 text-start transition-colors hover:border-surface-500/30 hover:bg-surface-500/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-tertiary-500 dark:hover:border-surface-500/40 dark:focus-visible:ring-primary-500"
							>
								<div class="min-w-0 flex-1">
									<div
										class="truncate text-sm font-medium text-(--admin-text-body) transition-colors group-hover:text-tertiary-500 dark:group-hover:text-primary-400"
									>
										{title}
									</div>
									<div class="mt-1 flex flex-wrap items-center gap-1.5 text-[11px]">
										<span
											class="rounded bg-(--admin-bg-chip) px-1.5 py-0.5 font-mono text-[10px] text-(--admin-text-muted)"
										>
											{collection}
										</span>
										<span
											class="inline-flex items-center gap-1 rounded-full border border-tertiary-500/30 bg-tertiary-500/10 px-2 py-0.5 text-[10px] font-medium text-tertiary-500 dark:border-primary-500/40 dark:bg-primary-900/20 dark:text-primary-400"
										>
											{#if dotColor}
												<span
													class="size-1.5 shrink-0 rounded-full"
													style="background-color: {dotColor}"
												></span>
											{:else}
												<span
													class="size-1.5 shrink-0 rounded-full bg-tertiary-500 dark:bg-primary-400"
												></span>
											{/if}
											{stateLabel}
										</span>
									</div>
								</div>

								<iconify-icon
									icon="mdi:chevron-right"
									width={18}
									class="shrink-0 text-(--admin-text-muted) transition-colors group-hover:text-tertiary-500 dark:group-hover:text-primary-400 rtl:-scale-x-100"
									aria-hidden="true"
								></iconify-icon>
							</a>
						</div>
					{/each}
				</div>
			</div>
		{/if}
	{/snippet}
</BaseWidget>

<style>
	.scrollbar-none {
		scrollbar-width: none;
	}
	.scrollbar-none::-webkit-scrollbar {
		display: none;
	}
	.custom-scroll::-webkit-scrollbar {
		width: 4px;
	}
	.custom-scroll::-webkit-scrollbar-track {
		background: transparent;
	}
	.custom-scroll::-webkit-scrollbar-thumb {
		background: rgba(156, 163, 175, 0.25);
		border-radius: 9999px;
	}
	.custom-scroll::-webkit-scrollbar-thumb:hover {
		background: rgba(156, 163, 175, 0.45);
	}
</style>
