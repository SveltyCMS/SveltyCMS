<!--
@file src/components/collection-display/widget-loader.svelte
@component WidgetLoader - Async widget component loader with code-splitting

@description
This component enables dynamic, asynchronous loading of widget components,
supporting code-splitting for better performance. It loads widgets on-demand
rather than bundling all widgets upfront.

@example
<WidgetLoader
  loader={widgetLoader}
  field={field}
  bind:value={entryValue}
  tenantId={tenantId}
/>


### Features
- Async component loading with Suspense-like behavior
- Code-splitting via central widget-loader-registry cache
- Valibot runtime validation when widget defines validationSchema
- Field-level store sync callback (avoids full-form JSON.stringify)
- Error boundary with fallback UI
-->

<script lang="ts">
	import Button from '@components/ui/button.svelte';
	import type { FieldInstance } from '@src/content/types';
	import { validationStore } from '@src/stores/validation-store.svelte';
	import { getFieldName } from '@utils/schema/field-utils';
	import { logger } from '@utils/logger';
	import { safeParse } from 'valibot';
	import type { Component as SvelteComponent } from 'svelte';

	interface Props {
		collectionName?: string;
		field: FieldInstance;
		loader: () => Promise<{ default: unknown }>;
		tenantId?: string | null;
		value?: unknown;
		WidgetData?: Record<string, unknown>;
		/**
		 * Effective requiredness for conditional fields (`requiredIf`). When set and
		 * different from `field.required`, the widget receives a memoized copy.
		 */
		requiredOverride?: boolean;
		/** Called when value changes — parent patches global store field-by-field. */
		onFieldSync?: () => void;
	}

	let {
		loader,
		field,
		WidgetData = {},
		value = $bindable(),
		tenantId,
		collectionName,
		requiredOverride,
		onFieldSync
	}: Props = $props();

	// Memoized: the copy is created only when requiredness actually changes, so
	// form keystrokes (which re-render the parent) do not churn the widget prop.
	const effectiveField = $derived(
		requiredOverride === undefined || field.required === requiredOverride
			? field
			: { ...field, required: requiredOverride }
	);

	let component = $state<SvelteComponent | null>(null);
	let loading = $state(true);
	let error = $state<Error | null>(null);
	const UNSET = Symbol('UNSET');
	let lastSyncedPrimitive = $state.raw<unknown>(UNSET);
	let lastSyncedToken = $state.raw<string>('');

	function isPrimitive(val: unknown): boolean {
		return val === null || (typeof val !== 'object' && typeof val !== 'function');
	}

	function safeSerialize(v: unknown): string {
		const seen = new WeakSet();
		try {
			return JSON.stringify(v, (_key, val) => {
				if (typeof val === 'bigint') return val.toString();
				if (typeof val === 'object' && val !== null) {
					if (seen.has(val)) return '[Circular]';
					seen.add(val);
				}
				return val;
			});
		} catch {
			return String(v);
		}
	}

	function runWidgetValidation(v: unknown) {
		const widget = effectiveField.widget as
			| { validationSchema?: unknown | ((f: FieldInstance) => unknown) }
			| undefined;
		if (!widget?.validationSchema) return;

		let schema = widget.validationSchema;
		if (typeof schema === 'function') {
			schema = schema(effectiveField);
		}

		const fieldName = getFieldName(effectiveField, false);
		const result = safeParse(schema as Parameters<typeof safeParse>[0], v);
		if (!result.success) {
			const message = result.issues[0]?.message || 'Invalid value';
			validationStore.setError(fieldName, String(message));
		} else if (validationStore.hasError(fieldName)) {
			validationStore.clearError(fieldName);
		}
	}

	$effect(() => {
		const v = value;
		if (isPrimitive(v)) {
			if (Object.is(v, lastSyncedPrimitive)) return;
			lastSyncedPrimitive = v;
			lastSyncedToken = '';
		} else {
			const token = safeSerialize(v);
			if (lastSyncedPrimitive === UNSET && token === lastSyncedToken) return;
			lastSyncedPrimitive = UNSET;
			lastSyncedToken = token;
		}
		runWidgetValidation(v);
		onFieldSync?.();
	});

	let lastRequired: boolean | undefined = undefined;
	$effect(() => {
		const required = effectiveField.required;
		if (required === lastRequired) return;
		lastRequired = required;
		runWidgetValidation(value);
	});

	async function loadComponent() {
		try {
			loading = true;
			error = null;

			const module = await loader();
			component = module.default as SvelteComponent;

			logger.debug('[WidgetLoader] Component loaded:', {
				widget: field.widget?.Name || 'unknown',
				field: field.label
			});
		} catch (err) {
			error = err instanceof Error ? err : new Error(String(err));
			logger.error('[WidgetLoader] Failed to load component:', {
				widget: field.widget?.Name || 'unknown',
				field: field.label,
				error: error.message
			});
		} finally {
			loading = false;
		}
	}

	$effect(() => {
		// Identity of `loader` changes every parent render (registry returns a
		// fresh closure). Reload only when the widget *name* changes.
		void field.widget?.Name;
		void loadComponent();
	});
</script>

{#if loading}
	<div class="widget-loader-placeholder animate-pulse">
		<div class="mb-2 h-4 w-1/3 rounded bg-surface-300 dark:bg-surface-600"></div>
		<div class="h-10 w-full rounded bg-(--admin-bg-chip)"></div>
	</div>
{:else if error}
	<div
		class="widget-loader-error rounded border border-error-500 bg-error-500/10 p-4 dark:bg-error-900/20"
	>
		<div class="mb-2 flex items-center gap-2">
			<iconify-icon icon="mdi:alert-circle" class="text-error-500" width="20"></iconify-icon>
			<span class="font-semibold text-error-600 dark:text-error-500">Widget Load Error</span>
		</div>
		<p class="text-sm text-error-600 dark:text-error-400">
			Failed to load widget: <strong>{field.widget?.Name || 'Unknown'}</strong>
		</p>
		<p class="mt-1 text-xs text-error-500 dark:text-error-500">{error.message}</p>
		<Button variant="error" onclick={() => loadComponent()} size="sm" class="mt-3">
			<iconify-icon icon="mdi:refresh" width="16" class="me-1"></iconify-icon>
			Retry
		</Button>
	</div>
{:else if component}
	{const Component = $derived(component)}
	<Component field={effectiveField} bind:value {WidgetData} {tenantId} {collectionName} />
{:else}
	<div
		class="widget-loader-empty rounded border border-warning-500 bg-warning-500/10 p-3 dark:bg-warning-900/20"
	>
		<p class="text-sm text-warning-600 dark:text-warning-400">Widget component not available</p>
	</div>
{/if}

<style>
	.widget-loader-placeholder {
		min-height: 60px;
	}

	@keyframes pulse {
		0%,
		100% {
			opacity: 1;
		}
		50% {
			opacity: 0.5;
		}
	}

	.animate-pulse {
		animation: pulse 2s cubic-bezier(0.4, 0, 0.6, 1) infinite;
	}
</style>
