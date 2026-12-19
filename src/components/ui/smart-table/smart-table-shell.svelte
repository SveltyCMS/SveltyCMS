<!--
@file src/components/ui/smart-table/smart-table-shell.svelte
@component
**Reusable Smart Table shell — toolbar, states, scroll body, pagination.**

Wraps domain tables (media, users, tokens, entry-list adapters) so chrome,
empty/loading, and pagination stay consistent.

### Props
- `loading` / `empty` — show skeleton or empty state instead of body
- `emptyTitle` / `emptyDescription` / `emptyIcon`
- Pagination bindables + callbacks (optional; hide with `showPagination={false}`)
- Snippets: `toolbar`, `children` (table markup), `emptyAction`

### Features:
- shared SMART_TABLE_* chrome
- WCAG live regions for empty/loading
- cms pagination variant by default
-->

<script lang="ts">
	import type { Snippet } from 'svelte';
	import Pagination from '@components/ui/table/pagination.svelte';
	import { cn } from '@utils/cn';
	import {
		SMART_TABLE_PAGINATION_BAR,
		SMART_TABLE_SCROLL,
		SMART_TABLE_SHELL,
		SMART_TABLE_STATE_BODY,
		SMART_TABLE_TOOLBAR
	} from './chrome';
	import SmartTableLoading from './smart-table-loading.svelte';

	let {
		loading = false,
		empty = false,
		emptyTitle = 'No results found',
		emptyDescription = 'Try adjusting your filters or search terms.',
		emptyIcon = 'mingcute:box-line',
		showPagination = true,
		/** When false, children manage their own scroll (e.g. entry-list virtualization). */
		manageScroll = true,
		currentPage = $bindable(1),
		rowsPerPage = $bindable(10),
		pagesCount = 1,
		totalItems = 0,
		rowsPerPageOptions = [10, 25, 50, 100, 500],
		onUpdatePage,
		onUpdateRowsPerPage,
		/** URL-driven paging: forwarded to Pagination (see pagination.svelte).
		 *  Set to e.g. "page" when this table's route SSR-honors the search param. */
		urlPageParam = null,
		scrollClass = '',
		class: className = '',
		toolbar,
		children,
		emptyAction
	}: {
		loading?: boolean;
		empty?: boolean;
		emptyTitle?: string;
		emptyDescription?: string;
		emptyIcon?: string;
		showPagination?: boolean;
		manageScroll?: boolean;
		currentPage?: number;
		rowsPerPage?: number;
		pagesCount?: number;
		totalItems?: number;
		rowsPerPageOptions?: number[];
		onUpdatePage?: (page: number) => void;
		onUpdateRowsPerPage?: (rows: number) => void;
		urlPageParam?: string | null;
		scrollClass?: string;
		class?: string;
		toolbar?: Snippet;
		children?: Snippet;
		emptyAction?: Snippet;
	} = $props();

	const minPageSize = $derived(
		rowsPerPageOptions.length > 0 ? Math.min(...rowsPerPageOptions) : 10
	);
	const showFooter = $derived(
		showPagination &&
			!loading &&
			!empty &&
			totalItems > 0 &&
			(totalItems >= minPageSize || pagesCount > 1 || currentPage > 1)
	);
</script>

<div class={cn(SMART_TABLE_SHELL, className)}>
	{#if toolbar}
		<div class={SMART_TABLE_TOOLBAR}>
			{@render toolbar()}
		</div>
	{/if}

	{#if loading}
		<SmartTableLoading />
	{:else if empty}
		<div class={SMART_TABLE_STATE_BODY} role="status" aria-live="polite">
			<iconify-icon
				icon={emptyIcon}
				width="48"
				class="text-surface-400 opacity-40 dark:text-surface-500"
				aria-hidden="true"
			></iconify-icon>
			<div class="space-y-1">
				<h3 class="text-base font-semibold text-surface-600 dark:text-surface-100">{emptyTitle}</h3>
				{#if emptyDescription}
					<p class="max-w-sm text-sm text-(--admin-text-muted)">{emptyDescription}</p>
				{/if}
			</div>
			{#if emptyAction}
				<div class="mt-2">
					{@render emptyAction()}
				</div>
			{/if}
		</div>
	{:else if manageScroll}
		<div class={cn(SMART_TABLE_SCROLL, scrollClass)}>
			{@render children?.()}
		</div>
	{:else}
		{@render children?.()}
	{/if}

	{#if showFooter}
		<div class={SMART_TABLE_PAGINATION_BAR}>
			<Pagination
				bind:currentPage
				bind:rowsPerPage
				{pagesCount}
				{totalItems}
				{rowsPerPageOptions}
				variant="cms"
				{urlPageParam}
				{onUpdatePage}
				{onUpdateRowsPerPage}
			/>
		</div>
	{/if}
</div>
