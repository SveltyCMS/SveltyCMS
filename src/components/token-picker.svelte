<!--
@file src/components/token-picker.svelte
@component
**TokenPicker – Floating token selector and configurator for input fields.**

### Features:
- List/search tokens grouped by category
- Configure modifiers with arguments
- Live preview of resolved value using actual context
- Editable token string with smart replacement
- Supports existing token detection in active input
- Draggable window, responsive positioning
-->

<script lang="ts">
	import { logger } from '@utils/logger';
	import AdminCard from '@components/admin-card.svelte';
	import Button from '@components/ui/button.svelte';
	import Badge from '@components/ui/badge.svelte';
	import FloatingInput from '@components/ui/floating-input.svelte';
	import Input from '@components/ui/input.svelte';
	import Select from '@components/ui/select.svelte';
	import Textarea from '@components/ui/textarea.svelte';
	import { replaceTokens, TokenRegistry } from '@src/services/token/engine';
	import { modifierMetadata } from '@src/services/token/modifiers';
	import { insertTokenAtSelection, type TokenSelection } from '@src/services/token/insert-token';
	import type { ModifierMetadata, TokenDefinition } from '@src/services/token/types';
	import { activeInput } from '@src/stores/active-input-store.svelte';
	import { suppressTokenPickerOnFocus } from '@src/services/token/token-target';
	import { collections } from '@src/stores/collection-store.svelte';
	import { publicEnv } from '@src/stores/global-settings.svelte';
	import { ui } from '@src/stores/ui-store.svelte';
	import { nowISODateString } from '@utils/date';
	import { adminFade } from '@utils/admin-transitions';

	import { page } from '$app/state';

	const icons: Record<string, string> = {
		entry: 'mdi:file-document-outline',
		user: 'mdi:account-circle-outline',
		site: 'mdi:web',
		system: 'mdi:cog-outline'
	};

	// Reactive state
	let mode = $state<'list' | 'configure'>('list');
	let search = $state('');
	let selectedToken = $state<TokenDefinition | null>(null);
	let selectedModifiers = $state<{ def: ModifierMetadata; args: unknown[] }[]>([]);
	let resolvedPreview = $state('');
	let isLoadingPreview = $state(false);
	let editablePreview = $state('');
	let previousTokenResult = $state('');

	// UI state
	let activeCategory = $state<string>('ALL');

	// Derived data
	let groupedTokens = $derived(
		TokenRegistry.getTokens(collections.active ?? undefined, page.data?.user)
	);

	let filteredGroups = $derived.by(() => {
		const q = search.toLowerCase();
		const result: Record<string, TokenDefinition[]> = {};
		for (const [cat, tokens] of Object.entries(groupedTokens)) {
			const filtered = tokens.filter(
				(t) => t.name.toLowerCase().includes(q) || t.token.toLowerCase().includes(q)
			);
			if (filtered.length > 0) {
				result[cat] = filtered;
			}
		}
		return result;
	});

	let availableModifiers = $derived(
		selectedToken
			? modifierMetadata.filter(
					(m) => m.accepts.includes(selectedToken!.type) || m.accepts.includes('any')
				)
			: []
	);

	let tokenResult = $derived.by(() => {
		if (!selectedToken) {
			return '';
		}
		let str = `{{ ${selectedToken.token}`;
		selectedModifiers.forEach((mod) => {
			str += ` | ${mod.def.name}`;
			if (mod.args.length > 0 && mod.args.some((a) => a !== undefined && a !== '')) {
				const argStr = mod.args
					.map((a) => (typeof a === 'string' ? `'${a}'` : String(a)))
					.join(',');
				str += `(${argStr})`;
			}
		});
		str += ' }}';
		return str;
	});

	let rightPosition = $derived(ui.isRightSidebarVisible ? '340px' : '2rem');

	// Debounced live preview resolution
	let debounceTimer: ReturnType<typeof setTimeout> | undefined;
	$effect(() => {
		const text = editablePreview;
		if (!text) {
			resolvedPreview = '';
			isLoadingPreview = false;
			return;
		}

		clearTimeout(debounceTimer);
		debounceTimer = setTimeout(async () => {
			isLoadingPreview = true;
			try {
				const context = {
					entry: collections.activeValue,
					// Layout snapshot — a page-level slim `user` lacks token fields
					// (username/firstName), so previews would render empty tokens.
					user: page.data.layoutUser ?? page.data.user,
					site: publicEnv,
					system: { now: nowISODateString() }
				};
				resolvedPreview = await replaceTokens(text, context);
			} catch (e) {
				logger.error('Token preview resolution failed', e);
				resolvedPreview = 'Error';
			} finally {
				isLoadingPreview = false;
			}
		}, 150);
	});

	// Smart token detection from active input on open/change
	$effect(() => {
		if (!activeInput.current) {
			// Reset everything on close
			mode = 'list';
			selectedToken = null;
			selectedModifiers = [];
			search = '';
			resolvedPreview = '';
			isLoadingPreview = false;
			editablePreview = '';
			previousTokenResult = '';
			return;
		}

		const input = activeInput.current.element;
		if (!input?.value) {
			return;
		}

		const match = input.value.match(/\{\{\s*([^}]+)\s*\}\}/);
		if (!match) {
			return;
		}

		const [tokenPath, ...modParts] = match[1].split('|').map((s: string) => s.trim());
		const foundToken = Object.values(groupedTokens)
			.flat()
			.find((t) => t.token === tokenPath);

		if (foundToken) {
			selectedToken = foundToken;
			mode = 'configure';
			selectedModifiers = modParts
				.map((modStr: string) => {
					const m = modStr.match(/^(\w+)(?:\((.*)\))?$/);
					if (!m) {
						return null;
					}
					const modDef = modifierMetadata.find((md) => md.name === m[1].toLowerCase());
					if (!modDef) {
						return null;
					}
					const rawArgs = m[2]
						? m[2].split(',').map((s: string) => s.trim().replace(/^['"]|['"]$/g, ''))
						: [];
					const args = modDef.args.map((a, i) => rawArgs[i] ?? a.default);
					return { def: modDef, args };
				})
				.filter(Boolean) as { def: ModifierMetadata; args: unknown[] }[];
		}
	});

	// Smart editable preview handling
	$effect(() => {
		const currentToken = tokenResult;

		if (currentToken === previousTokenResult) return;

		if (previousTokenResult && editablePreview.includes(previousTokenResult)) {
			editablePreview = editablePreview.replace(previousTokenResult, currentToken);
		} else {
			// Only ever hold the token itself. The old shape spliced the caret into
			// `el.value` and handed the whole string back to `onInsert`, so a
			// field that already said "static" became "staticstatic".
			editablePreview = currentToken;
		}
		previousTokenResult = currentToken;
	});

	// Selection captured when the picker opened — the modal steals focus and the
	// browser may not keep `selectionStart` on the field, so remember it up front.
	let openedSelection = $state<TokenSelection | null>(null);
	let capturedElement: HTMLInputElement | HTMLTextAreaElement | null = null;

	$effect(() => {
		const active = activeInput.current;
		if (!active) {
			openedSelection = null;
			capturedElement = null;
			return;
		}
		if (capturedElement === active.element) return;
		capturedElement = active.element;
		const el = active.element;
		openedSelection = el ? { start: el.selectionStart, end: el.selectionEnd } : null;
	});

	function focusField(el: HTMLInputElement | HTMLTextAreaElement | null, caret?: number) {
		if (!el) return;
		// The rich-text bridge input is a hidden, aria-hidden proxy — focusing it
		// would pull the caret out of the editor that owns the real document.
		if (el.getAttribute('aria-hidden') === 'true') return;
		el.focus();
		if (typeof caret === 'number') {
			try {
				el.setSelectionRange(caret, caret);
			} catch (err) {
				// `input[type=number]` has no selection API — the value + focus are enough.
				logger.debug('Token picker: cannot restore caret for this input type', err);
			}
		}
	}

	/** Close the picker and hand focus (and the caret) back to the field. */
	function closePicker() {
		const el = activeInput.current?.element ?? null;
		const range = openedSelection;
		activeInput.set(null);
		if (!el) return;
		suppressTokenPickerOnFocus(el);
		requestAnimationFrame(() => {
			// Focus (and the caret) go back to the field so the user keeps typing
			// where they left off instead of hunting for the input again.
			focusField(el, range?.start ?? undefined);
		});
	}

	function handleKeydown(event: KeyboardEvent) {
		if (event.key !== 'Escape' || !activeInput.current) return;
		event.preventDefault();
		event.stopPropagation();
		closePicker();
	}

	// Actions
	function selectToken(t: TokenDefinition) {
		const tokenString = `{{ ${t.token} }}`;
		const active = activeInput.current;
		if (!active) return;

		if (active.onInsert) {
			active.onInsert(tokenString);
			activeInput.set(null);
			suppressTokenPickerOnFocus(active.element);
			focusField(active.element);
			return;
		}

		const el = active.element;
		if (!el) return;

		const inserted = insertTokenAtSelection(el.value, tokenString, openedSelection);
		el.value = inserted.value;
		suppressTokenPickerOnFocus(el);
		focusField(el, inserted.caret);
		el.dispatchEvent(new Event('input', { bubbles: true }));
		el.dispatchEvent(new Event('change', { bubbles: true }));

		activeInput.set(null);
	}

	function configureToken(t: TokenDefinition, e?: Event) {
		e?.stopPropagation();
		selectedToken = t;
		selectedModifiers = [];
		mode = 'configure';
		previousTokenResult = '';
		editablePreview = '';
	}

	function addModifier(m: ModifierMetadata) {
		const args = m.args.map((a) => a.default);
		selectedModifiers = [...selectedModifiers, { def: m, args }];
	}

	function removeModifier(i: number) {
		selectedModifiers = selectedModifiers.filter((_, idx) => idx !== i);
	}

	function insert() {
		const active = activeInput.current;
		if (!active) {
			return;
		}

		if (active.onInsert) {
			active.onInsert(editablePreview.trim());
			activeInput.set(null);
			suppressTokenPickerOnFocus(active.element);
			focusField(active.element);
			return;
		}

		const el = active.element;
		if (!el) {
			return;
		}

		// Insert at the caret like `selectToken` — replacing the whole value
		// discarded everything the user had already typed in the field.
		const inserted = insertTokenAtSelection(el.value, editablePreview.trim(), openedSelection);
		el.value = inserted.value;
		suppressTokenPickerOnFocus(el);
		focusField(el, inserted.caret);
		el.dispatchEvent(new Event('input', { bubbles: true }));
		el.dispatchEvent(new Event('change', { bubbles: true }));

		activeInput.set(null);
	}

	function addAnotherToken() {
		mode = 'list';
		selectedToken = null;
		selectedModifiers = [];
		previousTokenResult = '';
	}

	function back() {
		mode = 'list';
		selectedToken = null;
		selectedModifiers = [];
		previousTokenResult = '';
	}

	function deleteToken() {
		const active = activeInput.current;
		if (!active) {
			return;
		}

		if (active.onInsert) {
			active.onInsert('');
			activeInput.set(null);
			return;
		}

		if (!active.element) {
			return;
		}

		active.element.value = '';
		active.element.dispatchEvent(new Event('input', { bubbles: true }));
		active.element.dispatchEvent(new Event('change', { bubbles: true }));
		activeInput.set(null);
	}

	// Draggable
	function draggable(node: HTMLElement) {
		let x = 0,
			y = 0;
		const container = node.closest('.token-window') as HTMLElement;
		const move = (e: MouseEvent) => {
			container.style.top = `${container.offsetTop + e.clientY - y}px`;
			container.style.left = `${container.offsetLeft + e.clientX - x}px`;
			x = e.clientX;
			y = e.clientY;
		};
		const stop = () => {
			window.removeEventListener('mousemove', move);
			window.removeEventListener('mouseup', stop);
		};
		const onMouseDown = (e: MouseEvent) => {
			if ((e.target as HTMLElement).closest('button')) {
				return;
			}
			x = e.clientX;
			y = e.clientY;
			window.addEventListener('mousemove', move);
			window.addEventListener('mouseup', stop);
		};
		node.addEventListener('mousedown', onMouseDown);
		return () => node.removeEventListener('mousedown', onMouseDown);
	}
</script>

<svelte:window onkeydown={handleKeydown} />

{#if activeInput.current}
	<div
		class="token-window fixed inset-0 z-9999 flex h-dvh max-h-dvh w-full max-w-none flex-col overflow-hidden rounded-none border-0 bg-(--admin-bg-card) p-2.5 shadow-xl text-(--admin-text-body) sm:inset-auto sm:bottom-8 sm:h-auto sm:max-h-[85dvh] sm:max-w-xl sm:rounded sm:border sm:border-(--admin-border-default) sm:p-4"
		style="inset-inline-end: {rightPosition};"
		transition:adminFade={{ duration: 150 }}
	>
		<header
			{@attach draggable}
			class="mb-4 flex cursor-move select-none items-center justify-between"
		>
			<div class="flex items-center gap-3">
				{#if mode === 'configure'}
					<Button
						variant="transparent"
						rounded
						onclick={back}
						aria-label="Back"
						class="inline-flex size-8 items-center justify-center bg-transparent p-0! min-w-0 text-(--admin-text-muted) hover:bg-surface-500/10 hover:text-(--admin-text-body)"
					>
						<iconify-icon icon="mdi:arrow-left"></iconify-icon>
					</Button>
				{/if}
				<h3 class="text-lg font-bold text-tertiary-500 dark:text-primary-500">
					{mode === 'configure' ? 'Configure Token' : 'Select Token'}
					<span class="text-sm font-normal opacity-70">for</span>
					<Badge variant="secondary" preset="tonal">
						{activeInput.current?.field.label || activeInput.current?.field.name || 'Field'}
					</Badge>
				</h3>
			</div>
			<button
				type="button"
				onclick={closePicker}
				aria-label="Close token picker"
				class="inline-flex size-8 shrink-0 items-center justify-center rounded-full border border-surface-500/30 bg-(--admin-bg-chip) text-(--admin-text-muted) transition-colors hover:bg-surface-500/10 hover:text-(--admin-text-body)"
			>
				<iconify-icon icon="mdi:close"></iconify-icon>
			</button>
		</header>

		{#if mode === 'list'}
			<div class="mb-4">
				<FloatingInput
					bind:value={search}
					label="Search tokens..."
					icon="mdi:magnify"
					aria-label="Search tokens"
				/>
			</div>

			<!-- Category Pill Tabs -->
			<div class="mb-2 flex flex-nowrap items-center gap-1.5 overflow-x-auto pb-1 shrink-0">
				<button
					type="button"
					onclick={() => (activeCategory = 'ALL')}
					class="shrink-0 rounded px-2.5 py-1 text-xs font-semibold transition-colors {activeCategory ===
					'ALL'
						? 'bg-tertiary-500 text-white dark:bg-primary-500 dark:text-surface-950'
						: 'bg-surface-500/10 text-(--admin-text-muted) hover:text-(--admin-text-body)'}"
				>
					All
				</button>
				{#each Object.keys(filteredGroups) as cat (cat)}
					<button
						type="button"
						onclick={() => (activeCategory = cat)}
						class="flex shrink-0 items-center gap-1.5 rounded px-2.5 py-1 text-xs font-semibold capitalize transition-colors {activeCategory ===
						cat
							? 'bg-tertiary-500 text-white dark:bg-primary-500 dark:text-surface-950'
							: 'bg-surface-500/10 text-(--admin-text-muted) hover:text-(--admin-text-body)'}"
					>
						<iconify-icon icon={icons[cat]} width="14"></iconify-icon>
						<span>{cat.toLowerCase()}</span>
					</button>
				{/each}
			</div>

			<div class="scrollbar-thin flex-1 space-y-1.5 overflow-y-auto pe-1">
				{#each Object.entries(filteredGroups) as [cat, tokens] (cat)}
					{#if search || activeCategory === 'ALL' || activeCategory === cat}
						{#each tokens as t (t.token)}
							<AdminCard
								class="preset-filled-surface-500 hover:preset-tonal-primary cursor-pointer rounded p-2.5 transition-colors"
								onclick={() => selectToken(t)}
								onkeydown={(e) => e.key === 'Enter' && selectToken(t)}
								tabindex={0}
								role="button"
							>
								<div class="flex items-center justify-between gap-2">
									<div class="min-w-0 flex-1 text-start">
										<div class="flex items-center gap-2">
											<span class="text-sm font-medium">{t.name}</span>
											<Badge variant="secondary" preset="tonal" class="text-[10px] uppercase">
												{t.type}
											</Badge>
										</div>
										<div class="flex items-center gap-2 mt-0.5">
											<code
												class="code text-[11px] text-tertiary-500 dark:text-primary-500 font-mono"
											>
												{`{{ ${t.token} }}`}
											</code>
										</div>
										{#if t.description}
											<p class="text-[11px] opacity-70 mt-0.5 leading-snug">{t.description}</p>
										{/if}
									</div>
									<Button
										variant="primary"
										onclick={(e: MouseEvent) => configureToken(t, e)}
										aria-label="Configure token"
										title="Configure token modifiers"
										class="p-0! min-w-0 size-8 shrink-0 rounded flex items-center justify-center bg-tertiary-500 text-white dark:bg-primary-500 dark:text-surface-950"
									>
										<iconify-icon icon="mdi:plus" width="18"></iconify-icon>
									</Button>
								</div>
							</AdminCard>
						{/each}
					{/if}
				{/each}
			</div>
		{:else if selectedToken}
			<div class="flex-1 space-y-4 overflow-y-auto pe-2">
				<!-- Token Info -->
				<div
					class="card preset-tonal-primary border border-tertiary-500 dark:border-primary-500/30 p-4"
				>
					<div class="mb-2 flex items-center justify-between">
						<div class="text-lg font-bold text-primary-500">
							{selectedToken.name}
						</div>
						<Badge variant="primary">{selectedToken.type}</Badge>
					</div>
					<code class="code mb-2 block">{selectedToken.token}</code>
					<p class="text-sm opacity-80">{selectedToken.description}</p>
				</div>

				<!-- Applied Modifiers -->
				{#if selectedModifiers.length > 0}
					<div class="space-y-2">
						<div class="text-xs font-bold uppercase opacity-50">Applied Modifiers</div>
						{#each selectedModifiers as mod, i (mod.def.name + i)}
							<div class="card preset-outlined-surface-500 group relative p-3">
								<div class="mb-2 flex items-center justify-between">
									<span class="font-bold text-secondary-500">{mod.def.label}</span>
									<Button
										variant="error"
										onclick={() => removeModifier(i)}
										aria-label="Remove modifier"
										class="p-0! min-w-0 text-error-500"
									>
										<iconify-icon icon="mdi:trash-can-outline"></iconify-icon>
									</Button>
								</div>
								{#if mod.def.args.length > 0}
									<div class="space-y-2">
										{#each mod.def.args as arg, argIdx (arg.name)}
											<div class="text-xs">
												{#if arg.type === 'select'}
													<Select
														bind:value={mod.args[argIdx] as string}
														label={arg.name}
														size="sm"
														placeholder="Select..."
														options={(arg.options ?? []).map((opt) => ({
															value: String(opt),
															label: String(opt)
														}))}
													/>
												{:else if arg.type === 'number'}
													<Input
														type="number"
														bind:value={mod.args[argIdx] as number}
														label={arg.name}
														inputClass="h-8 text-xs"
													/>
												{:else}
													<Input
														type="text"
														bind:value={mod.args[argIdx] as string}
														label={arg.name}
														inputClass="h-8 text-xs"
													/>
												{/if}
											</div>
										{/each}
									</div>
								{/if}
							</div>
						{/each}
					</div>
				{/if}

				<!-- Add Modifier -->
				<div>
					<div class="mb-2 text-xs font-bold uppercase opacity-50">Add Modifier</div>
					<div class="flex flex-wrap gap-2">
						{#each availableModifiers as m (m.name)}
							<Button
								variant="surface"
								onclick={() => addModifier(m)}
								aria-label="Add {m.label} modifier"
								class="hover:bg-surface-500/10"
							>
								<iconify-icon icon="mdi:plus"></iconify-icon>
								{m.label}
							</Button>
						{/each}
						{#if availableModifiers.length === 0}
							<span class="text-xs italic opacity-50">No compatible modifiers</span>
						{/if}
					</div>
				</div>
			</div>

			<!-- Footer -->
			<div class="mt-4 space-y-3 border-t border-surface-500/30 pt-4">
				<div>
					<div class="mb-1 text-[10px] uppercase opacity-50">Token Editor</div>
					<Textarea
						aria-label="Token value"
						bind:value={editablePreview}
						rows={3}
						class="rounded bg-surface-900 p-3 font-mono text-sm text-secondary-400"
						placeholder="Edit token syntax here..."
					/>
				</div>

				<div>
					<div class="mb-1 text-[10px] uppercase opacity-50">Live Result</div>
					{#if isLoadingPreview}
						<div class="card preset-tonal-surface-500 animate-pulse p-3 text-sm">Resolving...</div>
					{:else}
						<div class="card preset-tonal-secondary p-3 text-sm font-bold">
							{resolvedPreview || '(Empty)'}
						</div>
					{/if}
				</div>

				<div class="flex gap-2">
					<Button
						variant="surface"
						onclick={deleteToken}
						title="Clear input"
						aria-label="Clear token"
					>
						<iconify-icon icon="mdi:trash-can-outline"></iconify-icon>
					</Button>
					<Button
						variant="surface"
						onclick={addAnotherToken}
						aria-label="Add another token"
						class="flex-1"
					>
						<iconify-icon icon="mdi:plus"></iconify-icon>
						Add Another
					</Button>
					<Button variant="tertiary" onclick={insert} class="flex-1">Insert Token</Button>
				</div>
			</div>
		{/if}
	</div>
{/if}
