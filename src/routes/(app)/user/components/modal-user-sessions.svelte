<!--
@file src/routes/(app)/user/components/modal-user-sessions.svelte
@component
@description Admin modal for inspecting and revoking active user sessions.
Features:
- Fetches active sessions via GET /api/user/sessions?admin=1&userId=X
- Surfaces device category, browser, operating system, IP address, and last active timestamp
- Identifies current device session with a badge
- Supports revoking individual sessions via DELETE /api/user/sessions/:id?admin=1
- Supports revoking all other sessions with confirmation
-->

<script lang="ts">
	import { onMount } from 'svelte';
	import Button from '@components/ui/button.svelte';
	import Badge from '@components/ui/badge.svelte';
	import Avatar from '@components/ui/avatar.svelte';
	import { toast } from '@src/stores/toast.svelte.ts';
	import { showConfirm } from '@utils/modal.svelte';
	import { normalizeAvatarUrl } from '@utils/avatar';
	import type { User } from '@src/databases/auth/types';
	import { page } from '$app/state';
	import { clientJsonHeaders } from '@utils/security/client-csrf';
	import { formatDateTime } from '@utils/format-date';
	import {
		usersessions_browser_on_device,
		usersessions_browser_unknown,
		usersessions_cancel,
		usersessions_close,
		usersessions_close_modal,
		usersessions_current_device,
		usersessions_device_desktop,
		usersessions_device_mobile,
		usersessions_device_tablet,
		usersessions_empty_description,
		usersessions_empty_title,
		usersessions_last_active,
		usersessions_load_error,
		usersessions_load_failed,
		usersessions_loading,
		usersessions_recently,
		usersessions_revoke,
		usersessions_revoke_all,
		usersessions_revoke_all_confirm_body,
		usersessions_revoke_all_confirm_button,
		usersessions_revoke_all_confirm_title,
		usersessions_revoke_all_error,
		usersessions_revoke_all_success,
		usersessions_revoke_aria,
		usersessions_revoke_failed,
		usersessions_revoke_success,
		usersessions_revoking_all
	} from '@src/paraglide/messages';

	interface SessionItem {
		_id: string;
		id?: string;
		ip?: string;
		ipAddress?: string;
		userAgent?: string;
		lastAccess?: string | Date;
		lastActiveAt?: string | Date;
		isCurrent?: boolean;
		createdAt?: string | Date;
		expires?: string | Date;
	}

	interface Props {
		close?: (val?: unknown) => void;
		user: User;
	}

	let { close = () => {}, user }: Props = $props();

	let sessions = $state<SessionItem[]>([]);
	let loading = $state(true);
	let revokingId = $state<string | null>(null);
	let revokingAll = $state(false);

	function parseDevice(ua = ''): { device: string; browser: string; icon: string } {
		const lower = ua.toLowerCase();
		let icon = 'mdi:laptop';
		let device = usersessions_device_desktop();

		if (lower.includes('mobile') || lower.includes('android') || lower.includes('iphone')) {
			icon = 'mdi:cellphone';
			device = usersessions_device_mobile();
		} else if (lower.includes('ipad') || lower.includes('tablet')) {
			icon = 'mdi:tablet';
			device = usersessions_device_tablet();
		}

		// Typed as `string` (not the inferred branded LocalizedString) so the
		// user-agent branch below can assign plain literals like 'Firefox'.
		let browser: string = usersessions_browser_unknown();
		if (lower.includes('firefox')) browser = 'Firefox';
		else if (lower.includes('edg/')) browser = 'Edge';
		else if (lower.includes('chrome')) browser = 'Chrome';
		else if (lower.includes('safari')) browser = 'Safari';
		else if (lower.includes('curl')) browser = 'CLI / cURL';
		else if (lower.includes('postman')) browser = 'Postman API';

		let os = '';
		if (lower.includes('windows')) os = 'Windows';
		else if (lower.includes('macintosh') || lower.includes('mac os')) os = 'macOS';
		else if (lower.includes('linux')) os = 'Linux';
		else if (lower.includes('android')) os = 'Android';
		else if (lower.includes('iphone') || lower.includes('ios')) os = 'iOS';

		return {
			device: os ? `${device} (${os})` : device,
			browser,
			icon
		};
	}

	function formatTime(val?: string | Date): string {
		if (!val) return usersessions_recently();
		return formatDateTime(
			val,
			{
				month: 'short',
				day: 'numeric',
				hour: '2-digit',
				minute: '2-digit'
			},
			undefined,
			String(val)
		);
	}

	async function loadSessions() {
		loading = true;
		try {
			const uid = String(user._id ?? '');
			const res = await fetch(`/api/user/sessions?admin=1&userId=${encodeURIComponent(uid)}`);
			if (!res.ok) {
				const errData = await res.json().catch(() => ({}));
				throw new Error(errData.message || usersessions_load_failed());
			}
			const json = await res.json();
			const list = Array.isArray(json.data)
				? json.data
				: Array.isArray(json.data?.sessions)
					? json.data.sessions
					: Array.isArray(json.sessions)
						? json.sessions
						: [];
			sessions = list;
		} catch (err) {
			const msg = err instanceof Error ? err.message : usersessions_load_error();
			toast.error(msg);
			sessions = [];
		} finally {
			loading = false;
		}
	}

	async function handleRevoke(sessionId: string) {
		revokingId = sessionId;
		try {
			const res = await fetch(`/api/user/sessions/${encodeURIComponent(sessionId)}?admin=1`, {
				method: 'DELETE',
				headers: clientJsonHeaders((page.data as any)?.csrfToken)
			});
			if (!res.ok) {
				const errData = await res.json().catch(() => ({}));
				throw new Error(errData.message || usersessions_revoke_failed());
			}
			sessions = sessions.filter((s) => (s._id || s.id) !== sessionId);
			toast.success(usersessions_revoke_success());
		} catch (err) {
			const msg = err instanceof Error ? err.message : usersessions_revoke_failed();
			toast.error(msg);
		} finally {
			revokingId = null;
		}
	}

	async function handleRevokeAll() {
		const confirmed = await showConfirm({
			title: usersessions_revoke_all_confirm_title(),
			body: usersessions_revoke_all_confirm_body({
				user: user.username || user.email
			}),
			confirmText: usersessions_revoke_all_confirm_button(),
			cancelText: usersessions_cancel()
		});
		if (!confirmed) return;

		revokingAll = true;
		try {
			const failedIds = new Set<string>();
			for (const s of sessions) {
				const sid = s._id || s.id;
				if (!sid) continue;
				try {
					const res = await fetch(`/api/user/sessions/${encodeURIComponent(sid)}?admin=1`, {
						method: 'DELETE',
						headers: clientJsonHeaders((page.data as any)?.csrfToken)
					});
					if (!res.ok) failedIds.add(sid);
				} catch {
					// A network error leaves the session active, exactly like an HTTP error:
					// keep it in the list and report it instead of claiming success.
					failedIds.add(sid);
				}
			}

			if (failedIds.size > 0) {
				// Only the sessions the server confirmed are gone; the rest are still active.
				sessions = sessions.filter((s) => {
					const sid = s._id || s.id;
					return sid ? failedIds.has(sid) : false;
				});
				toast.error(usersessions_revoke_all_error());
				return;
			}

			sessions = [];
			toast.success(usersessions_revoke_all_success());
		} catch (err) {
			const msg = err instanceof Error ? err.message : usersessions_revoke_all_error();
			toast.error(msg);
		} finally {
			revokingAll = false;
		}
	}

	onMount(() => {
		void loadSessions();
	});
</script>

<div
	class="flex max-h-[85vh] w-full max-w-2xl flex-col gap-4 p-4 sm:p-6"
	data-testid="modal-user-sessions"
>
	<!-- Header with user context -->
	<div class="flex items-center justify-between border-b border-surface-500/20 pb-4">
		<div class="flex items-center gap-3">
			<Avatar
				src={normalizeAvatarUrl(user.avatar ?? '/Default_User.svg')}
				initials={user.username ? user.username.slice(0, 2).toUpperCase() : 'US'}
				size="size-11"
				class="rounded-full border border-surface-500/30"
			/>
			<div>
				<div class="flex items-center gap-2">
					<h2 class="text-base font-semibold text-(--admin-text-body)">
						{user.username || user.email}
					</h2>
					<Badge preset="tonal" color="primary" size="sm">
						{user.role || 'user'}
					</Badge>
				</div>
				<p class="text-xs text-(--admin-text-muted)">
					{user.email} • ID: <span class="font-mono">{user._id}</span>
				</p>
			</div>
		</div>
		<Button
			variant="ghost"
			size="sm"
			type="button"
			onclick={() => close()}
			aria-label={usersessions_close_modal()}
			class="h-8 w-8 min-w-0 p-0"
		>
			<iconify-icon icon="mdi:close" width="18"></iconify-icon>
		</Button>
	</div>

	<!-- Sessions List -->
	<div class="flex min-h-56 max-h-96 flex-col gap-2 overflow-y-auto pe-1">
		{#if loading}
			<div class="flex flex-1 items-center justify-center py-8 text-(--admin-text-muted)">
				<iconify-icon icon="mdi:loading" width="28" class="animate-spin text-primary-500"
				></iconify-icon>
				<span class="ms-2 text-sm">{usersessions_loading()}</span>
			</div>
		{:else if sessions.length === 0}
			<div
				class="flex flex-1 flex-col items-center justify-center py-10 text-center text-(--admin-text-muted)"
			>
				<iconify-icon icon="mdi:shield-check-outline" width="36" class="mb-2 text-success-500"
				></iconify-icon>
				<p class="text-sm font-medium">{usersessions_empty_title()}</p>
				<p class="text-xs opacity-75">{usersessions_empty_description()}</p>
			</div>
		{:else}
			{#each sessions as s (s._id || s.id)}
				{const info = $derived(parseDevice(s.userAgent))}
				<div
					class="flex items-center justify-between gap-3 rounded-lg border border-surface-500/20 bg-surface-500/10 p-3 transition-colors hover:bg-surface-500/10 dark:border-surface-500/40 dark:bg-surface-800/40 dark:hover:bg-surface-800/80"
				>
					<div class="flex items-center gap-3 min-w-0">
						<div
							class="flex size-10 shrink-0 items-center justify-center rounded-lg bg-surface-500/10 text-surface-700 dark:bg-surface-700 dark:text-surface-200"
						>
							<iconify-icon icon={info.icon} width="22"></iconify-icon>
						</div>
						<div class="min-w-0">
							<div class="flex items-center gap-2">
								<span class="truncate text-sm font-medium text-(--admin-text-body)">
									{usersessions_browser_on_device({
										browser: info.browser,
										device: info.device
									})}
								</span>
								{#if s.isCurrent}
									<Badge preset="tonal" color="success" size="sm">
										{usersessions_current_device()}
									</Badge>
								{/if}
							</div>
							<div class="flex flex-wrap items-center gap-2 text-xs text-(--admin-text-muted)">
								<span>
									IP: <span class="font-mono font-medium">
										{s.ip || s.ipAddress || '127.0.0.1'}
									</span>
								</span>
								<span>•</span>
								<span>
									{usersessions_last_active({
										time: formatTime(s.lastAccess || s.lastActiveAt)
									})}
								</span>
							</div>
						</div>
					</div>

					<Button
						variant="ghost"
						size="sm"
						type="button"
						disabled={revokingId === (s._id || s.id)}
						onclick={() => handleRevoke(s._id || s.id || '')}
						aria-label={usersessions_revoke_aria()}
						class="shrink-0 text-error-500 hover:bg-error-500/10 hover:text-error-600 dark:hover:bg-error-500/20"
					>
						{#if revokingId === (s._id || s.id)}
							<iconify-icon icon="mdi:loading" width="16" class="animate-spin"></iconify-icon>
						{:else}
							<iconify-icon icon="mdi:trash-can-outline" width="16" class="me-1"></iconify-icon>
							<span>{usersessions_revoke()}</span>
						{/if}
					</Button>
				</div>
			{/each}
		{/if}
	</div>

	<!-- Footer Actions -->
	<div class="flex items-center justify-between border-t border-surface-500/20 pt-4">
		<div>
			{#if sessions.length > 1}
				<Button
					variant="outline"
					size="sm"
					type="button"
					disabled={revokingAll || loading}
					onclick={handleRevokeAll}
					class="text-error-500 hover:bg-error-500/10 hover:text-error-600 dark:border-error-500/30"
				>
					{#if revokingAll}
						<iconify-icon icon="mdi:loading" width="16" class="animate-spin me-1"></iconify-icon>
						<span>{usersessions_revoking_all()}</span>
					{:else}
						<iconify-icon icon="mdi:account-off-outline" width="16" class="me-1"></iconify-icon>
						<span>{usersessions_revoke_all()}</span>
					{/if}
				</Button>
			{/if}
		</div>
		<Button variant="secondary" size="md" type="button" onclick={() => close()}>
			{usersessions_close()}
		</Button>
	</div>
</div>
