<script lang="ts" module>
	/**
	 * Single-instance guard.
	 *
	 * DialogManager renders from the shared global `modalState`, so a second mount renders every
	 * modal twice, pixel-aligned: the top copy intercepts pointer events and the lower copy is
	 * inert but still visible. Mount it ONCE, in src/routes/+layout.svelte.
	 */
	let liveInstances = 0;
</script>

<script lang="ts">
	import { onMount } from 'svelte';
	import { dev } from '$app/env';
	import Modal from '@components/ui/modal.svelte';
	// Payload #20632 parity — shared ids source of truth lives in @src/utils/dialog-a11y-ids.ts.
	import { CONFIRM_DIALOG_DESC_ID, CONFIRM_DIALOG_TITLE_ID } from '@src/utils/dialog-a11y-ids';
	import ConfirmDialog from '@components/system/confirm-dialog.svelte';
	import { modalState } from '@utils/modal.svelte';
	import { logger } from '@utils/logger';

	onMount(() => {
		liveInstances += 1;
		if (dev && liveInstances > 1) {
			logger.error(
				`[DialogManager] Multiple (${liveInstances}) <DialogManager /> instances are mounted simultaneously. Modals will duplicate. Only the root layout should mount DialogManager.`
			);
		}
		return () => {
			liveInstances = Math.max(0, liveInstances - 1);
		};
	});

	// Bind open state to modalState
	let open = $state(false);

	$effect(() => {
		open = modalState.isOpen;
	});

	$effect(() => {
		// When Modal closes internally (backdrop/escape/close button), sync to store
		if (!open && modalState.isOpen) {
			modalState.close();
		}
	});

	/* Derived state */
	type ModalSize = 'sm' | 'md' | 'lg' | 'xl' | '2xl' | 'editor' | 'fullscreen';
	const asClassName = (value: unknown): string => (typeof value === 'string' ? value : '');

	const title = $derived.by(() => {
		const value = modalState.active?.props?.title;
		return typeof value === 'string' ? value : undefined;
	});
	const isConfirmDialog = $derived(modalState.active?.component === ConfirmDialog);
	const rawSize = $derived(modalState.active?.props?.size);
	const size = $derived.by((): ModalSize => {
		const value = rawSize;
		return value === 'sm' ||
			value === 'md' ||
			value === 'lg' ||
			value === 'xl' ||
			value === '2xl' ||
			value === 'editor' ||
			value === 'fullscreen'
			? value
			: isConfirmDialog
				? 'sm'
				: 'md';
	});
	const modalClasses = $derived(asClassName(modalState.active?.props?.modalClasses));
	const dialogClass = $derived(asClassName(modalState.active?.props?.dialogClass));
	const contentClass = $derived(asClassName(modalState.active?.props?.contentClass));
	// Accessible name for content that renders its own header instead of `title`.
	const ariaLabel = $derived.by(() => {
		const value = modalState.active?.props?.ariaLabel;
		return typeof value === 'string' ? value : undefined;
	});
	const ActiveComponent = $derived(modalState.active?.component);
	const componentProps = $derived.by(() => {
		if (!modalState.active?.props) return {};
		const {
			title: _title,
			size: _size,
			modalClasses: _modalClasses,
			dialogClass: _dialogClass,
			contentClass: _contentClass,
			ariaLabel: _ariaLabel,
			...rest
		} = modalState.active.props;
		return rest;
	});

	/** Prefer a single close(result) so modal content can return data without a separate response prop. */
	function closeWithResult(result?: unknown) {
		modalState.close(result);
	}

	// Every `showConfirm` (delete/archive/bulk delete/status change) renders ConfirmDialog inside this single <Modal>: an alertdialog role + aria-labelledby/aria-describedby on the confirm title/body makes ALL destructive confirms announce as needing attention — one shared point, no per-callsite wiring. Ids come from @src/utils/dialog-a11y-ids.ts.
	const confirmHasTitle = $derived.by(() => {
		const value = modalState.active?.props?.htmlTitle;
		return typeof value === 'string' && value.trim().length > 0;
	});
	const confirmHasBody = $derived.by(() => {
		const value = modalState.active?.props?.body;
		// ConfirmDialog defaults `body` to 'Are you sure?' when omitted; only an explicit empty string removes the <p>.
		return value === undefined || (typeof value === 'string' && value.length > 0);
	});

	// Only spread these onto the shared <Modal> for ConfirmDialog. Passing them as
	// `undefined` for every other dialog would override `useDialog`'s own
	// `aria-labelledby` (which points at the Modal `title`) and strip the accessible
	// name — Svelte's attribute spread lets a later `undefined` win.
	const confirmAria = $derived.by(() =>
		isConfirmDialog
			? {
					role: 'alertdialog',
					'aria-labelledby': confirmHasTitle ? CONFIRM_DIALOG_TITLE_ID : undefined,
					'aria-describedby': confirmHasBody ? CONFIRM_DIALOG_DESC_ID : undefined
				}
			: {}
	);
</script>

<Modal
	bind:open
	{title}
	{size}
	class={modalClasses}
	{dialogClass}
	{contentClass}
	{...!title && ariaLabel ? { 'aria-label': ariaLabel } : {}}
	{...confirmAria}
>
	{#if ActiveComponent}
		<div
			class="modal-body min-h-0 overflow-hidden {size === 'fullscreen' || size === 'editor'
				? 'flex h-full flex-1 flex-col'
				: ''}"
		>
			<ActiveComponent
				{...componentProps}
				close={closeWithResult}
				response={modalState.active?.response}
			/>
		</div>
	{/if}
</Modal>
