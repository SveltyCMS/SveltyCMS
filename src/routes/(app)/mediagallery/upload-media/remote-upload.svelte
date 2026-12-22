<!--
@file src/routes/(app)/mediagallery/upload-media/remote-upload.svelte
@component
**Remote URL upload into the media gallery**

### Features:
- Multi-line URL textarea
- Calls the uploadRemoteUrls remote (MediaService, no extra form-action hop)
- Double-submit lock while uploading (`disabled`, `loading`, `aria-busy`)
- Inline `role="alert"` error recovery listing failed URLs with plain-English reasons, retry, and dismiss
-->

<script lang="ts">
	import { logger } from '@utils/logger';
	import { toast } from '@src/stores/toast.svelte.ts';
	import Button from '@components/ui/button.svelte';
	import Textarea from '@components/ui/textarea.svelte';
	import {
		button_dismiss,
		button_retry,
		common_error,
		mediagallery_remote_aria,
		mediagallery_remote_hint,
		mediagallery_remote_placeholder,
		mediagallery_remote_title
	} from '@src/paraglide/messages';
	import { uploadRemoteUrls as uploadRemoteUrlsRemote } from './remote-upload.remote';

	interface Props {
		folder?: string;
		onUploadComplete?: () => void;
	}

	interface RemoteErrorItem {
		url: string;
		reason: string;
	}

	const { onUploadComplete, folder = 'global' }: Props = $props();

	/** Raw textarea content (one URL per line) */
	let urlsText = $state('');
	let isUploading = $state(false);
	let uploadErrorSummary = $state('');
	let uploadErrors = $state<RemoteErrorItem[]>([]);

	function parseUrls(text: string): string[] {
		return text
			.split('\n')
			.map((u) => u.trim())
			.filter((u) => u.length > 0 && /^https?:\/\//i.test(u));
	}

	const parsedUrls = $derived(parseUrls(urlsText));
	const ignoredLines = $derived(
		urlsText.split('\n').filter((line) => line.trim().length > 0).length - parsedUrls.length
	);

	function formatRemoteFailureReason(raw?: string): string {
		const message = (raw ?? '').trim();
		if (/private|loopback|metadata|blocked|ssrf|egress|not allowed in production/i.test(message)) {
			return `Blocked by security policy — private, local, or restricted network addresses cannot be fetched (${message}).`;
		}
		if (/413|too large|exceeds/i.test(message)) {
			return 'Remote file exceeds the maximum allowed upload size.';
		}
		if (/415|unsupported|mime|content-type|invalid file type/i.test(message)) {
			return 'Unsupported media type returned by the remote server.';
		}
		if (/404|not found/i.test(message)) {
			return 'Remote file was not found (404). Verify the URL and try again.';
		}
		if (/insufficient permissions|permission.*upload|do not have permission/i.test(message)) {
			return 'You do not have permission to upload media here. Contact an administrator if you need media write access.';
		}
		if (/401|403|unauthorized|forbidden/i.test(message)) {
			return 'Remote server denied access (401/403). Make sure the URL is publicly readable.';
		}
		if (/timeout|timed out|abort|network|econnrefused|enotfound|failed to fetch/i.test(message)) {
			return 'Could not reach the remote server. Check the URL and network connection, then retry.';
		}
		return message || 'Could not fetch this URL. Check the link and try again.';
	}

	function dismissErrors() {
		uploadErrorSummary = '';
		uploadErrors = [];
	}

	async function uploadRemoteUrls() {
		if (isUploading) return;
		const remoteUrls = parsedUrls;
		if (remoteUrls.length === 0) {
			const msg = 'Enter at least one valid http(s) URL (one per line)';
			uploadErrorSummary = msg;
			uploadErrors = [];
			toast.warning(msg);
			return;
		}

		isUploading = true;
		uploadErrorSummary = '';
		uploadErrors = [];
		try {
			const result = await uploadRemoteUrlsRemote({ urls: remoteUrls, folder });
			if (result.success) {
				const processed = result.processed ?? remoteUrls.length;
				const failed = result.failed ?? 0;
				if (failed > 0) {
					const failures = (result.errors ?? []).map((entry) => ({
						url: entry.url,
						reason: formatRemoteFailureReason(entry.message)
					}));
					const details = (result.errors ?? [])
						.slice(0, 3)
						.map((entry) => entry.message)
						.join('; ');
					uploadErrorSummary = `Imported ${processed} of ${processed + failed} URLs. Fix or retry the failed URLs below.`;
					uploadErrors = failures;
					// Retain only the failed URLs in the field so clicking Retry won't re-import successes.
					if (failures.length > 0) {
						urlsText = failures.map((entry) => entry.url).join('\n');
					}
					toast.warning(
						`Imported ${processed} of ${processed + failed} URLs${details ? ` — ${details}` : ''}`
					);
					return;
				}

				toast.success(
					processed === 1 ? 'Imported 1 remote URL' : `Imported ${processed} remote URLs`
				);
				urlsText = '';
				onUploadComplete?.();
			} else {
				const failures = (result.errors ?? []).map((entry) => ({
					url: entry.url,
					reason: formatRemoteFailureReason(entry.message)
				}));
				const reason = result.error || 'Could not fetch any of the provided URLs';
				uploadErrorSummary = `Error uploading URLs: ${formatRemoteFailureReason(reason)}`;
				uploadErrors =
					failures.length > 0
						? failures
						: remoteUrls.map((url) => ({ url, reason: formatRemoteFailureReason(reason) }));
				toast.error(`Error uploading URLs: ${reason}`);
			}
		} catch (error) {
			logger.error('Error uploading URLs:', error);
			const raw = error instanceof Error ? error.message : 'Unknown error';
			uploadErrorSummary = `Error uploading URLs: ${formatRemoteFailureReason(raw)}`;
			uploadErrors = remoteUrls.map((url) => ({
				url,
				reason: formatRemoteFailureReason(raw)
			}));
			toast.error(`Error uploading URLs: ${raw}`);
		} finally {
			isUploading = false;
		}
	}
</script>

<div class="space-y-4" data-testid="remote-upload-panel">
	{#if uploadErrorSummary || uploadErrors.length > 0}
		<div
			class="preset-tonal-error rounded-(--admin-radius-card) border border-error-500/30 p-4 text-sm dark:border-error-500/40"
			role="alert"
			data-testid="remote-upload-errors"
		>
			<div class="flex items-start justify-between gap-3">
				<div class="flex min-w-0 flex-1 items-start gap-2.5">
					<iconify-icon
						icon="mdi:alert-circle-outline"
						width="20"
						class="mt-0.5 shrink-0"
						aria-hidden="true"
					></iconify-icon>
					<div class="min-w-0 flex-1 space-y-2">
						<p class="font-semibold">{common_error()}</p>
						{#if uploadErrorSummary}
							<p class="text-xs">{uploadErrorSummary}</p>
						{/if}
						{#if uploadErrors.length > 0}
							<ul class="list-disc space-y-1 ps-4 text-xs">
								{#each uploadErrors as failure, index (`${failure.url}-${index}`)}
									<li class="wrap-break-word">
										<strong class="font-mono font-semibold">{failure.url}</strong>: {failure.reason}
									</li>
								{/each}
							</ul>
						{/if}
					</div>
				</div>
				<div class="flex shrink-0 items-center gap-1.5">
					{#if parsedUrls.length > 0}
						<Button
							variant="primary"
							size="sm"
							type="button"
							leadingIcon="mdi:refresh"
							onclick={uploadRemoteUrls}
							disabled={isUploading}
							aria-busy={isUploading}
							data-testid="remote-upload-retry"
						>
							{button_retry()}
						</Button>
					{/if}
					<Button
						variant="outline"
						size="sm"
						type="button"
						onclick={dismissErrors}
						data-testid="remote-upload-dismiss"
					>
						{button_dismiss()}
					</Button>
				</div>
			</div>
		</div>
	{/if}

	<label
		id="remote-urls-label"
		for="remote-urls"
		class="block text-sm font-medium text-(--admin-text-body)"
	>
		{mediagallery_remote_title()}
	</label>
	<!-- Native Textarea keeps the route's field id/label wiring and the theme's input token -->
	<Textarea
		id="remote-urls"
		name="remote-urls"
		aria-label={mediagallery_remote_aria()}
		data-testid="remote-urls-input"
		title={mediagallery_remote_title()}
		bind:value={urlsText}
		disabled={isUploading}
		placeholder={mediagallery_remote_placeholder()}
		rows={6}
	/>
	<p class="text-xs text-(--admin-text-muted)">
		{mediagallery_remote_hint()}
	</p>
	<p class="text-xs text-(--admin-text-muted)" aria-live="polite" data-testid="remote-url-count">
		{parsedUrls.length}
		{parsedUrls.length === 1 ? 'valid URL' : 'valid URLs'} ready{#if ignoredLines > 0}
			· {ignoredLines} ignored
		{/if}
	</p>
	<Button
		variant="primary"
		onclick={uploadRemoteUrls}
		disabled={isUploading}
		loading={isUploading}
		aria-busy={isUploading}
		data-testid="remote-upload-submit"
		class="mt-2"
	>
		{isUploading ? 'Uploading…' : 'Upload URLs'}
	</Button>
</div>
