<!--
@file src/routes/(app)/config/api/+page.svelte
@description Interactive Developer & API Playground for REST (OpenAPI) and GraphQL.
@component
@props {object} data - Server load data containing endpoints and collection list.
-->
<script lang="ts">
	import AdminPageShell from '@components/admin-page-shell.svelte';
	import AdminCard from '@components/admin-card.svelte';
	import SystemTooltip from '@components/system/system-tooltip.svelte';
	import HelpIcon from '@components/ui/help-icon.svelte';
	import Button from '@components/ui/button.svelte';
	import Badge from '@components/ui/badge.svelte';
	import Input from '@components/ui/input.svelte';
	import Textarea from '@components/ui/textarea.svelte';
	import Select from '@components/ui/select.svelte';
	import SegmentedControl from '@components/ui/segmented-control.svelte';
	import StickyActions from '@components/ui/sticky-actions.svelte';
	import Tabs from '@components/ui/tabs.svelte';
	import {
		api_codegen_heading,
		api_codegen_intro,
		api_collection_label,
		api_copy_code,
		api_copy_gql_aria,
		api_copy_response_aria,
		api_endpoint_placeholder,
		api_execute_request,
		api_executing,
		api_full_swagger,
		api_gql_hint,
		api_gql_operation,
		api_gql_query,
		api_gql_reset,
		api_gql_result,
		api_gql_run,
		api_gql_running,
		api_gql_variables,
		api_help_body,
		api_help_endpoint,
		api_help_gql_query,
		api_help_gql_result,
		api_help_gql_variables,
		api_help_method,
		api_help_presets,
		api_help_response,
		api_help_snippet_language,
		api_openapi_spec,
		api_playground_title,
		api_quick_presets,
		api_request_body,
		api_response,
		api_response_hint,
		api_send_request,
		api_snippet_curl,
		api_snippet_localcms,
		api_snippet_python,
		api_snippet_typescript,
		api_status_label,
		api_system_version,
		api_tenant_label,
		api_vqb_copy_rest,
		api_vqb_executing,
		api_vqb_help_collection,
		api_vqb_run_now
	} from '@src/paraglide/messages';
	import { toast } from '@src/stores/toast.svelte.ts';
	import { clientJsonHeaders } from '@utils/security/client-csrf';
	import { page } from '$app/state';
	import { goto } from '$app/navigation';
	import { browser } from '$app/env';

	import VisualQueryBuilder from './visual-query-builder.svelte';

	interface Props {
		data: {
			isAdmin: boolean;
			tenantId: string | null;
			openapiSpecUrl: string;
			graphqlEndpoint: string;
			graphqlPlaygroundEnabled: boolean;
			collections: { id: string; name: string; icon?: string }[];
		};
	}

	let { data }: Props = $props();

	type Tab = 'builder' | 'rest' | 'graphql' | 'codegen';

	const VALID_TABS: ReadonlySet<string> = new Set(['builder', 'rest', 'graphql', 'codegen']);

	/** `?tab=graphql` opens the GraphQL console directly instead of the query builder. */
	function resolveTabFromUrl(): Tab {
		const raw = page.url.searchParams.get('tab');
		return raw && VALID_TABS.has(raw) ? (raw as Tab) : 'builder';
	}

	let activeTab = $state<Tab>(resolveTabFromUrl());

	function syncTabToUrl(tab: Tab): void {
		if (!browser) return;
		const url = new URL(page.url.href);
		if (url.searchParams.get('tab') === tab) return;
		if (tab === 'builder') url.searchParams.delete('tab');
		else url.searchParams.set('tab', tab);
		void goto(`${url.pathname}${url.search}`, { replace: true, reset: false });
	}

	/** Shared card chrome — mirrors the `/user` account panels. */
	const cardClass = 'p-3.5 sm:p-6';

	let vqbRef = $state<{ executeQuery: () => Promise<void>; copyRestUrl: () => void } | undefined>(
		undefined
	);
	let vqbExecuting = $state(false);

	const apiTabs = [
		{
			id: 'builder',
			label: 'Visual Query Builder',
			shortLabel: 'Builder',
			icon: 'mdi:database-search-outline'
		},
		{ id: 'rest', label: 'REST / OpenAPI', shortLabel: 'REST', icon: 'mdi:swap-horizontal-bold' },
		{
			id: 'graphql',
			label: 'GraphQL Console',
			shortLabel: 'GraphQL',
			icon: 'teenyicons:graphql-solid'
		},
		{ id: 'codegen', label: 'SDK & Code Snippets', shortLabel: 'SDK', icon: 'mdi:code-tags' }
	];

	const apiTabOptions = apiTabs.map((t) => ({ value: t.id, label: t.label }));

	// ── REST State ──
	let restMethod = $state<'GET' | 'POST'>('GET');
	let restEndpoint = $state('/api/openapi.json');
	let restBody = $state('');
	let restLoading = $state(false);
	let restResponse = $state<string | null>(null);
	let restStatus = $state<number | null>(null);
	let restDuration = $state<number | null>(null);

	// ── GraphQL State ──
	const DEFAULT_GQL_QUERY = `query SystemHealth {
  contentSystemHealth {
    systemMemory
    status
    database
  }
  allCollections {
    _id
    name
  }
}`;
	let gqlQuery = $state(DEFAULT_GQL_QUERY);
	let gqlVariables = $state('{}');
	let gqlLoading = $state(false);
	let gqlResponse = $state<string | null>(null);
	let gqlStatus = $state<number | null>(null);
	let gqlDuration = $state<number | null>(null);

	// ── CodeGen State ──
	let customCollection = $state<string | null>(null);
	const selectedCollection = $derived(customCollection ?? (data.collections[0]?.id || 'system'));
	let selectedSnippetType = $state<'curl' | 'typescript' | 'python' | 'localcms'>('typescript');

	async function executeRestQuery() {
		restLoading = true;
		restResponse = null;
		restStatus = null;
		restDuration = null;
		const t0 = performance.now();

		try {
			const options: RequestInit = {
				method: restMethod,
				headers: clientJsonHeaders()
			};
			if (restMethod === 'POST' && restBody.trim()) {
				options.body = restBody;
			}
			const res = await fetch(restEndpoint, options);
			restDuration = Math.round(performance.now() - t0);
			restStatus = res.status;
			const text = await res.text();
			try {
				restResponse = JSON.stringify(JSON.parse(text), null, 2);
			} catch {
				restResponse = text;
			}
		} catch (err: unknown) {
			restDuration = Math.round(performance.now() - t0);
			restStatus = 500;
			restResponse = err instanceof Error ? err.message : String(err);
		} finally {
			restLoading = false;
		}
	}

	async function executeGraphqlQuery() {
		gqlLoading = true;
		gqlResponse = null;
		gqlStatus = null;
		gqlDuration = null;
		const t0 = performance.now();

		try {
			let parsedVariables = {};
			if (gqlVariables.trim()) {
				try {
					parsedVariables = JSON.parse(gqlVariables);
				} catch (e: unknown) {
					toast.error('GraphQL variables must be valid JSON');
					gqlLoading = false;
					return;
				}
			}

			const res = await fetch(data.graphqlEndpoint, {
				method: 'POST',
				headers: clientJsonHeaders(),
				body: JSON.stringify({
					query: gqlQuery,
					variables: parsedVariables
				})
			});

			gqlDuration = Math.round(performance.now() - t0);
			gqlStatus = res.status;
			const json = await res.json();
			gqlResponse = JSON.stringify(json, null, 2);
		} catch (err: unknown) {
			gqlDuration = Math.round(performance.now() - t0);
			gqlStatus = 500;
			gqlResponse = err instanceof Error ? err.message : String(err);
		} finally {
			gqlLoading = false;
		}
	}

	function copyToClipboard(text: string, label: string) {
		if (typeof navigator !== 'undefined' && navigator.clipboard) {
			navigator.clipboard.writeText(text);
			toast.success(`${label} copied to clipboard`);
		}
	}

	const generatedSnippet = $derived.by(() => {
		const col = selectedCollection;
		const origin = page.url.origin;
		if (selectedSnippetType === 'curl') {
			return `# Query ${col} collection via cURL
curl -X GET "${origin}/api/collections/${col}" \\
  -H "Accept: application/json" \\
  -H "Cookie: token=YOUR_SESSION_TOKEN"`;
		}

		if (selectedSnippetType === 'typescript') {
			return `// Fetch ${col} using modern TypeScript / fetch
interface ApiResponse<T> {
  success: boolean;
  data: T[];
  total?: number;
}

export async function fetch${col.charAt(0).toUpperCase() + col.slice(1)}() {
			  const response = await fetch('${origin}/api/collections/${col}', {
    method: 'GET',
    headers: { 'Accept': 'application/json' }
  });

  if (!response.ok) {
    throw new Error(\`Failed to fetch ${col}: \${response.statusText}\`);
  }

  const result: ApiResponse<Record<string, unknown>> = await response.json();
  return result.data;
}`;
		}

		if (selectedSnippetType === 'python') {
			return `# Fetch ${col} using Python requests
import requests

def get_${col}():
			    url = "${origin}/api/collections/${col}"
    headers = {"Accept": "application/json"}
    response = requests.get(url, headers=headers)
    response.raise_for_status()
    return response.json().get("data", [])

if __name__ == "__main__":
    records = get_${col}()
    print(f"Retrieved {len(records)} entries")`;
		}

		// LocalCMS SvelteKit Server Function (Zero Latency)
		return `// Server-to-server zero-latency SDK call (+page.server.ts)
import { LocalCMS } from '@src/services/sdk';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
  const cms = new LocalCMS(locals.dbAdapter);

  // Direct in-process query — 10-50x faster than internal HTTP fetch
  const entries = await cms.collections.getEntries('${col}', {
    tenantId: locals.tenantId,
    limit: 50
  });

  return { entries };
};`;
	});
</script>

<!-- Field help: the `?` icon is the only tooltip trigger; labels stay inert. -->
{#snippet helpTrigger(text: string, label: string)}
	<SystemTooltip title={text}>
		<HelpIcon ariaLabel={`Help: ${label}`} tabindex={0} />
	</SystemTooltip>
{/snippet}

<AdminPageShell
	title={api_playground_title()}
	icon="mdi:api"
	showBackButton={true}
	backUrl="/config"
	fullHeight={true}
	flushContent={true}
	titleCompact={true}
>
	{#snippet actions()}
		<div class="hidden md:flex items-center gap-2">
			{#if data.tenantId}
				<Badge preset="tonal" color="tertiary" size="sm">
					{api_tenant_label()}
					{data.tenantId}
				</Badge>
			{/if}
			<a
				href="/api/docs"
				target="_blank"
				rel="noopener noreferrer"
				class="inline-flex items-center gap-1.5 rounded border border-surface-500/20 bg-surface-500/10 px-3 py-1.5 text-xs font-medium text-surface-900 transition-colors hover:bg-surface-500/10 dark:bg-surface-800 dark:text-surface-100"
			>
				<iconify-icon icon="mdi:open-in-new" width="14"></iconify-icon>
				{api_full_swagger()}
			</a>
		</div>
	{/snippet}

	<div data-testid="api-page" class="flex min-h-0 flex-1 flex-col -mt-1 sm:mt-0">
		<!-- Mobile: dropdown selector -->
		<div class="shrink-0 pb-2 md:hidden">
			<Select
				value={activeTab}
				options={apiTabOptions}
				aria-label="API playground sections"
				data_testid="api-tab-select"
				onchange={(val: string) => {
					activeTab = val as Tab;
					syncTabToUrl(activeTab);
				}}
			/>
		</div>

		<!-- Desktop/Tablet: shared Tabs component -->
		<div class="hidden md:block shrink-0 border-b border-(--admin-border-default) mb-3">
			<Tabs
				tabs={apiTabs}
				bind:activeTab
				variant="underline"
				ariaLabel="API playground sections"
				testId="api-tabs"
				onTabChange={(id) => {
					activeTab = id as Tab;
					syncTabToUrl(activeTab);
				}}
			/>
		</div>

		<div
			id={`tabpanel-${activeTab}`}
			role="tabpanel"
			class="min-h-0 flex-1 overflow-y-auto pb-4 pe-0.5"
		>
			<!-- TAB 0: Visual Query Builder -->
			{#if activeTab === 'builder'}
				<VisualQueryBuilder
					bind:this={vqbRef}
					bind:isExecuting={vqbExecuting}
					collections={data.collections}
				/>
			{/if}

			<!-- TAB 1: REST API / OpenAPI -->
			{#if activeTab === 'rest'}
				<div class="grid grid-cols-1 gap-3 sm:gap-6 lg:grid-cols-2">
					<!-- Request Form -->
					<AdminCard class={cardClass}>
						<h3 class="mb-4 text-base font-semibold text-surface-900 dark:text-surface-50">
							{api_send_request()}
						</h3>

						<div class="space-y-4">
							<!-- Method + Endpoint Bar -->
							<div class="flex items-center gap-1.5">
								<div class="w-28">
									<Select
										value={restMethod}
										options={[
											{ value: 'GET', label: 'GET' },
											{ value: 'POST', label: 'POST' }
										]}
										onchange={(val: string) => (restMethod = val as 'GET' | 'POST')}
									/>
								</div>
								{@render helpTrigger(api_help_method(), 'HTTP method')}
								<div class="flex-1">
									<Input bind:value={restEndpoint} placeholder={api_endpoint_placeholder()} />
								</div>
								{@render helpTrigger(api_help_endpoint(), 'Endpoint')}
							</div>

							<!-- Presets for fast testing -->
							<div class="flex flex-wrap items-center gap-1.5">
								<span
									class="inline-flex items-center gap-1.5 text-xs text-surface-600 dark:text-surface-400"
								>
									{api_quick_presets()}
									{@render helpTrigger(api_help_presets(), 'Quick presets')}
								</span>
								<Button
									type="button"
									variant="ghost"
									size="sm"
									class="text-(--admin-text-muted)"
									onclick={() => {
										restMethod = 'GET';
										restEndpoint = '/api/openapi.json';
									}}
								>
									{api_openapi_spec()}
								</Button>
								<Button
									type="button"
									variant="ghost"
									size="sm"
									class="text-(--admin-text-muted)"
									onclick={() => {
										restMethod = 'GET';
										restEndpoint = '/api/system/version';
									}}
								>
									{api_system_version()}
								</Button>
								{#each data.collections.slice(0, 3) as col (col.id)}
									<Button
										type="button"
										variant="ghost"
										size="sm"
										class="text-(--admin-text-muted)"
										onclick={() => {
											restMethod = 'GET';
											restEndpoint = `/api/collections/${col.id}`;
										}}
									>
										{col.name}
									</Button>
								{/each}
							</div>

							<!-- Request Body (for POST) -->
							{#if restMethod === 'POST'}
								<div class="space-y-1">
									<div class="flex items-center gap-1.5">
										<label
											for="rest-body-input"
											class="block text-xs font-medium text-surface-600 dark:text-surface-400"
										>
											{api_request_body()}
										</label>
										{@render helpTrigger(api_help_body(), api_request_body())}
									</div>
									<Textarea
										id="rest-body-input"
										value={restBody}
										rows={6}
										placeholder={'{\n  "field": "value"\n}'}
										oninput={(e) => (restBody = (e.target as HTMLTextAreaElement).value)}
									/>
								</div>
							{/if}
						</div>
					</AdminCard>

					<!-- Response Viewer -->
					<AdminCard class={cardClass}>
						<div class="mb-4 flex items-center justify-between">
							<h3
								class="flex items-center gap-1.5 text-base font-semibold text-surface-900 dark:text-surface-50"
							>
								{api_response()}
								{@render helpTrigger(api_help_response(), api_response())}
							</h3>
							<div class="flex items-center gap-2">
								{#if restStatus !== null}
									<Badge
										variant={restStatus >= 200 && restStatus < 300 ? 'success' : 'error'}
										size="sm"
									>
										{api_status_label()}
										{restStatus}
									</Badge>
								{/if}
								{#if restDuration !== null}
									<Badge variant="surface" size="sm">
										{restDuration}ms
									</Badge>
								{/if}
								{#if restResponse}
									<Button
										type="button"
										variant="ghost"
										size="sm"
										class="text-(--admin-text-muted)"
										leadingIcon="mdi:content-copy"
										onclick={() => copyToClipboard(restResponse || '', 'Response')}
										aria-label={api_copy_response_aria()}
									/>
								{/if}
							</div>
						</div>

						<div
							class="relative min-h-65 rounded border border-surface-500/20 bg-surface-900 p-4 text-xs font-mono text-surface-100 overflow-x-auto max-h-125"
						>
							{#if restLoading}
								<div class="flex h-full min-h-55 items-center justify-center text-surface-300">
									<iconify-icon icon="mdi:loading" width="28" class="animate-spin"></iconify-icon>
								</div>
							{:else if restResponse}
								<pre>{restResponse}</pre>
							{:else}
								<div
									class="flex h-full min-h-55 items-center justify-center text-surface-300 italic"
								>
									{api_response_hint()}
								</div>
							{/if}
						</div>
					</AdminCard>
				</div>
			{/if}

			<!-- TAB 2: GraphQL Console -->
			{#if activeTab === 'graphql'}
				<div class="grid grid-cols-1 gap-6 lg:grid-cols-2">
					<!-- Query Editor -->
					<AdminCard class={cardClass}>
						<div class="mb-4 flex flex-wrap items-center justify-between gap-2">
							<h3 class="text-base font-semibold text-surface-900 dark:text-surface-50">
								{api_gql_query()}
							</h3>
							<div class="flex flex-wrap items-center gap-2">
								<code class="font-mono text-xs text-surface-600 dark:text-surface-400">
									{data.graphqlEndpoint}
								</code>
								{#if data.graphqlPlaygroundEnabled}
									<a
										href={data.graphqlEndpoint}
										target="_blank"
										rel="noopener noreferrer"
										class="inline-flex items-center gap-1.5 rounded border border-surface-500/20 bg-surface-500/10 px-3 py-1.5 text-xs font-medium text-surface-900 transition-colors hover:bg-surface-500/20 dark:bg-surface-800 dark:text-surface-100"
									>
										<iconify-icon icon="mdi:open-in-new" width="14" aria-hidden="true"
										></iconify-icon>
										Open Yoga Explorer
									</a>
								{/if}
							</div>
						</div>

						{#if data.graphqlPlaygroundEnabled}
							<p class="mb-4 text-xs text-surface-600 dark:text-surface-400">
								The Yoga explorer opens the full GraphiQL IDE (schema docs, autocomplete, history)
								in a new tab. Use the console below to run an operation without leaving the admin
								UI.
							</p>
						{:else}
							<p class="mb-4 text-xs text-surface-600 dark:text-surface-400">
								The Yoga explorer is development-only: production blocks its CDN assets and schema
								introspection. The console below still runs operations.
							</p>
						{/if}

						<div class="space-y-4">
							<div class="space-y-1">
								<div class="flex items-center gap-1.5">
									<label
										for="gql-query-input"
										class="block text-xs font-medium text-surface-600 dark:text-surface-400"
									>
										{api_gql_operation()}
									</label>
									{@render helpTrigger(api_help_gql_query(), api_gql_operation())}
								</div>
								<Textarea
									id="gql-query-input"
									value={gqlQuery}
									rows={10}
									class="font-mono text-xs"
									oninput={(e) => (gqlQuery = (e.target as HTMLTextAreaElement).value)}
								/>
							</div>

							<div class="space-y-1">
								<div class="flex items-center gap-1.5">
									<label
										for="gql-vars-input"
										class="block text-xs font-medium text-surface-600 dark:text-surface-400"
									>
										{api_gql_variables()}
									</label>
									{@render helpTrigger(api_help_gql_variables(), api_gql_variables())}
								</div>
								<Textarea
									id="gql-vars-input"
									value={gqlVariables}
									rows={3}
									class="font-mono text-xs"
									oninput={(e) => (gqlVariables = (e.target as HTMLTextAreaElement).value)}
								/>
							</div>
						</div>
					</AdminCard>

					<!-- Response Viewer -->
					<AdminCard class={cardClass}>
						<div class="mb-4 flex items-center justify-between">
							<h3
								class="flex items-center gap-1.5 text-base font-semibold text-surface-900 dark:text-surface-50"
							>
								{api_gql_result()}
								{@render helpTrigger(api_help_gql_result(), api_gql_result())}
							</h3>
							<div class="flex items-center gap-2">
								{#if gqlStatus !== null}
									<Badge variant={gqlStatus === 200 ? 'success' : 'error'} size="sm">
										{api_status_label()}
										{gqlStatus}
									</Badge>
								{/if}
								{#if gqlDuration !== null}
									<Badge variant="surface" size="sm">
										{gqlDuration}ms
									</Badge>
								{/if}
								{#if gqlResponse}
									<Button
										type="button"
										variant="ghost"
										size="sm"
										class="text-(--admin-text-muted)"
										leadingIcon="mdi:content-copy"
										onclick={() => copyToClipboard(gqlResponse || '', 'GraphQL Result')}
										aria-label={api_copy_gql_aria()}
									/>
								{/if}
							</div>
						</div>

						<div
							class="relative min-h-65 rounded border border-surface-500/20 bg-surface-900 p-4 text-xs font-mono text-surface-100 overflow-x-auto max-h-125"
						>
							{#if gqlLoading}
								<div class="flex h-full min-h-55 items-center justify-center text-surface-300">
									<iconify-icon icon="mdi:loading" width="28" class="animate-spin"></iconify-icon>
								</div>
							{:else if gqlResponse}
								<pre>{gqlResponse}</pre>
							{:else}
								<div
									class="flex h-full min-h-55 items-center justify-center text-surface-300 italic"
								>
									{api_gql_hint()}
								</div>
							{/if}
						</div>
					</AdminCard>
				</div>
			{/if}

			<!-- TAB 3: Code Generator -->
			{#if activeTab === 'codegen'}
				<AdminCard class={cardClass}>
					<div
						class="mb-6 flex flex-wrap items-center justify-between gap-4 border-b border-surface-500/15 pb-4"
					>
						<div>
							<h3 class="text-base font-semibold text-surface-900 dark:text-surface-50">
								{api_codegen_heading()}
							</h3>
							<p class="text-xs text-surface-600 dark:text-surface-400">
								{api_codegen_intro()}
							</p>
						</div>

						<div class="flex flex-wrap items-center gap-3">
							<!-- Target Collection -->
							<div class="flex items-center gap-2">
								<span
									class="inline-flex items-center gap-1.5 text-xs text-surface-600 dark:text-surface-400"
								>
									{api_collection_label()}
									{@render helpTrigger(api_vqb_help_collection(), api_collection_label())}
								</span>
								<Select
									value={selectedCollection}
									options={data.collections.map((col) => ({ value: col.id, label: col.name }))}
									onchange={(val: string) => (customCollection = val)}
								/>
							</div>

							<!-- Language Selector -->
							<div class="flex items-center gap-1.5 overflow-x-auto max-w-full">
								<SegmentedControl
									name="snippet-language"
									bind:value={selectedSnippetType}
									options={[
										{ label: api_snippet_typescript(), value: 'typescript' },
										{ label: api_snippet_localcms(), value: 'localcms' },
										{ label: api_snippet_curl(), value: 'curl' },
										{ label: api_snippet_python(), value: 'python' }
									]}
								/>
								{@render helpTrigger(api_help_snippet_language(), 'Snippet language')}
							</div>
						</div>
					</div>

					<!-- Generated Snippet Display -->
					<div
						class="relative rounded border border-surface-500/20 bg-surface-900 p-4 text-xs font-mono text-surface-100"
					>
						<pre class="overflow-x-auto">{generatedSnippet}</pre>
					</div>
				</AdminCard>
			{/if}
		</div>
	</div>

	<StickyActions>
		<div class="flex w-full items-center justify-center gap-1.5 sm:justify-end sm:gap-2">
			{#if activeTab === 'builder'}
				<Button
					variant="outline"
					size="sm"
					onclick={() => vqbRef?.copyRestUrl()}
					class="h-9 shrink-0 whitespace-nowrap sm:h-10 sm:px-4"
				>
					<iconify-icon icon="mdi:content-copy" width="16" class="me-1"></iconify-icon>
					<span class="sm:hidden">Copy URL</span>
					<span class="hidden sm:inline">{api_vqb_copy_rest()}</span>
				</Button>
				<Button
					variant="primary"
					size="sm"
					disabled={vqbExecuting}
					onclick={() => vqbRef?.executeQuery()}
					class="h-9 flex-1 whitespace-nowrap sm:h-10 sm:flex-none sm:px-4"
				>
					{#if vqbExecuting}
						<iconify-icon icon="mdi:loading" class="animate-spin me-1.5"></iconify-icon>
						{api_vqb_executing()}
					{:else}
						<iconify-icon icon="mdi:play" width="16" class="me-1"></iconify-icon>
						<span class="sm:hidden">Run</span>
						<span class="hidden sm:inline">{api_vqb_run_now()}</span>
					{/if}
				</Button>
			{:else if activeTab === 'rest'}
				<Button
					variant="primary"
					size="sm"
					disabled={restLoading || !restEndpoint.trim()}
					onclick={executeRestQuery}
					class="h-9 flex-1 whitespace-nowrap sm:h-10 sm:flex-none sm:px-4"
				>
					{#if restLoading}
						<iconify-icon icon="mdi:loading" class="animate-spin me-1.5"></iconify-icon>
						{api_executing()}
					{:else}
						<iconify-icon icon="mdi:send" width="16" class="me-1.5"></iconify-icon>
						{api_execute_request()}
					{/if}
				</Button>
			{:else if activeTab === 'graphql'}
				<Button
					variant="secondary"
					size="sm"
					onclick={() => {
						gqlQuery = DEFAULT_GQL_QUERY;
						gqlVariables = '{}';
					}}
					class="h-9 shrink-0 whitespace-nowrap sm:h-10 sm:px-4"
				>
					{api_gql_reset()}
				</Button>
				<Button
					variant="primary"
					size="sm"
					disabled={gqlLoading || !gqlQuery.trim()}
					onclick={executeGraphqlQuery}
					class="h-9 flex-1 whitespace-nowrap sm:h-10 sm:flex-none sm:px-4"
				>
					{#if gqlLoading}
						<iconify-icon icon="mdi:loading" class="animate-spin me-1.5"></iconify-icon>
						{api_gql_running()}
					{:else}
						<iconify-icon icon="mdi:play" width="16" class="me-1.5"></iconify-icon>
						{api_gql_run()}
					{/if}
				</Button>
			{:else if activeTab === 'codegen'}
				<Button
					variant="primary"
					size="sm"
					onclick={() => copyToClipboard(generatedSnippet, 'Code snippet')}
					class="h-9 flex-1 whitespace-nowrap sm:h-10 sm:flex-none sm:px-4"
				>
					<iconify-icon icon="mdi:content-copy" width="16" class="me-1.5"></iconify-icon>
					{api_copy_code()}
				</Button>
			{/if}

			<a
				href="/api/docs"
				target="_blank"
				rel="noopener noreferrer"
				title={api_full_swagger()}
				aria-label={api_full_swagger()}
				class="md:hidden inline-flex h-9 shrink-0 items-center justify-center gap-1 rounded border border-surface-500/20 bg-surface-500/10 px-2.5 text-xs font-medium text-surface-900 transition-colors hover:bg-surface-500/20 dark:bg-surface-800 dark:text-surface-100 whitespace-nowrap"
			>
				<iconify-icon icon="mdi:open-in-new" width="15"></iconify-icon>
				<span>Swagger</span>
			</a>
		</div>
	</StickyActions>
</AdminPageShell>
