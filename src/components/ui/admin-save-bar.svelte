<!--
@file src/components/ui/admin-save-bar.svelte
@component
**AdminSaveBar — Unified dirty-state, save/discard bar, and navigation guard for admin forms.**

Renders an accessible, reduced-motion-safe action bar whenever a form has unsaved
changes (`dirty === true`), pairs `Ctrl+S`/`Cmd+S` save shortcuts with double-submit
protection, surfaces inline save errors with `role="alert"`, and prevents accidental
data loss through both SvelteKit `beforeNavigate` and browser `beforeunload` guards.

@props
- `dirty` (boolean): Whether the form has unsaved changes. Controls visibility, shortcuts, and leave guards.
- `hidden` (boolean): Keep navigation guards active while hiding the visual bar (e.g. on a preview tab). Default: `false`.
- `saving` (boolean): Save in flight — disables Save & Discard and shows a loading spinner on Save. Default: `false`.
- `disabled` (boolean): Disable the Save action (e.g. validation error) while keeping Discard usable. Default: `false`.
- `summary` (string): Plain-English operator status text. Default: `'You have unsaved changes'`.
- `saveLabel` (string): Primary Save button label. Default: `'Save Changes'`.
- `discardLabel` (string): Ghost Discard button label. Default: `'Discard'`.
- `errorMessage` (string | null): Optional inline error alert shown above or inside the bar (`role="alert"`).
- `onSave` (() => void | Promise<void>): Handler invoked on Save click or `Ctrl+S`/`Cmd+S`.
- `onDiscard` (() => void): Optional handler invoked on Discard click or confirmed navigation discard.
- `guardNavigation` (boolean): Wire `beforeNavigate` + `beforeunload` while `dirty && !saving`. Default: `true`.
- `ignoreSamePathname` (boolean): Skip `beforeNavigate` prompt when only search/hash changes on the same pathname. Default: `true`.
- `leaveTitle` (string): Confirmation dialog title on guarded navigation. Default: `'Unsaved Changes'`.
- `leaveMessage` (string): Confirmation dialog body on guarded navigation. Default: `'You have unsaved changes. Leave this page anyway?'`.
- `enableShortcut` (boolean): Enable `Ctrl+S` / `Cmd+S` shortcut while dirty and visible. Default: `true`.
- `sticky` (boolean): Register into `<StickyActions>` when true; render inline when false. Default: `true`.
- `saveType` ('button' | 'submit'): Button type for Save. Default: `'button'`.
- `saveForm` (string): Optional `form` attribute for Save.
- `saveIcon` (string): Leading Iconify icon for Save. Default: `'mdi:content-save'`.
- `ariaLabel` (string): Accessible name for the `role="region"` container. Default: `'Unsaved changes'`.
- `testId` (string): Root `data-testid`. Default: `'admin-save-bar'`.
- `saveTestId` (string): Save button `data-testid`. Default: `'admin-save-bar-save'`.
- `discardTestId` (string): Discard button `data-testid`. Default: `'admin-save-bar-discard'`.
- `class` (string): Extra classes appended to the bar surface.

Features:
- WCAG 2.2 AA accessible (`role="region"`, `aria-live="polite"`, `role="alert"` for errors)
- Reduced-motion-safe `adminFade` transition (0ms under `prefers-reduced-motion`)
- Logical CSS properties only (RTL/LTR ready)
- Status-shade contract compliant (`warning`, `error`, `surface`, `--admin-*` tokens only)
- SvelteKit `beforeNavigate` + browser `beforeunload` navigation protection
- `Ctrl+S` / `Cmd+S` shortcut with double-submit guard
-->
<script lang="ts">
	import { browser } from '$app/env';
	import { beforeNavigate, goto } from '$app/navigation';
	import { page } from '$app/state';
	import { onMount } from 'svelte';
	import Button from '@components/ui/button.svelte';
	import StickyActions from '@components/ui/sticky-actions.svelte';
	import { adminFade } from '@utils/admin-transitions';
	import { cn } from '@utils/cn';
	import { showConfirm } from '@utils/modal.svelte';

	interface Props {
		dirty: boolean;
		hidden?: boolean;
		saving?: boolean;
		disabled?: boolean;
		summary?: string;
		saveLabel?: string;
		discardLabel?: string;
		errorMessage?: string | null;
		onSave: () => void | Promise<void>;
		onDiscard?: () => void;
		guardNavigation?: boolean;
		ignoreSamePathname?: boolean;
		leaveTitle?: string;
		leaveMessage?: string;
		enableShortcut?: boolean;
		sticky?: boolean;
		saveType?: 'button' | 'submit';
		saveForm?: string;
		saveIcon?: string;
		ariaLabel?: string;
		testId?: string;
		saveTestId?: string;
		discardTestId?: string;
		class?: string;
	}

	let {
		dirty,
		hidden = false,
		saving = false,
		disabled = false,
		summary = 'You have unsaved changes',
		saveLabel = 'Save Changes',
		discardLabel = 'Discard',
		errorMessage = null,
		onSave,
		onDiscard,
		guardNavigation = true,
		ignoreSamePathname = true,
		leaveTitle = 'Unsaved Changes',
		leaveMessage = 'You have unsaved changes. Leave this page anyway?',
		enableShortcut = true,
		sticky = true,
		saveType = 'button',
		saveForm,
		saveIcon = 'mdi:content-save',
		ariaLabel = 'Unsaved changes',
		testId = 'admin-save-bar',
		saveTestId = 'admin-save-bar-save',
		discardTestId = 'admin-save-bar-discard',
		class: className = ''
	}: Props = $props();

	const hasError = $derived(Boolean(errorMessage && errorMessage.trim().length > 0));
	const showBar = $derived(!hidden && (dirty || hasError));
	const canSave = $derived(dirty && !saving && !disabled);
	const shortcutHint = $derived.by(() => {
		if (!browser) return 'Ctrl+S';
		const platform =
			(navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData
				?.platform ??
			navigator.platform ??
			'';
		return /mac|iphone|ipad|ipod/i.test(platform) ? '⌘S' : 'Ctrl+S';
	});

	function handleSave() {
		if (!canSave) return;
		void onSave();
	}

	function handleDiscard() {
		if (saving || !onDiscard) return;
		onDiscard();
	}

	function handleKeydown(event: KeyboardEvent) {
		if (!enableShortcut || !dirty || hidden) return;
		if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
		if (event.key?.toLowerCase() !== 's') return;

		event.preventDefault();
		if (saving || disabled) return;
		void onSave();
	}

	// Browser tab close / hard refresh protection while dirty and not actively saving.
	$effect(() => {
		if (!browser || !guardNavigation || !dirty || saving) return;

		const handleBeforeUnload = (event: BeforeUnloadEvent) => {
			event.preventDefault();
			// Standard cross-browser trigger for the native unload confirmation prompt.
			event.returnValue = '';
		};

		window.addEventListener('beforeunload', handleBeforeUnload);
		return () => {
			window.removeEventListener('beforeunload', handleBeforeUnload);
		};
	});

	// In-app SvelteKit navigation guard while dirty and not actively saving.
	let allowNextNavigation = false;
	let confirmingLeave = false;
	let destroyed = false;

	onMount(() => {
		return () => {
			destroyed = true;
		};
	});

	beforeNavigate((nav) => {
		if (destroyed) return;
		if (allowNextNavigation) {
			allowNextNavigation = false;
			return;
		}
		if (!guardNavigation || !dirty || saving) return;
		if (nav.from && nav.to) {
			if (nav.to.url.href === nav.from.url.href) return;
			if (ignoreSamePathname && nav.to.url.pathname === nav.from.url.pathname) return;
		}

		nav.cancel();
		if (nav.willUnload || !nav.to?.url || confirmingLeave) return;

		const targetUrl = nav.to.url;
		confirmingLeave = true;
		let resumed = false;

		const resumeNavigation = async () => {
			if (resumed) return;
			resumed = true;
			onDiscard?.();
			allowNextNavigation = true;
			try {
				if (browser && targetUrl.origin !== page.url.origin) {
					window.location.href = targetUrl.href;
					return;
				}
				// slop:suppress — resuming an interrupted navigation after user confirmed discard
				await goto(targetUrl.href);
			} finally {
				allowNextNavigation = false;
			}
		};

		void Promise.resolve(
			showConfirm({
				title: leaveTitle,
				body: leaveMessage,
				onConfirm: resumeNavigation
			})
		)
			.then(async (confirmed) => {
				if (confirmed === true) {
					await resumeNavigation();
				}
			})
			.finally(() => {
				confirmingLeave = false;
			});
	});
</script>

<svelte:window onkeydown={handleKeydown} />

{#snippet barContent()}
	<div
		role="region"
		aria-label={ariaLabel}
		aria-live="polite"
		data-testid={testId}
		in:adminFade
		class={cn(
			'flex w-full flex-col gap-2 rounded-(--admin-radius-input) border px-3 py-2.5 shadow-sm',
			dirty
				? 'border-warning-500/30 bg-(--admin-bg-card) dark:border-warning-500/40'
				: 'border-error-500/30 bg-(--admin-bg-card) dark:border-error-500/40',
			className
		)}
	>
		{#if hasError}
			<div
				role="alert"
				data-testid={`${testId}-error`}
				class="flex items-start gap-2 rounded border border-error-500/30 bg-error-500/10 px-3 py-2 text-xs font-medium text-error-600 dark:border-error-500/40 dark:bg-error-900/20 dark:text-error-400"
			>
				<iconify-icon
					icon="mdi:alert-circle-outline"
					width="16"
					class="mt-0.5 shrink-0"
					aria-hidden="true"
				></iconify-icon>
				<span class="min-w-0 flex-1 break-words">{errorMessage}</span>
			</div>
		{/if}

		{#if dirty}
			<div class="flex w-full flex-wrap items-center justify-between gap-2 sm:gap-3">
				<div class="flex min-w-0 items-center gap-2">
					<p
						class="flex min-w-0 items-center gap-1.5 text-xs font-medium text-warning-600 sm:text-sm dark:text-warning-400"
					>
						<iconify-icon
							icon="mdi:alert-circle"
							class="shrink-0"
							width="16"
							aria-hidden="true"
						></iconify-icon>
						<span class="truncate">{summary}</span>
					</p>
					{#if enableShortcut && !saving && !disabled}
						<kbd
							aria-hidden="true"
							class="hidden shrink-0 rounded border border-surface-500/30 bg-surface-500/10 px-1.5 py-0.5 font-mono text-[11px] text-(--admin-text-muted) md:inline-flex dark:border-surface-500/40"
						>
							{shortcutHint}
						</kbd>
					{/if}
				</div>

				<div class="ms-auto flex items-center gap-2">
					{#if onDiscard}
						<Button
							variant="ghost"
							size="sm"
							onclick={handleDiscard}
							disabled={saving}
							data-testid={discardTestId}
							class="h-9 sm:h-10 sm:px-4"
						>
							{discardLabel}
						</Button>
					{/if}

					<Button
						variant="primary"
						size="sm"
						type={saveType}
						form={saveForm}
						onclick={saveType === 'submit' ? undefined : handleSave}
						loading={saving}
						disabled={disabled || saving}
						leadingIcon={saveIcon}
						data-testid={saveTestId}
						class="h-9 sm:h-10 sm:px-4"
					>
						{saveLabel}
					</Button>
				</div>
			</div>
		{/if}
	</div>
{/snippet}

{#if showBar}
	{#if sticky}
		<StickyActions>
			{@render barContent()}
		</StickyActions>
	{:else}
		<div class="w-full shrink-0">
			{@render barContent()}
		</div>
	{/if}
{/if}
