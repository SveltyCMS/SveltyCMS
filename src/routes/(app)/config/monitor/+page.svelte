<!--
@file src/routes/(app)/config/monitor/+page.svelte
@component Unified System Monitor & System Health Dashboard
@props {PageData} data - Security, webhook, metrics, system state, audit, queue, and loadedAt payloads.

### Features:
- Status strip with live health summary (`aria-live`), relative "Updated" time, and manual refresh
- Four KPI cards: Security, System, Requests (last 60 min), Background Tasks (real queue counts)
- Adaptive Service Health panel: collapsed when healthy, auto-expanded on any non-healthy service
- Security Incident Feed with working Audit Logs link, Webhook Status, and Quick Links sidebar
- Collapsible Cryptographic Audit Trail with persisted preference and export link
- 30 s polling (paused while hidden) with visibility catch-up and localStorage disclosure prefs
-->

<script lang="ts">
	import { onMount, untrack } from 'svelte';
	import { invalidate } from '$app/navigation';
	import type { PageData } from './$types';
	import AdminPageShell from '@components/admin-page-shell.svelte';
	import AdminCard from '@components/admin-card.svelte';
	import Badge from '@components/ui/badge.svelte';
	import Button from '@components/ui/button.svelte';
	import {
		SMART_TABLE,
		SMART_TABLE_ROW_HOVER,
		SMART_TABLE_TD,
		SMART_TABLE_TH,
		SMART_TABLE_THEAD
	} from '@components/ui/smart-table/chrome';
	import {
		button_refresh,
		common_active,
		config_tile_queue,
		monitor_24h,
		monitor_actions,
		monitor_active_hooks,
		monitor_all_healthy,
		monitor_all_secured,
		monitor_attention,
		monitor_attention_count,
		monitor_audit_details,
		monitor_audit_empty,
		monitor_audit_event,
		monitor_audit_hash,
		monitor_audit_logs,
		monitor_audit_record_count,
		monitor_audit_result,
		monitor_audit_timestamp,
		monitor_audit_trail,
		monitor_audit_trail_desc,
		monitor_audit_user,
		monitor_avg,
		monitor_background_tasks,
		monitor_blocked,
		monitor_collection_builder,
		monitor_errors,
		monitor_export_chain,
		monitor_failures,
		monitor_incidents,
		monitor_indicators,
		monitor_init_time,
		monitor_jump_tools,
		monitor_last_checked,
		monitor_last_hour,
		monitor_message,
		monitor_queue,
		monitor_quick_links,
		monitor_refresh_aria,
		monitor_requests,
		monitor_secure,
		monitor_security,
		monitor_security_feed,
		monitor_service,
		monitor_service_health,
		monitor_services,
		monitor_services_healthy_count,
		monitor_status,
		monitor_status_healthy,
		monitor_status_initializing,
		monitor_status_maintenance,
		monitor_status_skipped,
		monitor_status_unhealthy,
		monitor_system,
		monitor_system_is,
		monitor_system_settings,
		monitor_title,
		monitor_total,
		monitor_unknown,
		monitor_updated,
		monitor_uptime,
		monitor_view_all_logs,
		monitor_view_queue,
		monitor_webhook_status,
		monitor_webhooks,
		monitor_syncing,
		queue_failed,
		queue_pending
	} from '@src/paraglide/messages';
	import { nowISODateString } from '@utils/date';
	import { formatDateTime, formatRelativeDate, formatTime } from '@utils/format-date';
	import { formatUptimeMs } from '@utils/format-uptime';
	import { logger } from '@utils/logger';
	import {
		formatAvgResponseTime,
		formatErrorRate,
		getAttentionSignature,
		getLatestServiceCheck,
		getOverallStateBadgeVariant,
		getServiceStatusBadge,
		getServiceStatusDotClass,
		getThreatBadgeProps,
		getWebhookActivePercent,
		sortMonitorServices,
		summarizeMonitorServices
	} from './monitor-helpers';

	const SERVICE_HEALTH_STORAGE_KEY = 'sveltycms:monitor:service-health-expanded';
	const AUDIT_STORAGE_KEY = 'sveltycms:monitor:audit-expanded';
	const POLL_INTERVAL_MS = 30_000;
	const CLOCK_TICK_MS = 10_000;

	const quickLinks = [
		{ href: '/config/audit-logs', icon: 'mdi:shield-search', getLabel: () => monitor_audit_logs() },
		{ href: '/config/webhooks', icon: 'mdi:webhook', getLabel: () => monitor_webhooks() },
		{ href: '/config/queue', icon: 'mdi:tray-full', getLabel: () => config_tile_queue() },
		{
			href: '/config/system-settings',
			icon: 'mdi:cog-outline',
			getLabel: () => monitor_system_settings()
		},
		{
			href: '/config/collectionbuilder',
			icon: 'mdi:view-grid-plus-outline',
			getLabel: () => monitor_collection_builder()
		}
	] as const;

	let { data }: { data: PageData } = $props();

	const uid = $props.id();
	const serviceHealthPanelId = `monitor-service-health-panel-${uid}`;
	const auditPanelId = `monitor-audit-panel-${uid}`;

	const security = $derived(data.security);
	const webhooks = $derived(data.webhooks);
	const system = $derived(data.system);
	const queue = $derived(data.queue);
	const auditLogs = $derived(data.auditLogs ?? []);
	const rawServices = $derived(data.systemState.services ?? []);

	const services = $derived(sortMonitorServices(rawServices));
	const healthSummary = $derived(summarizeMonitorServices(rawServices));
	const attentionSignature = $derived(getAttentionSignature(rawServices));
	const hasServiceAttention = $derived(healthSummary.attention > 0);
	const lastCheckedAt = $derived(getLatestServiceCheck(rawServices));
	const overallBadgeVariant = $derived(getOverallStateBadgeVariant(data.systemState.overallState));
	const webhookPercent = $derived(getWebhookActivePercent(webhooks));
	const webhookBarClass = $derived(
		webhooks.total === 0
			? 'bg-surface-500/40'
			: webhooks.active === webhooks.total
				? 'bg-success-500'
				: 'bg-warning-500'
	);

	let mounted = $state(false);
	let isPolling = $state(false);
	// Initial paint timestamp only; later updates come from `refreshMonitor()`.
	let lastUpdated = $state(untrack(() => data.loadedAt));
	let nowTick = $state(Date.now());
	let serviceHealthExpanded = $state(false);
	let dismissedAttention = $state<string | null>(null);
	let auditExpanded = $state(false);

	const serviceHealthOpen = $derived(
		serviceHealthExpanded || (hasServiceAttention && dismissedAttention !== attentionSignature)
	);

	const healthSummaryText = $derived.by(() => {
		if (healthSummary.total === 0) {
			return `${monitor_system_is()} ${data.systemState.overallState || monitor_unknown()}`;
		}
		if (healthSummary.attention > 0) {
			return monitor_attention_count({
				count: healthSummary.attention,
				total: healthSummary.total
			});
		}
		if (healthSummary.healthy === healthSummary.total) {
			return monitor_all_healthy({ total: healthSummary.total });
		}
		return monitor_services_healthy_count({
			healthy: healthSummary.healthy,
			total: healthSummary.total
		});
	});

	const healthSummaryToneClass = $derived.by(() => {
		if (healthSummary.attention > 0) {
			return data.systemState.overallState === 'FAILED' ? 'text-error-500' : 'text-warning-500';
		}
		if (healthSummary.total > 0 && healthSummary.healthy === healthSummary.total) {
			return 'text-success-500';
		}
		return 'text-(--admin-text-muted)';
	});

	const updatedLabel = $derived.by(() => {
		if (!mounted) return formatTime(lastUpdated);
		void nowTick;
		return formatRelativeDate(lastUpdated);
	});

	function statusLabel(status: string): string {
		switch (status) {
			case 'healthy':
				return monitor_status_healthy();
			case 'unhealthy':
				return monitor_status_unhealthy();
			case 'initializing':
				return monitor_status_initializing();
			case 'skipped':
				return monitor_status_skipped();
			case 'maintenance':
				return monitor_status_maintenance();
			default:
				return monitor_unknown();
		}
	}

	/**
	 * SSR renders the locale-pinned absolute time; after hydration the label
	 * switches to relative time and ticks with `nowTick`. Gating on `mounted`
	 * keeps server and client markup identical through hydration.
	 */
	function relativeTime(value: number | string | null | undefined): string {
		if (value === null || value === undefined) return '';
		if (!mounted) return formatTime(value);
		void nowTick;
		return formatRelativeDate(value);
	}

	function persistPreference(key: string, value: boolean) {
		try {
			window.localStorage.setItem(key, value ? '1' : '0');
		} catch {
			// catch-allow: localStorage may be blocked in privacy mode / embedded webviews
		}
	}

	function toggleServiceHealth() {
		const next = !serviceHealthOpen;
		serviceHealthExpanded = next;
		if (!next && hasServiceAttention) dismissedAttention = attentionSignature;
		persistPreference(SERVICE_HEALTH_STORAGE_KEY, next);
	}

	function toggleAuditPanel() {
		auditExpanded = !auditExpanded;
		persistPreference(AUDIT_STORAGE_KEY, auditExpanded);
	}

	async function refreshMonitor() {
		if (isPolling) return;
		isPolling = true;
		try {
			await invalidate('app:monitor');
			lastUpdated = nowISODateString();
		} catch (error) {
			logger.debug('[Monitor] Refresh failed', error);
		} finally {
			isPolling = false;
		}
	}

	onMount(() => {
		mounted = true;

		try {
			const storedServiceHealth = window.localStorage.getItem(SERVICE_HEALTH_STORAGE_KEY);
			if (storedServiceHealth === '1') serviceHealthExpanded = true;
			const storedAudit = window.localStorage.getItem(AUDIT_STORAGE_KEY);
			if (storedAudit === '1') auditExpanded = true;
		} catch {
			// catch-allow: localStorage may be blocked in privacy mode / embedded webviews
		}

		const poll = () => {
			// A hidden tab must not keep invalidating the monitor data.
			if (document.hidden || isPolling) return;
			void refreshMonitor();
		};

		const pollInterval = setInterval(poll, POLL_INTERVAL_MS);
		const tickInterval = setInterval(() => {
			nowTick = Date.now();
		}, CLOCK_TICK_MS);

		// Catch up once when the tab becomes visible again after a hidden period.
		const handleVisibilityChange = () => {
			if (!document.hidden) poll();
		};
		document.addEventListener('visibilitychange', handleVisibilityChange);

		return () => {
			clearInterval(pollInterval);
			clearInterval(tickInterval);
			document.removeEventListener('visibilitychange', handleVisibilityChange);
		};
	});
</script>

<AdminPageShell
	title={monitor_title()}
	icon="mdi:shield-check-outline"
	showBackButton={true}
	backUrl="/config"
	fullHeight={true}
	titleCompact={true}
	spaceY="4"
>
	{#snippet actions()}
		{#if isPolling}
			<Badge
				preset="tonal"
				color="primary"
				size="sm"
				class="animate-pulse motion-reduce:animate-none"
				data-testid="monitor-syncing"
			>
				{monitor_syncing()}
			</Badge>
		{/if}
		<Badge preset="tonal" color={overallBadgeVariant} size="sm" data-testid="monitor-overall-state">
			{data.systemState.overallState || monitor_unknown()}
		</Badge>
	{/snippet}

	<div
		data-testid="monitor-page"
		class="min-h-0 flex-1 overflow-y-auto space-y-3 sm:space-y-4 pe-0.5 pb-4"
	>
		<!-- Status Strip -->
		<AdminCard class="px-3 py-2.5 sm:px-4" data-testid="monitor-status-strip">
			<div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
				<div class="flex min-w-0 flex-wrap items-center gap-2">
					<iconify-icon
						icon={hasServiceAttention ? 'mdi:alert-circle-outline' : 'mdi:shield-check-outline'}
						class="text-lg {healthSummaryToneClass}"
						aria-hidden="true"
					></iconify-icon>
					<span
						role="status"
						aria-live="polite"
						aria-atomic="true"
						class="text-sm font-semibold text-(--admin-text-body)"
						data-testid="monitor-status-summary"
					>
						{healthSummaryText}
					</span>
					{#if security.activeIncidents > 0}
						<Badge variant="error" size="sm">
							{security.activeIncidents}
							{monitor_incidents()}
						</Badge>
					{/if}
				</div>
				<div class="flex shrink-0 items-center gap-2">
					<span
						class="whitespace-nowrap text-xs text-(--admin-text-muted)"
						title={formatDateTime(lastUpdated)}
						data-testid="monitor-updated"
					>
						{monitor_updated({ time: updatedLabel })}
					</span>
					<Button
						variant="ghost"
						size="sm"
						leadingIcon="mdi:refresh"
						loading={isPolling}
						onclick={() => void refreshMonitor()}
						aria-label={monitor_refresh_aria()}
						class="min-h-10 sm:min-h-8"
						data-testid="monitor-refresh"
					>
						<span class="hidden sm:inline">{button_refresh()}</span>
					</Button>
				</div>
			</div>
		</AdminCard>

		<!-- Stats Grid -->
		<div class="grid grid-cols-2 gap-2.5 sm:gap-4 lg:grid-cols-4" data-testid="monitor-stats">
			<!-- Security Card -->
			<AdminCard class="space-y-2 p-2.5 sm:space-y-4 sm:p-5" data-testid="monitor-card-security">
				<div class="flex items-center justify-between gap-1">
					<div
						class="flex size-8 sm:size-10 items-center justify-center rounded bg-tertiary-500/10 dark:bg-primary-500/10"
					>
						<iconify-icon
							icon="mdi:shield-lock"
							class="text-lg sm:text-2xl text-tertiary-500 dark:text-primary-500"
							aria-hidden="true"
						></iconify-icon>
					</div>
					<Badge variant={security.activeIncidents > 0 ? 'error' : 'primary'} size="sm">
						{security.activeIncidents > 0 ? monitor_attention() : monitor_secure()}
					</Badge>
				</div>
				<div>
					<h3
						class="text-[11px] sm:text-sm font-bold uppercase tracking-wider text-(--admin-text-muted)"
					>
						{monitor_security()}
					</h3>
					<p class="text-xl sm:text-3xl font-black leading-tight">
						{security.activeIncidents}
						<span class="text-xs sm:text-base font-normal text-(--admin-text-muted)">
							{monitor_incidents()}
						</span>
					</p>
				</div>
				<div
					class="flex justify-between border-t border-(--admin-border-default) pt-1.5 sm:pt-2 text-[11px] sm:text-xs"
				>
					<span>
						{monitor_blocked()}
						<b class={security.blockedIpsCount > 0 ? 'text-error-500' : ''}>
							{security.blockedIpsCount}
						</b>
					</span>
					<span class="text-(--admin-text-muted)">
						{monitor_24h()}:
						<b class="text-(--admin-text-body)">{security.totalIncidentsLast24h}</b>
					</span>
				</div>
			</AdminCard>

			<!-- System State Card -->
			<AdminCard class="space-y-2 p-2.5 sm:space-y-4 sm:p-5" data-testid="monitor-card-system">
				<div class="flex items-center justify-between gap-1">
					<div
						class="flex size-8 sm:size-10 items-center justify-center rounded bg-tertiary-500/10"
					>
						<iconify-icon
							icon="mdi:server-network"
							class="text-lg sm:text-2xl text-tertiary-500"
							aria-hidden="true"
						></iconify-icon>
					</div>
					<Badge preset="tonal" color={overallBadgeVariant} size="sm">
						{data.systemState.overallState || monitor_unknown()}
					</Badge>
				</div>
				<div>
					<h3
						class="text-[11px] sm:text-sm font-bold uppercase tracking-wider text-(--admin-text-muted)"
					>
						{monitor_system()}
					</h3>
					<p
						class="text-xl sm:text-3xl font-black leading-tight truncate"
						data-testid="monitor-uptime"
					>
						{formatUptimeMs(system.uptime)}
						<span class="text-xs sm:text-base font-normal text-(--admin-text-muted)">
							{monitor_uptime()}
						</span>
					</p>
				</div>
				<div
					class="flex justify-between border-t border-(--admin-border-default) pt-1.5 sm:pt-2 text-[11px] sm:text-xs"
				>
					<span>{monitor_services()} <b>{healthSummary.total}</b></span>
					<span class="text-(--admin-text-muted)">
						{monitor_avg()}
						{formatAvgResponseTime(system.requests)}
					</span>
				</div>
			</AdminCard>

			<!-- API Traffic Card -->
			<AdminCard class="space-y-2 p-2.5 sm:space-y-4 sm:p-5" data-testid="monitor-card-requests">
				<div class="flex items-center justify-between gap-1">
					<div
						class="flex size-8 sm:size-10 items-center justify-center rounded bg-tertiary-500/10"
					>
						<iconify-icon
							icon="mdi:chart-line"
							class="text-lg sm:text-2xl text-tertiary-500"
							aria-hidden="true"
						></iconify-icon>
					</div>
					<Badge preset="tonal" color="surface" size="sm">{monitor_last_hour()}</Badge>
				</div>
				<div>
					<h3
						class="text-[11px] sm:text-sm font-bold uppercase tracking-wider text-(--admin-text-muted)"
					>
						{monitor_requests()}
					</h3>
					<p class="text-xl sm:text-3xl font-black leading-tight">
						{system.requests.total}
						<span class="text-xs sm:text-base font-normal text-(--admin-text-muted)">
							{monitor_total()}
						</span>
					</p>
				</div>
				<div
					class="flex justify-between border-t border-(--admin-border-default) pt-1.5 sm:pt-2 text-[11px] sm:text-xs"
				>
					<span>
						{monitor_errors()}
						<b class={system.requests.errors > 0 ? 'text-error-500' : ''}>
							{system.requests.errors}
						</b>
					</span>
					<span class="text-(--admin-text-muted)">{formatErrorRate(system.requests)}</span>
				</div>
			</AdminCard>

			<!-- Background Worker / Queue Card -->
			<AdminCard class="space-y-2 p-2.5 sm:space-y-4 sm:p-5" data-testid="monitor-card-actions">
				<div class="flex items-center justify-between gap-1">
					<div
						class="flex size-8 sm:size-10 items-center justify-center rounded bg-tertiary-500/10 dark:bg-primary-500/10"
					>
						<iconify-icon
							icon="mdi:tray-full"
							class="text-lg sm:text-2xl text-tertiary-500 dark:text-primary-500"
							aria-hidden="true"
						></iconify-icon>
					</div>
					<Badge preset="tonal" color="primary" size="sm">{monitor_queue()}</Badge>
				</div>
				<div>
					<h3
						class="text-[11px] sm:text-sm font-bold uppercase tracking-wider text-(--admin-text-muted)"
					>
						{monitor_background_tasks()}
					</h3>
					<p class="text-xl sm:text-3xl font-black leading-tight">
						{queue.active}
						<span class="text-xs sm:text-base font-normal text-(--admin-text-muted)">
							{common_active()}
						</span>
					</p>
				</div>
				<div class="space-y-1.5 border-t border-(--admin-border-default) pt-1.5 sm:pt-2">
					<div class="flex justify-between text-[11px] sm:text-xs">
						<span>{queue_pending()}: <b>{queue.pending}</b></span>
						<span class="text-(--admin-text-muted)">
							{queue_failed()}:
							<b class={queue.failed > 0 ? 'text-error-500' : ''}>
								{queue.failed}
							</b>
						</span>
					</div>
					<Button
						variant="tertiary"
						size="sm"
						href="/config/queue"
						class="min-h-10 w-full justify-between sm:min-h-8 text-[11px] sm:text-xs px-2 sm:px-3"
						data-preload="hover"
						data-testid="monitor-link-queue"
					>
						{monitor_view_queue()}
						<iconify-icon
							icon="mdi:arrow-right"
							class="rtl:-scale-x-100"
							aria-hidden="true"
						></iconify-icon>
					</Button>
				</div>
			</AdminCard>
		</div>

		<!-- Service Health (adaptive collapse) -->
		<AdminCard class="p-4 sm:p-5" data-testid="monitor-service-health">
			<button
				type="button"
				class="flex min-h-10 w-full flex-wrap items-center justify-between gap-x-4 gap-y-1 rounded text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--admin-focus-ring)"
				aria-expanded={serviceHealthOpen}
				aria-controls={serviceHealthPanelId}
				onclick={toggleServiceHealth}
				data-testid="monitor-service-health-toggle"
			>
				<span class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
					<iconify-icon
						icon="mdi:server-network"
						class="text-lg text-tertiary-500 dark:text-primary-500"
						aria-hidden="true"
					></iconify-icon>
					<span class="text-lg font-bold">{monitor_service_health()}</span>
					<span
						class="text-xs font-semibold text-(--admin-text-muted)"
						data-testid="monitor-service-health-summary"
					>
						{healthSummaryText}
					</span>
					{#if rawServices.length > 0}
						<span class="inline-flex items-center gap-1" aria-hidden="true">
							{#each rawServices as svc (svc.name)}
								<span class="size-2 rounded-full {getServiceStatusDotClass(svc.status)}"></span>
							{/each}
						</span>
					{/if}
				</span>
				<span class="flex shrink-0 items-center gap-2 text-xs text-(--admin-text-muted)">
					{#if lastCheckedAt !== null}
						<span>{monitor_last_checked({ time: relativeTime(lastCheckedAt) })}</span>
					{/if}
					<iconify-icon
						icon="mdi:chevron-down"
						width="20"
						class="transition-transform duration-200 motion-reduce:transition-none {serviceHealthOpen
							? 'rotate-180'
							: ''}"
						aria-hidden="true"
					></iconify-icon>
				</span>
			</button>

			<div id={serviceHealthPanelId} class="mt-4" hidden={!serviceHealthOpen}>
				{#if serviceHealthOpen}
					{#if services.length > 0}
						<div class="overflow-x-auto">
							<table class={SMART_TABLE}>
								<thead class={SMART_TABLE_THEAD}>
									<tr>
										<th scope="col" class="{SMART_TABLE_TH} text-start">
											{monitor_service()}
										</th>
										<th scope="col" class="{SMART_TABLE_TH} text-start">
											{monitor_status()}
										</th>
										<th scope="col" class="{SMART_TABLE_TH} hidden text-start sm:table-cell">
											{monitor_init_time()}
										</th>
										<th scope="col" class="{SMART_TABLE_TH} hidden text-start md:table-cell">
											{monitor_failures()}
										</th>
										<th
											scope="col"
											class="{SMART_TABLE_TH} hidden border-e-0! text-start lg:table-cell"
										>
											{monitor_message()}
										</th>
									</tr>
								</thead>
								<tbody class="divide-y divide-(--admin-border-subtle)">
									{#each services as svc (svc.name)}
										{const badge = $derived(getServiceStatusBadge(svc.status))}
										<tr class={SMART_TABLE_ROW_HOVER}>
											<td class="px-2 py-2 font-medium">{svc.name}</td>
											<td class="px-2 py-2">
												<Badge size="sm" {...badge}>{statusLabel(svc.status)}</Badge>
											</td>
											<td class="hidden py-2 text-(--admin-text-muted) sm:table-cell">
												{svc.initDuration != null ? `${svc.initDuration}ms` : '--'}
											</td>
											<td class="hidden py-2 md:table-cell">
												{svc.failures > 0 ? svc.failures : '0'}
											</td>
											<td
												class="hidden max-w-50 truncate py-2 text-xs text-(--admin-text-muted) lg:table-cell"
											>
												{svc.message || '--'}
											</td>
										</tr>
									{/each}
								</tbody>
							</table>
						</div>
					{:else}
						<p class="text-sm italic text-(--admin-text-muted)">
							{monitor_system_is()}
							{data.systemState.overallState || monitor_unknown()}.
						</p>
					{/if}
				{/if}
			</div>
		</AdminCard>

		<!-- Security Feed, Webhooks & Quick Links -->
		<div class="grid grid-cols-1 gap-3 sm:gap-4 lg:grid-cols-3">
			<AdminCard class="p-4 sm:p-5 lg:col-span-2" data-testid="monitor-security-feed">
				<div class="mb-4 flex flex-wrap items-center justify-between gap-2">
					<h2 class="text-base font-bold">{monitor_security_feed()}</h2>
					<Button
						variant="ghost"
						size="sm"
						href="/config/audit-logs"
						class="min-h-10 sm:min-h-8"
						data-preload="hover"
						data-testid="monitor-view-logs"
					>
						{monitor_view_all_logs()}
					</Button>
				</div>
				<div class="space-y-3">
					{#if security.recentIncidents.length > 0}
						{#each security.recentIncidents as incident (incident.id)}
							{const threat = $derived(getThreatBadgeProps(incident.threatLevel))}
							<div
								class="flex items-center gap-3 rounded border-s-4 border-error-500 bg-(--admin-bg-chip) p-3"
							>
								<iconify-icon
									icon="mdi:alert-decagram"
									class="text-xl text-error-500"
									aria-hidden="true"
								></iconify-icon>
								<div class="flex-1 min-w-0">
									<div class="flex flex-wrap items-center gap-2">
										<span class="truncate text-sm font-bold">
											{incident.clientIp || monitor_unknown()}
										</span>
										<Badge size="sm" {...threat}>{incident.threatLevel}</Badge>
									</div>
									<p class="truncate text-xs text-(--admin-text-muted)">
										{monitor_indicators()}: {incident.indicatorCount} · {monitor_actions()}:
										{incident.responseActions.length > 0
											? incident.responseActions.join(', ')
											: '--'}
									</p>
								</div>
								<span
									class="shrink-0 text-xs text-(--admin-text-muted)"
									title={formatDateTime(incident.timestamp)}
								>
									{relativeTime(incident.timestamp)}
								</span>
							</div>
						{/each}
					{:else}
						<div class="py-6 text-center italic text-(--admin-text-muted)">
							<iconify-icon
								icon="mdi:shield-check"
								width="40"
								class="mb-1"
								aria-hidden="true"
							></iconify-icon>
							<p class="text-xs">{monitor_all_secured()}</p>
						</div>
					{/if}
				</div>
			</AdminCard>

			<div class="flex flex-col gap-3 sm:gap-4">
				<AdminCard class="p-4 sm:p-5" data-testid="monitor-card-webhooks">
					<h2 class="mb-3 text-base font-bold">{monitor_webhook_status()}</h2>
					<div class="space-y-3">
						<div class="flex items-center justify-between text-sm">
							<span class="text-(--admin-text-muted)">{monitor_active_hooks()}</span>
							<span class="font-bold">{webhooks.active} / {webhooks.total}</span>
						</div>
						<div
							class="h-1.5 w-full overflow-hidden rounded-full bg-(--admin-bg-chip)"
							role="progressbar"
							aria-valuemin="0"
							aria-valuemax="100"
							aria-valuenow={webhookPercent}
							aria-label={monitor_active_hooks()}
						>
							<div class="h-full {webhookBarClass}" style="width: {webhookPercent}%"></div>
						</div>
						<div class="flex items-center justify-between text-sm">
							<span class="text-(--admin-text-muted)">{monitor_failures()}</span>
							<span class="font-bold {webhooks.failures > 0 ? 'text-error-500' : ''}">
								{webhooks.failures}
							</span>
						</div>
					</div>
				</AdminCard>

				<AdminCard class="flex-1 p-4 sm:p-5" data-testid="monitor-quick-links">
					<h2 class="text-base font-bold">{monitor_quick_links()}</h2>
					<p class="mt-1 text-xs text-(--admin-text-muted)">{monitor_jump_tools()}</p>
					<nav class="mt-3 space-y-1" aria-label={monitor_quick_links()}>
						{#each quickLinks as link (link.href)}
							<a
								href={link.href}
								data-preload="hover"
								class="flex min-h-10 items-center justify-between gap-2 rounded px-2 py-1.5 text-sm font-medium transition-colors hover:bg-surface-500/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--admin-focus-ring)"
							>
								<span class="flex items-center gap-2">
									<iconify-icon
										icon={link.icon}
										class="text-lg text-tertiary-500 dark:text-primary-500"
										aria-hidden="true"
									></iconify-icon>
									{link.getLabel()}
								</span>
								<iconify-icon
									icon="mdi:chevron-right"
									class="text-(--admin-text-muted) rtl:-scale-x-100"
									aria-hidden="true"
								></iconify-icon>
							</a>
						{/each}
					</nav>
				</AdminCard>
			</div>
		</div>

		<!-- Cryptographic Audit Trail (collapsible) -->
		<AdminCard class="p-4 sm:p-5" data-testid="monitor-audit-trail">
			<div class="flex flex-wrap items-center justify-between gap-2">
				<button
					type="button"
					class="flex min-h-10 min-w-0 flex-1 items-center justify-between gap-3 rounded text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--admin-focus-ring)"
					aria-expanded={auditExpanded}
					aria-controls={auditPanelId}
					onclick={toggleAuditPanel}
					data-testid="monitor-audit-toggle"
				>
					<span class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
						<span class="text-base font-bold">{monitor_audit_trail()}</span>
						<span class="text-xs text-(--admin-text-muted)">{monitor_audit_trail_desc()}</span>
						<span class="text-xs font-semibold text-(--admin-text-muted)">
							{monitor_audit_record_count({ count: auditLogs.length })}
						</span>
					</span>
					<iconify-icon
						icon="mdi:chevron-down"
						width="20"
						class="shrink-0 transition-transform duration-200 motion-reduce:transition-none {auditExpanded
							? 'rotate-180'
							: ''}"
						aria-hidden="true"
					></iconify-icon>
				</button>
				<Button
					variant="ghost"
					size="sm"
					leadingIcon="mdi:download"
					href="/api/logs/download?type=latest&format=text"
					class="min-h-10 shrink-0 sm:min-h-8"
					data-testid="monitor-export-chain"
				>
					{monitor_export_chain()}
				</Button>
			</div>

			<div id={auditPanelId} class="mt-4" hidden={!auditExpanded}>
				{#if auditExpanded}
					{#if auditLogs.length > 0}
						<div class="overflow-x-auto">
							<table class={SMART_TABLE}>
								<thead class={SMART_TABLE_THEAD}>
									<tr class="text-xs font-bold uppercase text-(--admin-text-muted)">
										<th scope="col" class="{SMART_TABLE_TH} text-start">
											{monitor_audit_timestamp()}
										</th>
										<th scope="col" class="{SMART_TABLE_TH} text-start">{monitor_audit_user()}</th>
										<th scope="col" class="{SMART_TABLE_TH} text-start">{monitor_audit_event()}</th>
										<th scope="col" class="{SMART_TABLE_TH} text-start">
											{monitor_audit_result()}
										</th>
										<th scope="col" class="{SMART_TABLE_TH} hidden text-start md:table-cell">
											{monitor_audit_details()}
										</th>
										<th scope="col" class="{SMART_TABLE_TH} hidden text-end lg:table-cell">
											{monitor_audit_hash()}
										</th>
									</tr>
								</thead>
								<tbody class="divide-y divide-surface-200/30 dark:divide-surface-700/30">
									{#each auditLogs as log (log._id)}
										<tr class="{SMART_TABLE_ROW_HOVER} text-xs">
											<td class="{SMART_TABLE_TD} whitespace-nowrap">
												{formatDateTime(log.timestamp)}
											</td>
											<td class="{SMART_TABLE_TD} whitespace-nowrap font-medium">
												{log.actorEmail || 'system'}
											</td>
											<td class="{SMART_TABLE_TD} whitespace-nowrap">
												<span
													class="inline-flex items-center rounded-full bg-tertiary-500/10 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-tertiary-600 dark:bg-primary-500/10 dark:text-primary-400"
												>
													{log.eventType}
												</span>
											</td>
											<td class="{SMART_TABLE_TD} whitespace-nowrap">
												<Badge
													size="sm"
													variant={
														log.result === 'success'
															? 'success'
															: log.result === 'failure'
																? 'error'
																: 'warning'
													}
												>
													{log.result}
												</Badge>
											</td>
											<td
												class="{SMART_TABLE_TD} hidden max-w-xs align-top text-(--admin-text-muted) md:table-cell"
											>
												{#if
													log.details &&
													typeof log.details === 'object' &&
													Object.keys(log.details).length > 0
												}
													<details class="group">
														<summary
															class="cursor-pointer select-none truncate rounded text-start text-xs hover:text-(--admin-text-body) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--admin-focus-ring)"
														>
															{Object.keys(log.details).slice(0, 3).join(', ')}{Object.keys(
																log.details
															).length > 3
																? ` (+${Object.keys(log.details).length - 3})`
																: ''}
														</summary>
														<pre
															class="mt-1.5 max-h-40 overflow-auto rounded border border-(--admin-border-default) bg-(--admin-bg-chip) p-2 font-mono text-[11px] whitespace-pre-wrap text-(--admin-text-body)"
															>{JSON.stringify(log.details, null, 2)}</pre>
													</details>
												{:else if log.details}
													<span class="truncate">{String(log.details)}</span>
												{:else}
													<span>--</span>
												{/if}
											</td>
											<td
												class="{SMART_TABLE_TD} hidden whitespace-nowrap text-end font-mono text-xs text-(--admin-text-muted) lg:table-cell"
											>
												{log.chainHash || log.hash
													? String(log.chainHash || log.hash).substring(0, 12) + '...'
													: '--'}
											</td>
										</tr>
									{/each}
								</tbody>
							</table>
						</div>
					{:else}
						<div class="py-8 text-center text-(--admin-text-muted)">
							<iconify-icon
								icon="mdi:script-text-outline"
								width="32"
								class="mb-2"
								aria-hidden="true"
							></iconify-icon>
							<p>{monitor_audit_empty()}</p>
						</div>
					{/if}
				{/if}
			</div>
		</AdminCard>
	</div>
</AdminPageShell>
