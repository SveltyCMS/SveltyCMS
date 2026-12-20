<!--
@file src/routes/(app)/config/access-management/access-matrix.svelte
@component
**Visual Access Matrix & Effective Access Simulator**

Provides a Role x Collection permission matrix with expandable per-collection
field-level access controls (`hidden` / `read-only` / `editable`), row-level
access rule presets (`All entries` / `Own entries ($user._id)` / `Draft & Review only`),
and a live Effective Access Simulator panel.

@example
<AccessMatrix roleData={rolesData} {setRoleData} />

### Props
- `roleData` (`Role[]`): Draft role list owned by the parent Access Management page.
- `setRoleData` (`(roles: Role[]) => void`): Callback to update the parent role draft.

### Features:
- Role x Collection matrix for Read, Create, Update, Delete, and Publish permissions
- Expandable per-collection Field Access (`hidden` / `read-only` / `editable`) persisted to `FIELD_PERMISSIONS`
- Expandable per-collection Row-Rule presets (`All entries`, `Own entries ($user._id)`, `Draft & Review only`) persisted to `ACCESS_RULES`
- Live Effective Access Simulator previewing compiled row filters and readable/writable fields
- WCAG 2.2 AA accessible names, logical RTL/LTR spacing, status-shade compliant
-->

<script lang="ts">
	import AdminCard from '@components/admin-card.svelte';
	import Badge from '@components/ui/badge.svelte';
	import Button from '@components/ui/button.svelte';
	import Checkbox from '@components/ui/checkbox.svelte';
	import Input from '@components/ui/input.svelte';
	import Select from '@components/ui/select.svelte';
	import {
		SMART_TABLE,
		SMART_TABLE_ROW_HOVER,
		SMART_TABLE_TD,
		SMART_TABLE_TH,
		SMART_TABLE_THEAD
	} from '@components/ui/smart-table/chrome';
	import { fetchApi } from '@utils/http-client';
	import { deepClone } from '@utils/native-utils';
	import { toast } from '@src/stores/toast.svelte.ts';
	import {
		access_matrix_badge_admin,
		access_matrix_badge_admin_bypass,
		access_matrix_badge_write_locked,
		access_matrix_col_collection,
		access_matrix_collapse_rules_aria,
		access_matrix_description,
		access_matrix_expand_rules_aria,
		access_matrix_field_access_heading,
		access_matrix_filter_aria,
		access_matrix_filter_placeholder,
		access_matrix_full_access,
		access_matrix_heading,
		access_matrix_loading,
		access_matrix_no_matches,
		access_matrix_no_non_admin_roles,
		access_matrix_no_schema_fields,
		access_matrix_reset_policies,
		access_matrix_reset_policies_aria,
		access_matrix_row_preset_heading,
		access_matrix_row_presets_aria,
		access_matrix_save_policies_aria,
		access_matrix_simulator_collection_actions,
		access_matrix_simulator_collection_placeholder,
		access_matrix_simulator_description,
		access_matrix_simulator_field_access,
		access_matrix_simulator_heading,
		access_matrix_simulator_no_fields,
		access_matrix_simulator_role_placeholder,
		access_matrix_simulator_row_filters,
		access_matrix_simulator_user_id_placeholder,
		button_retry
	} from '@src/paraglide/messages';
	import { page } from '$app/state';
	import { onMount } from 'svelte';
	import type { Role } from '@src/databases/auth/types';

	interface Props {
		roleData: Role[];
		setRoleData: (roles: Role[]) => void;
	}

	const { roleData, setRoleData }: Props = $props();

	interface MatrixField {
		name: string;
		label: string;
	}

	interface MatrixCollection {
		key: string;
		name: string;
		icon: string;
		fields: MatrixField[];
	}

	interface StructuredFieldRule {
		read?: string[];
		write?: string[];
		locked?: boolean;
	}

	type FieldRuleEntry = string[] | StructuredFieldRule;
	type FieldPermissionsMap = Record<string, Record<string, FieldRuleEntry>>;

	type AccessRuleScalar = string | number | boolean;
	type AccessRuleValue = AccessRuleScalar | AccessRuleScalar[];
	interface AccessRuleEntry {
		read?: Record<string, AccessRuleValue>;
		create?: Record<string, AccessRuleValue>;
		update?: Record<string, AccessRuleValue>;
		delete?: Record<string, AccessRuleValue>;
	}
	type AccessRulesMap = Record<string, Record<string, AccessRuleEntry>>;

	type FieldAccessMode = 'hidden' | 'read-only' | 'editable';
	type RowRulePreset = 'all' | 'own' | 'draft_review' | 'custom';

	interface MatrixActionDef {
		id: 'read' | 'create' | 'update' | 'delete' | 'publish';
		shortLabel: string;
		label: string;
		permId: string;
		fallbackPermIds?: string[];
	}

	const MATRIX_ACTIONS: readonly MatrixActionDef[] = [
		{ id: 'read', shortLabel: 'R', label: 'Read', permId: 'collection:read' },
		{
			id: 'create',
			shortLabel: 'C',
			label: 'Create',
			permId: 'collection:create',
			fallbackPermIds: ['collection:write']
		},
		{
			id: 'update',
			shortLabel: 'U',
			label: 'Update',
			permId: 'collection:update',
			fallbackPermIds: ['collection:write']
		},
		{ id: 'delete', shortLabel: 'D', label: 'Delete', permId: 'collection:delete' },
		{ id: 'publish', shortLabel: 'P', label: 'Publish', permId: 'content:publish' }
	];

	const ROW_PRESET_OPTIONS: Array<{ value: RowRulePreset; label: string }> = [
		{ value: 'all', label: 'All entries' },
		{ value: 'own', label: 'Own entries ($user._id)' },
		{ value: 'draft_review', label: 'Draft & Review only' }
	];

	const FIELD_MODE_OPTIONS: Array<{ value: FieldAccessMode; label: string }> = [
		{ value: 'editable', label: 'Editable' },
		{ value: 'read-only', label: 'Read-only' },
		{ value: 'hidden', label: 'Hidden' }
	];

	// State
	let collections = $state<MatrixCollection[]>([]);
	let loading = $state(true);
	let loadError = $state<string | null>(null);
	let searchQuery = $state('');

	let fieldPermissions = $state<FieldPermissionsMap>({});
	let accessRules = $state<AccessRulesMap>({});
	let savedFieldPermissions: FieldPermissionsMap = {};
	let savedAccessRules: AccessRulesMap = {};
	let policiesDirty = $state(false);
	let savingPolicies = $state(false);

	let expandedCollections = $state<Record<string, boolean>>({});
	let detailRoleByCollection = $state<Record<string, string>>({});

	// Simulator state
	let simRoleId = $state('');
	let simCollectionKey = $state('');
	let simUserId = $state('user_sim_01');

	const roles = $derived<Role[]>(Array.isArray(roleData) ? roleData : []);
	const nonAdminRoles = $derived(roles.filter((r) => !r.isAdmin));

	const filteredCollections = $derived.by(() => {
		const q = searchQuery.trim().toLowerCase();
		if (!q) return collections;
		return collections.filter(
			(col) => col.name.toLowerCase().includes(q) || col.key.toLowerCase().includes(q)
		);
	});

	// Keep simulator defaults synced once roles/collections arrive
	$effect(() => {
		if (!simRoleId && roles.length > 0) {
			const preferred = nonAdminRoles[0] ?? roles[0];
			if (preferred) simRoleId = String(preferred._id);
		}
		if (!simCollectionKey && collections.length > 0) {
			simCollectionKey = collections[0].key;
		}
	});

	function normalizeCollectionList(raw: unknown): MatrixCollection[] {
		const list = Array.isArray(raw)
			? raw
			: raw &&
				  typeof raw === 'object' &&
				  Array.isArray((raw as { collections?: unknown[] }).collections)
				? (raw as { collections: unknown[] }).collections
				: [];

		const out: MatrixCollection[] = [];
		for (const item of list) {
			if (!item || typeof item !== 'object') continue;
			const rec = item as Record<string, unknown>;
			const key = String(rec.name ?? rec._id ?? '').trim();
			if (!key) continue;
			const label = String(rec.label ?? rec.name ?? key);
			const icon = typeof rec.icon === 'string' && rec.icon ? rec.icon : 'mdi:database-outline';
			const rawFields = Array.isArray(rec.fields) ? rec.fields : [];
			const fields: MatrixField[] = [];
			const seen = new Set<string>();
			for (const f of rawFields) {
				if (!f || typeof f !== 'object') continue;
				const fRec = f as Record<string, unknown>;
				const fName = String(fRec.db_fieldName ?? fRec.name ?? '').trim();
				if (!fName || seen.has(fName)) continue;
				seen.add(fName);
				fields.push({
					name: fName,
					label: String(fRec.label ?? fName)
				});
			}
			out.push({ key, name: label, icon, fields });
		}
		return out.sort((a, b) => a.name.localeCompare(b.name));
	}

	async function loadMatrixData(): Promise<void> {
		loading = true;
		loadError = null;
		try {
			const [colRes, settingsRes] = await Promise.all([
				fetchApi<unknown>('/api/collections?includeFields=true'),
				fetchApi<Record<string, unknown>>('/api/settings/all')
			]);

			if (colRes.success) {
				collections = normalizeCollectionList(colRes.data);
			} else {
				loadError = colRes.message || 'Failed to load collections.';
			}

			if (settingsRes.success) {
				const rawSettings = settingsRes as unknown as {
					values?: { private?: Record<string, unknown> };
					data?: {
						values?: { private?: Record<string, unknown> };
						private?: Record<string, unknown>;
					};
				};
				const priv =
					rawSettings.values?.private ??
					rawSettings.data?.values?.private ??
					rawSettings.data?.private ??
					{};

				const rawFp = priv.FIELD_PERMISSIONS;
				const parsedFp =
					rawFp && typeof rawFp === 'object' && !Array.isArray(rawFp)
						? (deepClone(rawFp) as FieldPermissionsMap)
						: {};

				const rawAr = priv.ACCESS_RULES;
				const parsedAr =
					rawAr && typeof rawAr === 'object' && !Array.isArray(rawAr)
						? (deepClone(rawAr) as AccessRulesMap)
						: {};

				fieldPermissions = parsedFp;
				accessRules = parsedAr;
				savedFieldPermissions = deepClone(parsedFp);
				savedAccessRules = deepClone(parsedAr);
				policiesDirty = false;
			}
		} catch (err) {
			loadError = err instanceof Error ? err.message : 'Failed to load access matrix data.';
		} finally {
			loading = false;
		}
	}

	onMount(() => {
		void loadMatrixData();
	});

	// --- Role x Collection permission helpers ---
	function roleHasAction(role: Role, action: MatrixActionDef): boolean {
		if (role.isAdmin) return true;
		const perms = Array.isArray(role.permissions) ? role.permissions : [];
		if (perms.includes(action.permId)) return true;
		if (action.fallbackPermIds) {
			return action.fallbackPermIds.some((id) => perms.includes(id));
		}
		return false;
	}

	function toggleRoleAction(role: Role, action: MatrixActionDef, checked: boolean): void {
		if (role.isAdmin) return;
		const updatedRoles = roles.map((r) => {
			if (r._id !== role._id) return r;
			const current = new Set<string>(Array.isArray(r.permissions) ? r.permissions : []);
			if (checked) {
				current.add(action.permId);
			} else {
				current.delete(action.permId);
				// Also clear broad fallback when explicitly revoking create/update
				if (action.fallbackPermIds) {
					for (const fb of action.fallbackPermIds) current.delete(fb);
				}
			}
			return { ...r, permissions: Array.from(current) };
		});
		setRoleData(updatedRoles);
	}

	// --- Row-Rule preset helpers ---
	function getRoleKey(role: Role): string {
		return String(role._id);
	}

	function detectRowPreset(collectionKey: string, roleKey: string): RowRulePreset {
		const readRule = accessRules[collectionKey]?.[roleKey]?.read;
		if (!readRule || Object.keys(readRule).length === 0) return 'all';
		const keys = Object.keys(readRule);
		if (
			keys.length === 1 &&
			(readRule.createdBy === '$user._id' || readRule.authorId === '$user._id')
		) {
			return 'own';
		}
		if (
			keys.length === 1 &&
			Array.isArray(readRule.status) &&
			readRule.status.length === 2 &&
			readRule.status.includes('draft') &&
			readRule.status.includes('review')
		) {
			return 'draft_review';
		}
		return 'custom';
	}

	function applyRowPreset(collectionKey: string, roleKey: string, preset: RowRulePreset): void {
		const next = deepClone(accessRules);
		if (preset === 'all') {
			if (next[collectionKey]?.[roleKey]) {
				delete next[collectionKey][roleKey].read;
				if (Object.keys(next[collectionKey][roleKey]).length === 0) {
					delete next[collectionKey][roleKey];
				}
				if (Object.keys(next[collectionKey]).length === 0) {
					delete next[collectionKey];
				}
			}
		} else if (preset === 'own') {
			next[collectionKey] ??= {};
			next[collectionKey][roleKey] = {
				...next[collectionKey][roleKey],
				read: { createdBy: '$user._id' }
			};
		} else if (preset === 'draft_review') {
			next[collectionKey] ??= {};
			next[collectionKey][roleKey] = {
				...next[collectionKey][roleKey],
				read: { status: ['draft', 'review'] }
			};
		}
		accessRules = next;
		policiesDirty = true;
	}

	// --- Field Access helpers ---
	function getFieldMode(
		collectionKey: string,
		roleKey: string,
		fieldName: string
	): FieldAccessMode {
		const rule = fieldPermissions[collectionKey]?.[roleKey];
		if (!rule) return 'editable';

		if (Array.isArray(rule)) {
			if (rule.length === 0) return 'editable';
			return rule.includes(fieldName) ? 'editable' : 'hidden';
		}

		const canRead =
			!Array.isArray(rule.read) || rule.read.length === 0 || rule.read.includes(fieldName);
		if (!canRead) return 'hidden';

		if (rule.locked === true) return 'read-only';
		const canWrite = !Array.isArray(rule.write) || rule.write.includes(fieldName);
		return canWrite ? 'editable' : 'read-only';
	}

	function setFieldMode(
		collection: MatrixCollection,
		roleKey: string,
		fieldName: string,
		mode: FieldAccessMode
	): void {
		const allFieldNames = collection.fields.map((f) => f.name);
		const modes = new Map<string, FieldAccessMode>();
		for (const fn of allFieldNames) {
			modes.set(fn, fn === fieldName ? mode : getFieldMode(collection.key, roleKey, fn));
		}

		const readable: string[] = [];
		const writable: string[] = [];
		let allEditable = true;
		for (const fn of allFieldNames) {
			const m = modes.get(fn) ?? 'editable';
			if (m !== 'editable') allEditable = false;
			if (m === 'editable' || m === 'read-only') readable.push(fn);
			if (m === 'editable') writable.push(fn);
		}

		const next = deepClone(fieldPermissions);
		if (allEditable) {
			if (next[collection.key]) {
				delete next[collection.key][roleKey];
				if (Object.keys(next[collection.key]).length === 0) {
					delete next[collection.key];
				}
			}
		} else {
			next[collection.key] ??= {};
			const structured: StructuredFieldRule = {};
			if (readable.length < allFieldNames.length) {
				structured.read = readable;
			}
			if (writable.length < allFieldNames.length) {
				structured.write = writable;
			}
			if (writable.length === 0 && allFieldNames.length > 0) {
				structured.locked = true;
			}
			next[collection.key][roleKey] = structured;
		}

		fieldPermissions = next;
		policiesDirty = true;
	}

	function getSelectedDetailRole(collectionKey: string): string {
		const existing = detailRoleByCollection[collectionKey];
		if (existing && nonAdminRoles.some((r) => getRoleKey(r) === existing)) return existing;
		return nonAdminRoles[0] ? getRoleKey(nonAdminRoles[0]) : '';
	}

	function toggleCollectionExpand(collectionKey: string): void {
		expandedCollections = {
			...expandedCollections,
			[collectionKey]: !expandedCollections[collectionKey]
		};
	}

	// --- Persist FIELD_PERMISSIONS & ACCESS_RULES ---
	async function savePolicies(): Promise<void> {
		if (savingPolicies || !policiesDirty) return;
		savingPolicies = true;
		try {
			const res = await fetchApi('/api/settings/all', {
				method: 'POST',
				body: JSON.stringify({
					FIELD_PERMISSIONS: $state.snapshot(fieldPermissions),
					ACCESS_RULES: $state.snapshot(accessRules)
				})
			});
			if (res.success) {
				savedFieldPermissions = deepClone($state.snapshot(fieldPermissions));
				savedAccessRules = deepClone($state.snapshot(accessRules));
				policiesDirty = false;
				toast.success('Field permissions and row access rules saved.');
			} else {
				toast.error(res.message || 'Failed to save access policies.');
			}
		} catch (err) {
			toast.error(err instanceof Error ? err.message : 'Network error saving access policies.');
		} finally {
			savingPolicies = false;
		}
	}

	function resetPolicies(): void {
		fieldPermissions = deepClone(savedFieldPermissions);
		accessRules = deepClone(savedAccessRules);
		policiesDirty = false;
		toast.info('Unsaved field & row policy changes discarded.');
	}

	// --- Effective Access Simulator (live draft evaluation) ---
	function resolveRuleValue(
		value: AccessRuleValue,
		userId: string,
		roleKey: string,
		tenantId: string
	): unknown {
		const resolveScalar = (s: AccessRuleScalar): AccessRuleScalar => {
			if (typeof s !== 'string') return s;
			if (s === '$user._id') return userId;
			if (s === '$user.role') return roleKey;
			if (s === '$tenant.id') return tenantId;
			return s;
		};
		if (Array.isArray(value)) {
			return { $in: value.map(resolveScalar) };
		}
		return resolveScalar(value);
	}

	function compileSimulatedRowFilter(
		rule: Record<string, AccessRuleValue> | undefined,
		userId: string,
		roleKey: string,
		tenantId: string
	): Record<string, unknown> | null {
		if (!rule) return null;
		const entries = Object.entries(rule);
		if (entries.length === 0) return null;
		const out: Record<string, unknown> = {};
		for (const [k, v] of entries) {
			out[k] = resolveRuleValue(v, userId, roleKey, tenantId);
		}
		return out;
	}

	const simulatedAccess = $derived.by(() => {
		const role = roles.find((r) => String(r._id) === simRoleId) ?? null;
		const collection = collections.find((c) => c.key === simCollectionKey) ?? null;
		if (!role || !collection) return null;

		const roleKey = getRoleKey(role);
		const tenantId = String((page.data as { tenantId?: string } | undefined)?.tenantId ?? 'global');
		const actions = MATRIX_ACTIONS.map((a) => ({
			...a,
			allowed: roleHasAction(role, a)
		}));

		if (role.isAdmin) {
			return {
				role,
				collection,
				isAdmin: true,
				actions,
				rowFilters: {
					read: null,
					create: null,
					update: null,
					delete: null
				},
				locked: false,
				fields: collection.fields.map((f) => ({
					...f,
					mode: 'editable' as FieldAccessMode
				}))
			};
		}

		const entry = accessRules[collection.key]?.[roleKey];
		const readRule = entry?.read;
		const createRule = entry?.create;
		const updateRule = entry?.update ?? entry?.read;
		const deleteRule = entry?.delete ?? entry?.update ?? entry?.read;

		const fpRule = fieldPermissions[collection.key]?.[roleKey];
		const locked = Boolean(fpRule && !Array.isArray(fpRule) && fpRule.locked === true);

		return {
			role,
			collection,
			isAdmin: false,
			actions,
			rowFilters: {
				read: compileSimulatedRowFilter(readRule, simUserId || 'user_sim_01', roleKey, tenantId),
				create: compileSimulatedRowFilter(
					createRule,
					simUserId || 'user_sim_01',
					roleKey,
					tenantId
				),
				update: compileSimulatedRowFilter(
					updateRule,
					simUserId || 'user_sim_01',
					roleKey,
					tenantId
				),
				delete: compileSimulatedRowFilter(deleteRule, simUserId || 'user_sim_01', roleKey, tenantId)
			},
			locked,
			fields: collection.fields.map((f) => ({
				...f,
				mode: getFieldMode(collection.key, roleKey, f.name)
			}))
		};
	});

	const roleSelectOptions = $derived(
		roles.map((r) => ({
			value: String(r._id),
			label: r.isAdmin ? `${r.name} (Admin)` : r.name
		}))
	);

	const nonAdminRoleSelectOptions = $derived(
		nonAdminRoles.map((r) => ({
			value: getRoleKey(r),
			label: r.name
		}))
	);

	const collectionSelectOptions = $derived(
		collections.map((c) => ({
			value: c.key,
			label: c.name
		}))
	);
</script>

<div class="flex flex-col gap-4" data-testid="access-matrix-panel">
	<!-- Toolbar -->
	<div class="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
		<div class="flex flex-col gap-1">
			<h2 class="text-base font-semibold text-(--admin-text-heading)">
				{access_matrix_heading()}
			</h2>
			<p class="text-xs text-(--admin-text-muted)">
				{access_matrix_description()}
			</p>
		</div>

		<div class="flex flex-wrap items-center gap-2">
			<div class="w-full sm:w-56">
				<Input
					bind:value={searchQuery}
					placeholder={access_matrix_filter_placeholder()}
					aria-label={access_matrix_filter_aria()}
					data-testid="access-matrix-search"
				/>
			</div>
			{#if policiesDirty}
				<Button
					variant="ghost"
					size="sm"
					onclick={resetPolicies}
					disabled={savingPolicies}
					aria-label={access_matrix_reset_policies_aria()}
					data-testid="access-matrix-reset-policies"
				>
					{access_matrix_reset_policies()}
				</Button>
			{/if}
			<Button
				variant="primary"
				size="sm"
				onclick={savePolicies}
				disabled={!policiesDirty || savingPolicies}
				aria-label={access_matrix_save_policies_aria()}
				data-testid="access-matrix-save-policies"
			>
				{savingPolicies ? 'Saving...' : 'Save Field & Row Policies'}
			</Button>
		</div>
	</div>

	{#if loadError}
		<div
			class="flex items-center justify-between gap-3 rounded-lg border border-error-500/30 bg-error-500/10 p-3 text-sm text-(--admin-text-body)"
			role="alert"
		>
			<span>{loadError}</span>
			<Button variant="surface" size="sm" onclick={loadMatrixData}>{button_retry()}</Button>
		</div>
	{/if}

	<!-- Role x Collection Matrix -->
	<div class="overflow-x-auto rounded-lg border border-(--admin-border-default)">
		<table class={SMART_TABLE} data-testid="access-matrix-table">
			<thead class={SMART_TABLE_THEAD}>
				<tr>
					<th scope="col" class="{SMART_TABLE_TH} text-start min-w-52">
						{access_matrix_col_collection()}
					</th>
					{#each roles as role (role._id)}
						<th scope="col" class="{SMART_TABLE_TH} text-start min-w-44">
							<div class="flex items-center gap-1.5">
								<span class="font-semibold text-(--admin-text-heading)">{role.name}</span>
								{#if role.isAdmin}
									<Badge variant="tertiary" preset="tonal" size="sm">
										{access_matrix_badge_admin()}
									</Badge>
								{/if}
							</div>
							<div
								class="mt-1 flex items-center gap-2 text-[10px] font-medium text-(--admin-text-muted)"
							>
								{#each MATRIX_ACTIONS as action (action.id)}
									<span class="w-5 text-center" title={action.label}>{action.shortLabel}</span>
								{/each}
							</div>
						</th>
					{/each}
				</tr>
			</thead>
			<tbody>
				{#if loading}
					<tr>
						<td
							colspan={roles.length + 1}
							class="{SMART_TABLE_TD} py-8 text-center text-sm text-(--admin-text-muted)"
						>
							{access_matrix_loading()}
						</td>
					</tr>
				{:else if filteredCollections.length === 0}
					<tr>
						<td
							colspan={roles.length + 1}
							class="{SMART_TABLE_TD} py-8 text-center text-sm text-(--admin-text-muted)"
						>
							{access_matrix_no_matches()}
						</td>
					</tr>
				{:else}
					{#each filteredCollections as col (col.key)}
						{const isExpanded = $derived(Boolean(expandedCollections[col.key]))}
						{const activeRoleKey = $derived(getSelectedDetailRole(col.key))}
						<tr class={SMART_TABLE_ROW_HOVER} data-testid="access-matrix-row-{col.key}">
							<th scope="row" class="{SMART_TABLE_TD} text-start font-medium">
								<div class="flex items-center gap-2">
									<Button
										variant="ghost"
										size="sm"
										onclick={() => toggleCollectionExpand(col.key)}
										aria-expanded={isExpanded}
										aria-label={isExpanded
											? access_matrix_collapse_rules_aria({ collection: col.name })
											: access_matrix_expand_rules_aria({ collection: col.name })}
										data-testid="access-matrix-expand-{col.key}"
										class="min-h-9 min-w-9 p-1.5"
									>
										<iconify-icon
											icon={isExpanded ? 'mdi:chevron-down' : 'mdi:chevron-right'}
											width="18"
											height="18"
											aria-hidden="true"
											class="rtl:-scale-x-100"
										></iconify-icon>
									</Button>
									<iconify-icon
										icon={col.icon}
										width="18"
										height="18"
										aria-hidden="true"
										class="shrink-0 text-tertiary-500"
									></iconify-icon>
									<div class="flex flex-col">
										<span class="text-sm font-semibold text-(--admin-text-heading)">
											{col.name}
										</span>
										<span class="text-xs text-(--admin-text-muted)">
											{col.fields.length}
											{col.fields.length === 1 ? 'field' : 'fields'}
										</span>
									</div>
								</div>
							</th>

							{#each roles as role (role._id)}
								<td class={SMART_TABLE_TD}>
									{#if role.isAdmin}
										<Badge variant="success" preset="tonal" size="sm">
											{access_matrix_full_access()}
										</Badge>
									{:else}
										<div class="flex items-center gap-2">
											{#each MATRIX_ACTIONS as action (action.id)}
												<Checkbox
													checked={roleHasAction(role, action)}
													size="sm"
													hideLabel={true}
													label="{action.label} permission for {role.name} on {col.name}"
													onchange={(checked) => toggleRoleAction(role, action, checked)}
												/>
											{/each}
										</div>
									{/if}
								</td>
							{/each}
						</tr>

						{#if isExpanded}
							<tr class="bg-(--admin-bg-subtle)" data-testid="access-matrix-detail-{col.key}">
								<td colspan={roles.length + 1} class="p-4">
									{#if nonAdminRoles.length === 0}
										<p class="text-xs text-(--admin-text-muted)">
											{access_matrix_no_non_admin_roles()}
										</p>
									{:else}
										<div class="flex flex-col gap-4">
											<!-- Detail header: role selector + row-rule preset -->
											<div class="grid grid-cols-1 gap-3 md:grid-cols-2">
												<Select
													label="Configure Role Policy"
													value={activeRoleKey}
													options={nonAdminRoleSelectOptions}
													onchange={(val) => {
														detailRoleByCollection = {
															...detailRoleByCollection,
															[col.key]: val
														};
													}}
													data_testid="access-matrix-detail-role-{col.key}"
												/>

												<div class="flex flex-col gap-1.5">
													<span class="text-xs font-medium text-(--admin-text-body)">
														{access_matrix_row_preset_heading()}
													</span>
													<div
														class="flex flex-wrap gap-2"
														role="group"
														aria-label={access_matrix_row_presets_aria({ collection: col.name })}
													>
														{#each ROW_PRESET_OPTIONS as preset (preset.value)}
															{const currentPreset = $derived(
																detectRowPreset(col.key, activeRoleKey)
															)}
															<Button
																variant={currentPreset === preset.value ? 'primary' : 'surface'}
																size="sm"
																onclick={() => applyRowPreset(col.key, activeRoleKey, preset.value)}
																aria-pressed={currentPreset === preset.value}
																data-testid="access-matrix-preset-{col.key}-{preset.value}"
															>
																{preset.label}
															</Button>
														{/each}
													</div>
												</div>
											</div>

											<!-- Per-field access controls -->
											<div class="flex flex-col gap-2">
												<span class="text-xs font-medium text-(--admin-text-body)">
													{access_matrix_field_access_heading({ count: col.fields.length })}
												</span>
												{#if col.fields.length === 0}
													<p class="text-xs text-(--admin-text-muted)">
														{access_matrix_no_schema_fields()}
													</p>
												{:else}
													<div class="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
														{#each col.fields as field (field.name)}
															{const mode = $derived(
																getFieldMode(col.key, activeRoleKey, field.name)
															)}
															<div
																class="flex items-center justify-between gap-2 rounded-lg border border-(--admin-border-default) bg-(--admin-bg-card) px-3 py-2"
															>
																<div class="min-w-0 flex-1">
																	<p
																		class="truncate text-xs font-semibold text-(--admin-text-heading)"
																	>
																		{field.label}
																	</p>
																	<p
																		class="truncate font-mono text-[11px] text-(--admin-text-muted)"
																	>
																		{field.name}
																	</p>
																</div>
																<div class="w-32 shrink-0">
																	<Select
																		size="sm"
																		value={mode}
																		options={FIELD_MODE_OPTIONS}
																		onchange={(val) =>
																			setFieldMode(
																				col,
																				activeRoleKey,
																				field.name,
																				val as FieldAccessMode
																			)}
																		data_testid="access-matrix-field-{col.key}-{field.name}"
																	/>
																</div>
															</div>
														{/each}
													</div>
												{/if}
											</div>
										</div>
									{/if}
								</td>
							</tr>
						{/if}
					{/each}
				{/if}
			</tbody>
		</table>
	</div>

	<!-- Effective Access Simulator -->
	<AdminCard class="p-4" data-testid="effective-access-simulator">
		<div class="flex flex-col gap-4">
			<div class="flex flex-col gap-1">
				<div class="flex items-center gap-2">
					<iconify-icon
						icon="mdi:shield-search"
						width="20"
						height="20"
						aria-hidden="true"
						class="text-tertiary-500"
					></iconify-icon>
					<h3 class="text-sm font-semibold text-(--admin-text-heading)">
						{access_matrix_simulator_heading()}
					</h3>
				</div>
				<p class="text-xs text-(--admin-text-muted)">
					{access_matrix_simulator_description()}
				</p>
			</div>

			<div class="grid grid-cols-1 gap-3 sm:grid-cols-3">
				<Select
					label="Role"
					bind:value={simRoleId}
					options={roleSelectOptions}
					placeholder={access_matrix_simulator_role_placeholder()}
					data_testid="simulator-role-select"
				/>
				<Select
					label="Collection"
					bind:value={simCollectionKey}
					options={collectionSelectOptions}
					placeholder={access_matrix_simulator_collection_placeholder()}
					data_testid="simulator-collection-select"
				/>
				<Input
					label="Simulated $user._id"
					bind:value={simUserId}
					placeholder={access_matrix_simulator_user_id_placeholder()}
					data-testid="simulator-user-id"
				/>
			</div>

			{#if simulatedAccess}
				<div class="grid grid-cols-1 gap-4 lg:grid-cols-2">
					<!-- Compiled Permissions + Row Filters -->
					<div
						class="flex flex-col gap-3 rounded-lg border border-(--admin-border-default) bg-(--admin-bg-subtle) p-3"
					>
						<div class="flex flex-wrap items-center gap-1.5">
							<span class="me-1 text-xs font-semibold text-(--admin-text-heading)">
								{access_matrix_simulator_collection_actions()}
							</span>
							{#each simulatedAccess.actions as act (act.id)}
								<Badge variant={act.allowed ? 'success' : 'error'} preset="tonal" size="sm">
									{act.label}: {act.allowed ? 'Allow' : 'Deny'}
								</Badge>
							{/each}
						</div>

						<div class="flex flex-col gap-1.5">
							<span class="text-xs font-semibold text-(--admin-text-heading)">
								{access_matrix_simulator_row_filters()}
							</span>
							<pre
								class="overflow-x-auto rounded-md border border-(--admin-border-default) bg-(--admin-bg-card) p-2.5 font-mono text-xs text-(--admin-text-body)"
								data-testid="simulator-row-filters">{JSON.stringify(
									simulatedAccess.rowFilters,
									null,
									2
								)}</pre>
						</div>
					</div>

					<!-- Effective Field Access -->
					<div
						class="flex flex-col gap-3 rounded-lg border border-(--admin-border-default) bg-(--admin-bg-subtle) p-3"
					>
						<div class="flex items-center justify-between gap-2">
							<span class="text-xs font-semibold text-(--admin-text-heading)">
								{access_matrix_simulator_field_access()}
							</span>
							{#if simulatedAccess.locked}
								<Badge variant="warning" preset="tonal" size="sm">
									{access_matrix_badge_write_locked()}
								</Badge>
							{:else if simulatedAccess.isAdmin}
								<Badge variant="tertiary" preset="tonal" size="sm">
									{access_matrix_badge_admin_bypass()}
								</Badge>
							{/if}
						</div>

						{#if simulatedAccess.fields.length === 0}
							<p class="text-xs text-(--admin-text-muted)">
								{access_matrix_simulator_no_fields()}
							</p>
						{:else}
							<div class="flex flex-wrap gap-1.5" data-testid="simulator-field-badges">
								{#each simulatedAccess.fields as field (field.name)}
									<Badge
										variant={field.mode === 'editable'
											? 'success'
											: field.mode === 'read-only'
												? 'warning'
												: 'error'}
										preset="tonal"
										size="sm"
									>
										{field.name}: {field.mode}
									</Badge>
								{/each}
							</div>
						{/if}
					</div>
				</div>
			{/if}
		</div>
	</AdminCard>
</div>
