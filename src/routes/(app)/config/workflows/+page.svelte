<!--
@file src/routes/(app)/config/workflows/+page.svelte
@component Visual State Machine Editor for Content Lifecycles

Professional free-form canvas with:
- draggable state cards (positions persist)
- SVG connectors + always-visible labels
- connection ports + drag-from-port to create transitions
- zoom + pan + reset viewport controls
- keyboard shortcuts (Delete, Escape, arrow-key positioning)
- confirmation dialog before deleting states with transitions
- clean inspector & auto-layout
-->
<script lang="ts">
	import { onMount, untrack } from 'svelte';
	import { toast } from '@src/stores/toast.svelte.ts';
	import { fade } from 'svelte/transition';
	import { generateUUID, deepClone } from '@utils/native-utils';
	import { showConfirm } from '@utils/modal.svelte';
	import type {
		WorkflowDefinition,
		WorkflowState,
		WorkflowTransition
	} from '@src/types/workflow-types';
	import AdminPageShell from '@components/admin-page-shell.svelte';
	import AdminCard from '@components/admin-card.svelte';
	import Button from '@components/ui/button.svelte';
	import Badge from '@components/ui/badge.svelte';
	import Checkbox from '@components/ui/checkbox.svelte';
	import Input from '@components/ui/input.svelte';
	import Select from '@components/ui/select.svelte';
	import StickyActions from '@components/ui/sticky-actions.svelte';
	import AdminSaveBar from '@components/ui/admin-save-bar.svelte';
	import Tooltip from '@components/ui/tooltip.svelte';
	import HelpIcon from '@components/ui/help-icon.svelte';
	import {
		loadWorkflow as loadWorkflowApi,
		saveWorkflowDefinition,
		deleteWorkflowDefinition,
		type WorkflowDeleteConflict,
		type WorkflowCollectionOption,
		type WorkflowRoleOption
	} from './workflows-api';
	import {
		settings_discard,
		unsaved_changes_title,
		workflows_add_state,
		workflows_add_transition,
		workflows_collection_placeholder,
		workflows_delete_definition,
		workflows_delete_definition_aria,
		workflows_delete_state,
		workflows_delete_state_aria,
		workflows_delete_transition,
		workflows_description_placeholder,
		workflows_initial,
		workflows_inspector_hint,
		workflows_name_placeholder,
		workflows_properties,
		workflows_save,
		workflows_state_label,
		workflows_state_plural,
		workflows_state_singular,
		workflows_title,
		workflows_transition_label,
		workflows_transition_plural,
		workflows_transition_singular
	} from '@src/paraglide/messages';

	const CARD_WIDTH = 220;
	const COL_STRIDE = 280;
	const ROW_STRIDE = 200;
	const CANVAS_PAD = 48;
	const INTERACTIVE_SELECTOR = 'input, textarea, select, button, a[href], [data-no-drag]';

	let { data } = $props();

	/**
	 * Starter state machine: shown before a collection is selected and for a
	 * collection that has no stored workflow. Built per call so assigning it to
	 * `$state` never shares node objects between loads.
	 */
	function createStarterWorkflow(): {
		states: WorkflowState[];
		transitions: WorkflowTransition[];
	} {
		return {
			states: [
				{ id: 'draft', label: 'Draft', color: '#94a3b8', isInitial: true },
				{ id: 'review', label: 'In Review', color: '#fbbf24' },
				{ id: 'published', label: 'Published', color: '#22c55e', isFinal: true }
			],
			transitions: [
				{ id: 't1', from: 'draft', to: 'review', label: 'Submit for Review' },
				{
					id: 't2',
					from: 'review',
					to: 'published',
					label: 'Approve & Publish',
					requiredRole: ['reviewer']
				},
				{ id: 't3', from: 'review', to: 'draft', label: 'Reject' }
			]
		};
	}

	const starterWorkflow = createStarterWorkflow();
	let states = $state<WorkflowState[]>(starterWorkflow.states);
	let transitions = $state<WorkflowTransition[]>(starterWorkflow.transitions);

	let selectedNodeId = $state<string | null>(null);
	let selectedTransitionId = $state<string | null>(null);
	let collections = $state<WorkflowCollectionOption[]>(untrack(() => data.collections));

	const collectionOptions = $derived(
		collections.map((col) => ({ value: col._id, label: col.name || col._id }))
	);
	let roles = $state<WorkflowRoleOption[]>(untrack(() => data.roles));
	const roleOptions = $derived(
		roles
			.filter((role) => Boolean(role._id ?? role.id))
			.map((role) => ({
				value: String(role._id ?? role.id),
				label: role.name || String(role._id ?? role.id)
			}))
	);

	/**
	 * A transition may allow ONE role or several (OR). The builder edits the
	 * multi-value form directly; a single role is stored as a plain string so
	 * existing workflows and API clients keep working unchanged.
	 */
	function transitionRoles(trans: WorkflowTransition): string[] {
		const raw = trans.requiredRole as unknown;
		const list = Array.isArray(raw) ? raw : typeof raw === 'string' && raw ? [raw] : [];
		return list.map((value) => String(value)).filter(Boolean);
	}

	function transitionAllowsRole(trans: WorkflowTransition, roleId: string): boolean {
		return transitionRoles(trans).includes(roleId);
	}

	function toggleTransitionRole(trans: WorkflowTransition, roleId: string, enabled: boolean): void {
		const next = new Set(transitionRoles(trans));
		if (enabled) next.add(roleId);
		else next.delete(roleId);
		const list = [...next];
		trans.requiredRole = list.length === 0 ? undefined : list.length === 1 ? list[0] : list;
	}
	let selectedCollectionId = $state<string>('');
	let workflowId = $state<string | null>(null);
	let workflowName = $state<string>('');
	let workflowDescription = $state<string>('');
	/** "Review before publishing" switch of the definition.
	 * Defaults to ON for a NEW workflow: a pipeline drawn in the builder should gate
	 * rather than decorate. A stored definition always wins on load, so an install
	 * that never opted in keeps publishing as before until an admin ticks the box. */
	let gatePublication = $state<boolean>(true);
	let savingWorkflow = $state(false);
	let saveError = $state<string | null>(null);
	const LEAVE_WORKFLOW_MESSAGE = 'You have unsaved workflow changes. Leave this page anyway?';

	interface WorkflowDraft {
		name: string;
		description: string;
		gatePublication: boolean;
		states: WorkflowState[];
		transitions: WorkflowTransition[];
	}

	function captureWorkflowDraft(): WorkflowDraft {
		return {
			name: workflowName,
			description: workflowDescription,
			gatePublication,
			states: deepClone($state.snapshot(states)),
			transitions: deepClone($state.snapshot(transitions))
		};
	}

	let savedWorkflowDraft = $state<WorkflowDraft>(untrack(captureWorkflowDraft));
	const currentWorkflowSignature = $derived(JSON.stringify(captureWorkflowDraft()));
	const savedWorkflowSignature = $derived(JSON.stringify(savedWorkflowDraft));
	const hasWorkflowChanges = $derived(currentWorkflowSignature !== savedWorkflowSignature);
	const workflowUnsavedSummary = $derived(
		selectedCollectionId
			? 'You have unsaved workflow changes'
			: 'Unsaved workflow changes — select a target collection to save'
	);

	function markWorkflowClean() {
		savedWorkflowDraft = captureWorkflowDraft();
		saveError = null;
	}

	function discardWorkflowChanges() {
		const snapshot = deepClone($state.snapshot(savedWorkflowDraft));
		workflowName = snapshot.name;
		workflowDescription = snapshot.description;
		gatePublication = snapshot.gatePublication;
		states = snapshot.states;
		transitions = snapshot.transitions;
		selectedNodeId = null;
		selectedTransitionId = null;
		saveError = null;
		ensurePositions();
		toast.info('Workflow changes discarded');
	}

	// --- Zoom & Pan -------------------------------------------------------------
	let zoom = $state(1);
	let panX = $state(0);
	let panY = $state(0);
	let isPanning = $state(false);
	let panStart = { x: 0, y: 0, originX: 0, originY: 0 };

	function zoomIn() {
		zoom = Math.min(2, Math.round((zoom + 0.15) * 100) / 100);
	}

	function zoomOut() {
		zoom = Math.max(0.5, Math.round((zoom - 0.15) * 100) / 100);
	}

	function resetViewport() {
		zoom = 1;
		panX = 0;
		panY = 0;
	}

	function onCanvasPointerDown(e: PointerEvent) {
		if (e.button === 1 || (e.button === 0 && e.altKey)) {
			// Middle click or Alt+click pans the canvas
			e.preventDefault();
			isPanning = true;
			panStart = { x: e.clientX, y: e.clientY, originX: panX, originY: panY };
			(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
		} else if (e.target === canvasEl || (e.target as HTMLElement).id === 'wf-grid-bg') {
			selectedNodeId = null;
			selectedTransitionId = null;
		}
	}

	function onCanvasPointerMove(e: PointerEvent) {
		if (isPanning) {
			panX = panStart.originX + (e.clientX - panStart.x);
			panY = panStart.originY + (e.clientY - panStart.y);
			return;
		}
		if (portDrag) {
			const rect = canvasEl?.getBoundingClientRect();
			if (rect) {
				portDrag.currentX = (e.clientX - rect.left - panX) / zoom;
				portDrag.currentY = (e.clientY - rect.top - panY) / zoom;
			}
		}
	}

	function onCanvasPointerUp(e: PointerEvent) {
		if (isPanning) {
			isPanning = false;
		}
		if (portDrag) {
			endPortDrag(e);
		}
	}

	// --- Drag from Port (New Transition) ----------------------------------------
	let portDrag = $state<{
		fromId: string;
		startX: number;
		startY: number;
		currentX: number;
		currentY: number;
	} | null>(null);

	function startPortDrag(event: PointerEvent, fromState: WorkflowState) {
		event.stopPropagation();
		event.preventDefault();
		const el = stateEls.get(fromState.id);
		const rect = canvasEl?.getBoundingClientRect();
		if (!el || !rect) return;

		const startX = (fromState.x ?? 0) + (el.offsetWidth || CARD_WIDTH);
		const startY = (fromState.y ?? 0) + (el.offsetHeight / 2 || 60);

		portDrag = {
			fromId: fromState.id,
			startX,
			startY,
			currentX: (event.clientX - rect.left - panX) / zoom,
			currentY: (event.clientY - rect.top - panY) / zoom
		};
	}

	function endPortDrag(event: PointerEvent) {
		if (!portDrag) return;
		const fromId = portDrag.fromId;
		portDrag = null;

		// Check drop target element under cursor
		const targetEl = document.elementFromPoint(event.clientX, event.clientY);
		const stateCard = targetEl?.closest('[data-wf-state-id]');
		const toId = stateCard?.getAttribute('data-wf-state-id');

		if (toId && toId !== fromId) {
			// Create transition
			const id = `trans_${generateUUID()}`;
			const toState = states.find((s) => s.id === toId);
			const label = toState ? `To ${toState.label}` : 'Transition';
			transitions.push({ id, from: fromId, to: toId, label });
			selectedTransitionId = id;
			selectedNodeId = null;
			toast.success('Transition created');
		}
	}

	// --- Canvas geometry --------------------------------------------------------
	let canvasEl = $state<HTMLDivElement | null>(null);
	const stateEls = new Map<string, HTMLElement>();
	let hoveredConnectorId = $state<string | null>(null);

	interface Connector {
		id: string;
		d: string;
		label: string;
		lx: number;
		ly: number;
		selected: boolean;
	}
	let connectors = $state<Connector[]>([]);

	let dragSession: {
		id: string;
		pointerId: number;
		startX: number;
		startY: number;
		originX: number;
		originY: number;
		moved: boolean;
	} | null = null;

	function ensurePositions(force = false): void {
		const width = canvasEl?.clientWidth ?? 960;
		const columns = Math.max(1, Math.floor((width - CANVAS_PAD * 2) / COL_STRIDE));
		states.forEach((state, index) => {
			if (force || typeof state.x !== 'number' || typeof state.y !== 'number') {
				state.x = CANVAS_PAD + (index % columns) * COL_STRIDE;
				state.y = CANVAS_PAD + Math.floor(index / columns) * ROW_STRIDE;
			}
		});
	}

	function autoLayout() {
		const width = canvasEl?.clientWidth ?? 960;
		const columns = Math.max(1, Math.floor((width - CANVAS_PAD * 2) / COL_STRIDE));
		states.forEach((state, index) => {
			state.x = CANVAS_PAD + (index % columns) * COL_STRIDE;
			state.y = CANVAS_PAD + Math.floor(index / columns) * ROW_STRIDE;
		});
		requestAnimationFrame(measure);
		toast.success('Layout reset');
	}

	function registerState(node: HTMLElement, id: string) {
		stateEls.set(id, node);
		return {
			destroy: () => {
				stateEls.delete(id);
			}
		};
	}

	// --- Drag & drop card -------------------------------------------------------
	function onCardPointerDown(event: PointerEvent, state: WorkflowState): void {
		selectNode(state.id);

		if ((event.target as HTMLElement | null)?.closest(INTERACTIVE_SELECTOR)) return;
		if (event.button !== 0) return;

		event.preventDefault();
		(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
		dragSession = {
			id: state.id,
			pointerId: event.pointerId,
			startX: event.clientX,
			startY: event.clientY,
			originX: state.x ?? 0,
			originY: state.y ?? 0,
			moved: false
		};
	}

	function onCardPointerMove(event: PointerEvent): void {
		const drag = dragSession;
		if (!drag || drag.pointerId !== event.pointerId) return;

		const state = states.find((s) => s.id === drag.id);
		if (!state) return;

		const dx = (event.clientX - drag.startX) / zoom;
		const dy = (event.clientY - drag.startY) / zoom;
		if (!drag.moved && Math.hypot(dx, dy) < 4) return;

		drag.moved = true;
		hoveredConnectorId = null;

		const el = stateEls.get(drag.id);
		const maxX = Math.max(0, (canvasEl?.clientWidth ?? 0) * 2 - (el?.offsetWidth ?? CARD_WIDTH));
		const maxY = Math.max(0, (canvasEl?.clientHeight ?? 0) * 2 - (el?.offsetHeight ?? 0));
		state.x = Math.min(Math.max(0, drag.originX + dx), maxX);
		state.y = Math.min(Math.max(0, drag.originY + dy), maxY);
	}

	function endCardDrag(event: PointerEvent): void {
		if (dragSession?.pointerId === event.pointerId) dragSession = null;
	}

	// --- Keyboard shortcuts -----------------------------------------------------
	function onKeyDown(event: KeyboardEvent) {
		if ((event.target as HTMLElement)?.closest('input, select, textarea')) return;

		if (event.key === 'Escape') {
			selectedNodeId = null;
			selectedTransitionId = null;
			return;
		}

		if (event.key === 'Delete' || event.key === 'Backspace') {
			if (selectedNodeId) {
				removeStateWithConfirm(selectedNodeId);
			} else if (selectedTransitionId) {
				removeTransition(selectedTransitionId);
			}
			return;
		}

		if (selectedNodeId && ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) {
			event.preventDefault();
			const state = states.find((s) => s.id === selectedNodeId);
			if (!state) return;
			const step = event.shiftKey ? 20 : 5;
			if (event.key === 'ArrowUp') state.y = Math.max(0, (state.y ?? 0) - step);
			if (event.key === 'ArrowDown') state.y = (state.y ?? 0) + step;
			if (event.key === 'ArrowLeft') state.x = Math.max(0, (state.x ?? 0) - step);
			if (event.key === 'ArrowRight') state.x = (state.x ?? 0) + step;
		}
	}

	// --- Data -------------------------------------------------------------------
	async function loadWorkflow(collectionId: string) {
		if (!collectionId) return;
		saveError = null;
		const data = await loadWorkflowApi(collectionId);
		if (data.success && data.data) {
			const wf = data.data as WorkflowDefinition;
			workflowId = wf._id || null;
			workflowName = wf.name || '';
			workflowDescription = wf.description || '';
			// Stored value wins: only an explicit true is gated.
			gatePublication = wf.gatePublication === true;
			states = wf.states;
			transitions = (wf.transitions ?? []).map((transition) => ({
				...transition,
				requiredRole: transitionRoles(transition)
			}));
			ensurePositions();
			markWorkflowClean();
			toast.success(`Workflow loaded for ${collectionId}`);
		} else {
			// No stored workflow for this collection: clear the selection and fall
			// back to the starter template. Keeping the previous collection's
			// canvas made B render (and save) A's state machine.
			const starter = createStarterWorkflow();
			workflowId = null;
			workflowName = '';
			workflowDescription = '';
			gatePublication = true; // new definition: gate on by default
			states = starter.states;
			transitions = starter.transitions;
			selectedNodeId = null;
			selectedTransitionId = null;
			ensurePositions();
			markWorkflowClean();
		}
	}

	async function saveWorkflow() {
		if (savingWorkflow) return;
		if (!selectedCollectionId) {
			saveError = 'Please select a target collection before saving.';
			toast.error('Please select a collection first');
			return;
		}

		savingWorkflow = true;
		saveError = null;

		try {
			const definition: WorkflowDefinition = {
				_id: workflowId || undefined,
				collectionId: selectedCollectionId,
				name: workflowName || selectedCollectionId,
				description: workflowDescription || undefined,
				// Sent on every save, so the stored definition and the box cannot diverge;
				// an omitted key would silently keep a legacy `false` in place.
				gatePublication,
				states: $state.snapshot(states),
				transitions: $state.snapshot(transitions)
			};

			const data = await saveWorkflowDefinition(definition);
			if (data.success && data.data) {
				workflowId = data.data._id || null;
				markWorkflowClean();
				const migration = data.data.migration;
				if (migration && (migration.migrated > 0 || migration.flagged > 0)) {
					// The save moved the entries already enrolled in this collection:
					// say how many, and where the ones that could not be mapped went.
					toast.success(
						`Workflow saved — ${migration.migrated} enrolled ${migration.migrated === 1 ? 'entry' : 'entries'} migrated` +
							(migration.flagged > 0
								? `, ${migration.flagged} marked “needs migration” (re-enrol them from the entry)`
								: '')
					);
				} else {
					toast.success('Workflow saved successfully');
				}
			} else {
				const message = data.message || 'Failed to save workflow';
				saveError = message;
				toast.error(message);
			}
		} catch (error: unknown) {
			const message = error instanceof Error ? error.message : 'Failed to save workflow';
			saveError = message;
			toast.error(message);
		} finally {
			savingWorkflow = false;
		}
	}

	async function deleteWorkflow(force = false) {
		if (!workflowId) {
			toast.error('Save the workflow before deleting it');
			return;
		}
		const result = await deleteWorkflowDefinition(workflowId, force);
		if (result.success) {
			toast.success(
				force ? `Workflow deleted — enrolled entries were marked for migration` : 'Workflow deleted'
			);
			workflowId = null;
			workflowName = '';
			workflowDescription = '';
			gatePublication = true;
			states = [];
			transitions = [];
			selectedNodeId = null;
			selectedTransitionId = null;
			markWorkflowClean();
			return;
		}
		const conflict = result.details as WorkflowDeleteConflict | undefined;
		if (result.code === 'WORKFLOW_HAS_ENROLLED_INSTANCES' && conflict?.enrolled) {
			// Refusing is the default: the definition is the gate those entries are
			// judged by. Disappearing it would turn "needs review" into
			// "publishable". The confirm offers the deliberate alternative.
			showConfirm({
				title: 'Entries still enrolled',
				body: `${result.message} Their trail is kept and they are marked “needs migration” so an administrator can re-enrol them.`,
				confirmText: 'Delete anyway',
				onConfirm: () => deleteWorkflow(true)
			});
			return;
		}
		toast.error(result.message || 'Failed to delete workflow');
	}

	function addState() {
		const id = `state_${generateUUID()}`;
		states.push({ id, label: 'New State', color: '#3b82f6' });
		ensurePositions();
		selectedNodeId = id;
		selectedTransitionId = null;
	}

	function addTransition() {
		if (states.length < 2) {
			toast.error('Add at least two states first');
			return;
		}
		const id = `trans_${generateUUID()}`;
		transitions.push({
			id,
			from: states[0].id,
			to: states[1].id,
			label: 'New Transition'
		});
		selectedTransitionId = id;
		selectedNodeId = null;
	}

	function removeStateWithConfirm(id: string) {
		const targetState = states.find((s) => s.id === id);
		const connectedTransitions = transitions.filter((t) => t.from === id || t.to === id);

		if (connectedTransitions.length > 0) {
			showConfirm({
				title: 'Delete State',
				body: `State <strong>${targetState?.label || id}</strong> has ${connectedTransitions.length} connected transition(s). Deleting it will remove all related paths. Continue?`,
				onConfirm: () => removeState(id)
			});
		} else {
			removeState(id);
		}
	}

	function removeState(id: string) {
		states = states.filter((s) => s.id !== id);
		transitions = transitions.filter((t) => t.from !== id && t.to !== id);
		if (selectedNodeId === id) selectedNodeId = null;
		if (!transitions.some((t) => t.id === selectedTransitionId)) selectedTransitionId = null;
	}

	function removeTransition(id: string) {
		transitions = transitions.filter((t) => t.id !== id);
		if (selectedTransitionId === id) selectedTransitionId = null;
	}

	function selectTransition(id: string) {
		selectedTransitionId = id;
		selectedNodeId = null;
	}

	function selectNode(id: string) {
		selectedNodeId = id;
		selectedTransitionId = null;
	}

	// --- Connector rendering ----------------------------------------------------
	function edgePoint(
		cx: number,
		cy: number,
		hw: number,
		hh: number,
		dx: number,
		dy: number,
		gap: number
	) {
		const len = Math.hypot(dx, dy) || 1;
		const ux = dx / len;
		const uy = dy / len;
		const tx = ux === 0 ? Number.POSITIVE_INFINITY : hw / Math.abs(ux);
		const ty = uy === 0 ? Number.POSITIVE_INFINITY : hh / Math.abs(uy);
		const t = Math.min(tx, ty) + gap;
		return { x: cx + ux * t, y: cy + uy * t };
	}

	/** Point on the quadratic curve at parameter `u` (0 = start, 1 = end). */
	function quadPoint(
		sx: number,
		sy: number,
		cx: number,
		cy: number,
		ex: number,
		ey: number,
		u: number
	) {
		const v = 1 - u;
		return {
			x: v * v * sx + 2 * v * u * cx + u * u * ex,
			y: v * v * sy + 2 * v * u * cy + u * u * ey
		};
	}

	/**
	 * Curve parameter for an edge label. Opposite edges of the same pair (e.g.
	 * "Submit for Review" / "Reject") are bowed apart, but their midpoints sat
	 * only ~57 px from each other while the pills are ~140 px wide, so the text
	 * overlapped. Alternating along the curve guarantees distinct label points.
	 */
	function edgeLabelParam(index: number, reversed: boolean): number {
		if (index === 0 && !reversed) return 0.5;
		if (reversed && index < 2) return 0.32;
		const step = 0.22 + 0.05 * Math.floor(index / 2);
		return index % 2 === 0 ? 0.5 - step : 0.5 + step;
	}

	let detailsOpen = $state(false);
	let propertiesOpen = $state(false);

	$effect(() => {
		if (selectedNodeId || selectedTransitionId) {
			propertiesOpen = true;
		}
	});

	function measure(): void {
		const canvas = canvasEl;
		if (!canvas) return;
		const boxes = new Map<string, { cx: number; cy: number; hw: number; hh: number }>();
		for (const [id, el] of stateEls) {
			const s = states.find((st) => st.id === id);
			const x = s?.x ?? 0;
			const y = s?.y ?? 0;
			const w = el.offsetWidth || CARD_WIDTH;
			const h = el.offsetHeight || 90;
			boxes.set(id, {
				cx: x + w / 2,
				cy: y + h / 2,
				hw: w / 2,
				hh: h / 2
			});
		}

		const pairCounts = new Map<string, number>();
		for (const t of transitions) {
			const pairKey = [t.from, t.to].sort().join('>');
			pairCounts.set(pairKey, (pairCounts.get(pairKey) ?? 0) + 1);
		}

		const seen = new Map<string, number>();
		const next: Connector[] = [];
		for (const t of transitions) {
			const a = boxes.get(t.from);
			const b = boxes.get(t.to);
			if (!a || !b) continue;

			const pairKey = [t.from, t.to].sort().join('>');
			const index = seen.get(pairKey) ?? 0;
			seen.set(pairKey, index + 1);
			const reversed = transitions.some((o) => o.id !== t.id && o.from === t.to && o.to === t.from);
			const hasSibling = (pairCounts.get(pairKey) ?? 1) > 1;

			const dx = b.cx - a.cx;
			const dy = b.cy - a.cy;
			const start = edgePoint(a.cx, a.cy, a.hw, a.hh, dx, dy, 6);
			const end = edgePoint(b.cx, b.cy, b.hw, b.hh, -dx, -dy, 10);

			const mx = (start.x + end.x) / 2;
			const my = (start.y + end.y) / 2;
			let ctrlX = mx;
			let ctrlY = my;
			let nx = 0;
			let ny = 0;
			if (reversed || hasSibling) {
				const len = Math.hypot(end.x - start.x, end.y - start.y) || 1;
				const sign = reversed ? 1 : index % 2 === 0 ? 1 : -1;
				nx = (-(end.y - start.y) / len) * sign;
				ny = ((end.x - start.x) / len) * sign;
				const bow = 68 + index * 20;
				ctrlX = mx + nx * bow;
				ctrlY = my + ny * bow;
			}
			const d =
				reversed || hasSibling
					? `M ${start.x} ${start.y} Q ${ctrlX} ${ctrlY} ${end.x} ${end.y}`
					: `M ${start.x} ${start.y} L ${end.x} ${end.y}`;
			const baseLabel = quadPoint(
				start.x,
				start.y,
				ctrlX,
				ctrlY,
				end.x,
				end.y,
				edgeLabelParam(index, reversed || hasSibling)
			);
			const normalOffset = reversed || hasSibling ? 14 : 0;

			next.push({
				id: t.id,
				d,
				label: t.label,
				lx: baseLabel.x + nx * normalOffset,
				ly: baseLabel.y + ny * normalOffset,
				selected: selectedTransitionId === t.id
			});
		}

		// Separate any transition label pills whose bounding boxes would overlap.
		const PILL_MIN_DX = 136;
		const PILL_MIN_DY = 32;
		for (let i = 0; i < next.length; i++) {
			for (let j = i + 1; j < next.length; j++) {
				const p = next[i];
				const q = next[j];
				if (!p.label || !q.label) continue;
				if (Math.abs(p.lx - q.lx) < PILL_MIN_DX && Math.abs(p.ly - q.ly) < PILL_MIN_DY) {
					const push = (PILL_MIN_DY - Math.abs(p.ly - q.ly)) / 2 + 2;
					if (p.ly <= q.ly) {
						p.ly -= push;
						q.ly += push;
					} else {
						p.ly += push;
						q.ly -= push;
					}
				}
			}
		}

		connectors = next;
	}

	const layoutSignature = $derived(
		`${states.map((s) => `${s.id}:${s.label}:${s.x ?? 0}:${s.y ?? 0}`).join('|')}::${transitions
			.map((t) => `${t.id}:${t.from}>${t.to}:${t.label}`)
			.join('|')}::${selectedNodeId ?? ''}::${selectedTransitionId ?? ''}`
	);

	$effect(() => {
		void layoutSignature;
		const frame = requestAnimationFrame(measure);
		return () => cancelAnimationFrame(frame);
	});

	ensurePositions();
	markWorkflowClean();

	onMount(() => {
		ensurePositions(true);
		markWorkflowClean();
		const observer = new ResizeObserver(() => measure());
		if (canvasEl) observer.observe(canvasEl);
		window.addEventListener('resize', measure);
		measure();
		return () => {
			observer.disconnect();
			window.removeEventListener('resize', measure);
		};
	});
</script>

<svelte:window onkeydown={onKeyDown} />

<div data-testid="workflows-page" class="contents">
	<AdminPageShell
		title={workflows_title()}
		icon="mdi:sitemap"
		showBackButton={true}
		backUrl="/config"
		fullHeight
		flushContent={true}
		titleCompact={true}
		spaceY="4"
	>
		<div class="-mt-1 flex min-h-0 flex-1 flex-col gap-2 sm:mt-0 sm:gap-4 pb-1">
			<!-- Toolbar (collapsible on mobile) -->
			<AdminCard
				class="shrink-0 border border-(--admin-border-default) bg-(--admin-surface-card) p-2.5 sm:p-4 shadow-sm"
				data-testid="workflow-toolbar"
			>
				<button
					type="button"
					onclick={() => (detailsOpen = !detailsOpen)}
					aria-expanded={detailsOpen}
					class="flex w-full items-center justify-between gap-2 text-start sm:hidden"
				>
					<div class="flex min-w-0 items-center gap-2">
						<iconify-icon
							icon="mdi:tune-variant"
							width="16"
							class="shrink-0 text-tertiary-500 dark:text-primary-400"
							aria-hidden="true"
						></iconify-icon>
						<span class="truncate text-xs font-semibold text-(--admin-text-body)">
							{workflowName || 'Workflow Details'}
						</span>
					</div>
					<iconify-icon
						icon={detailsOpen ? 'mdi:chevron-up' : 'mdi:chevron-down'}
						width="18"
						class="shrink-0 text-(--admin-text-muted)"
						aria-hidden="true"
					></iconify-icon>
				</button>

				<div
					class="{detailsOpen
						? 'mt-2.5 pt-2.5 border-t border-(--admin-border-default) grid'
						: 'hidden'} sm:grid grid-cols-1 items-start gap-3 sm:gap-4 sm:grid-cols-2 lg:grid-cols-3"
				>
					<div data-testid="workflow-collection-select">
						<Select
							bind:value={selectedCollectionId}
							options={collectionOptions}
							placeholder={workflows_collection_placeholder()}
							size="md"
							onchange={() => loadWorkflow(selectedCollectionId)}
							class="w-full"
						>
							{#snippet labelSnippet()}
								<div
									class="flex items-center gap-1.5 text-sm font-semibold text-(--admin-text-body)"
								>
									<span>Target Collection</span>
									<Tooltip
										title="The collection whose content lifecycle is controlled by this workflow state machine."
									>
										<HelpIcon ariaLabel="Target collection information" />
									</Tooltip>
								</div>
							{/snippet}
						</Select>
					</div>
					<Input
						bind:value={workflowName}
						placeholder={workflows_name_placeholder()}
						class="w-full"
					>
						{#snippet labelSnippet()}
							<div class="flex items-center gap-1.5 text-sm font-semibold text-(--admin-text-body)">
								<span>Workflow Name</span>
								<Tooltip title="Descriptive name for this content review and publishing workflow.">
									<HelpIcon ariaLabel="Workflow name information" />
								</Tooltip>
							</div>
						{/snippet}
					</Input>
					<Input
						bind:value={workflowDescription}
						placeholder={workflows_description_placeholder()}
						class="w-full"
					>
						{#snippet labelSnippet()}
							<div class="flex items-center gap-1.5 text-sm font-semibold text-(--admin-text-body)">
								<span>Description</span>
								<Tooltip
									title="Optional summary of this workflow's review stages and approval criteria."
								>
									<HelpIcon ariaLabel="Workflow description information" />
								</Tooltip>
							</div>
						{/snippet}
					</Input>
					<div
						class="flex flex-col justify-center gap-1 rounded-lg border border-(--admin-border-default) px-3 py-2"
						data-testid="workflow-gate-publication"
					>
						<Checkbox
							bind:checked={gatePublication}
							label="Require review before publishing"
							size="sm"
						/>
						<p class="text-[11px] text-(--admin-text-muted)">
							<!-- copy:ignore --> While on, an entry of this collection can only be published once its
							workflow reaches a final state. Admins keep an override.
						</p>
					</div>
				</div>
			</AdminCard>

			<div
				class="flex min-h-0 flex-1 flex-col gap-2 sm:gap-4 lg:grid lg:grid-cols-4"
				data-testid="workflow-builder"
			>
				<!-- Canvas -->
				<div
					class="relative min-h-0 flex-1 overflow-auto lg:overflow-hidden touch-pan-x touch-pan-y lg:touch-none rounded-xl border border-surface-500/20 bg-surface-500/10 dark:border-surface-500/25 dark:bg-surface-500/10 lg:col-span-3 select-none {isPanning
						? 'cursor-grabbing'
						: 'cursor-default'}"
					bind:this={canvasEl}
					data-testid="workflow-canvas"
					role="region"
					aria-label="Workflow Canvas"
					onpointerdown={onCanvasPointerDown}
					onpointermove={onCanvasPointerMove}
					onpointerup={onCanvasPointerUp}
				>
					<!-- Subtle dot grid -->
					<div
						id="wf-grid-bg"
						class="pointer-events-none absolute inset-0 opacity-[0.45] dark:opacity-[0.35]"
						style="background-image: radial-gradient(circle, currentColor 1px, transparent 1px); background-size: {22 *
							zoom}px {22 *
							zoom}px; background-position: {panX}px {panY}px; color: var(--color-surface-400);"
					></div>

					<!-- Transform layer for zoom and pan -->
					<div
						class="absolute inset-0 origin-top-left transition-transform duration-75"
						style="transform: translate({panX}px, {panY}px) scale({zoom});"
					>
						<!-- Connector overlay -->
						<svg class="pointer-events-none absolute inset-0 z-0 h-full w-full overflow-visible">
							<defs>
								<marker
									id="wf-arrow"
									viewBox="0 0 10 10"
									refX="9"
									refY="5"
									markerWidth="6"
									markerHeight="6"
									markerUnits="userSpaceOnUse"
									orient="auto-start-reverse"
								>
									<path d="M0,0 L10,5 L0,10 z" class="fill-surface-400 dark:fill-surface-500" />
								</marker>
								<marker
									id="wf-arrow-active"
									viewBox="0 0 10 10"
									refX="9"
									refY="5"
									markerWidth="6"
									markerHeight="6"
									markerUnits="userSpaceOnUse"
									orient="auto-start-reverse"
								>
									<path d="M0,0 L10,5 L0,10 z" class="fill-primary-500" />
								</marker>
							</defs>

							{#each connectors as link (link.id)}
								<path
									d={link.d}
									fill="none"
									stroke-width={link.selected || hoveredConnectorId === link.id ? 2.5 : 2}
									aria-hidden="true"
									class="transition-colors duration-150 {link.selected ||
									hoveredConnectorId === link.id
										? 'stroke-primary-500'
										: 'stroke-surface-400/80 dark:stroke-surface-500'}"
									marker-end={link.selected || hoveredConnectorId === link.id
										? 'url(#wf-arrow-active)'
										: 'url(#wf-arrow)'}
								/>
							{/each}

							<!-- Live dragging transition wire -->
							{#if portDrag}
								<path
									d={`M ${portDrag.startX} ${portDrag.startY} L ${portDrag.currentX} ${portDrag.currentY}`}
									fill="none"
									stroke-width="2.5"
									stroke-dasharray="4 4"
									class="stroke-primary-500 animate-pulse"
									marker-end="url(#wf-arrow-active)"
								/>
							{/if}

							<!-- Hit areas -->
							{#each connectors as link (link.id)}
								<path
									d={link.d}
									fill="none"
									stroke="transparent"
									stroke-width="20"
									pointer-events="stroke"
									role="button"
									tabindex="0"
									aria-label={link.label}
									onmouseenter={() => (hoveredConnectorId = link.id)}
									onmouseleave={() => {
										if (hoveredConnectorId === link.id) hoveredConnectorId = null;
									}}
									onfocus={() => (hoveredConnectorId = link.id)}
									onblur={() => {
										if (hoveredConnectorId === link.id) hoveredConnectorId = null;
									}}
									onclick={() => selectTransition(link.id)}
									onkeydown={(event) => {
										if (event.key === 'Enter' || event.key === ' ') {
											event.preventDefault();
											selectTransition(link.id);
										}
									}}
								/>
							{/each}
						</svg>

						<!-- Always-visible clickable transition labels -->
						<div class="pointer-events-none absolute inset-0 z-20">
							{#each connectors as link (link.id)}
								{#if link.label}
									<div
										role="group"
										aria-label={link.label}
										data-testid={`workflow-transition-pill-${link.id}`}
										class="pointer-events-auto absolute flex -translate-x-1/2 -translate-y-1/2 items-center rounded-full border text-[11px] font-medium shadow-sm transition-all duration-150
										{link.selected || hoveredConnectorId === link.id
											? 'border-primary-500 bg-primary-500 text-white scale-105 ring-2 ring-primary-500/20'
											: 'border-(--admin-border-default) bg-(--admin-surface-card) text-surface-900 shadow-xs hover:border-primary-500/50 dark:text-surface-100'}"
										style="left: {link.lx}px; top: {link.ly}px;"
										onmouseenter={() => (hoveredConnectorId = link.id)}
										onmouseleave={() => {
											if (hoveredConnectorId === link.id) hoveredConnectorId = null;
										}}
									>
										<button
											type="button"
											class="min-h-6 max-w-36 truncate rounded-s-full py-1 ps-2.5 pe-1 text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500/50"
											aria-pressed={link.selected}
											aria-label={link.label}
											title={link.label}
											data-testid={`workflow-transition-select-${link.id}`}
											onclick={(e) => {
												e.stopPropagation();
												selectTransition(link.id);
											}}
											onfocus={() => (hoveredConnectorId = link.id)}
											onblur={() => {
												if (hoveredConnectorId === link.id) hoveredConnectorId = null;
											}}
										>
											{link.label}
										</button>
										<button
											type="button"
											class="me-0.5 inline-flex h-6 w-6 min-h-6 min-w-6 shrink-0 items-center justify-center rounded-full opacity-80 transition-opacity hover:opacity-100 hover:bg-black/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500/50 dark:hover:bg-white/10"
											title="Delete transition"
											aria-label="Delete transition {link.label}"
											onclick={(e) => {
												e.stopPropagation();
												removeTransition(link.id);
											}}
										>
											×
										</button>
									</div>
								{/if}
							{/each}
						</div>

						<!-- State cards -->
						{#each states as state (state.id)}
							{@const isSelected = selectedNodeId === state.id}
							<div
								use:registerState={state.id}
								role="group"
								data-testid={`workflow-state-${state.id}`}
								data-wf-state-id={state.id}
								aria-label={`State: ${state.label}`}
								class="group absolute z-10 w-55 cursor-grab touch-none rounded-xl border bg-(--admin-surface-card) shadow-sm transition-all duration-150 active:cursor-grabbing
								{isSelected
									? 'border-primary-500 shadow-lg ring-4 ring-primary-500/15 scale-[1.015]'
									: 'border-surface-500/30 hover:border-surface-500/30 hover:shadow-md dark:border-surface-500/40 dark:hover:border-surface-600'}"
								style="left: {state.x ?? 0}px; top: {state.y ?? 0}px;"
								onpointerdown={(event) => onCardPointerDown(event, state)}
								onpointermove={onCardPointerMove}
								onpointerup={endCardDrag}
								onpointercancel={endCardDrag}
							>
								<!-- Left accent bar -->
								<div
									class="absolute inset-y-0 -inset-s-px w-1.5 rounded-s-xl"
									style="background-color: {state.color}"
								></div>

								<!-- Connection Port (Right handle to drag-create transition) -->
								<button
									type="button"
									class="absolute -inset-e-3.5 top-1/2 -translate-y-1/2 size-7 rounded-full border-2 border-white bg-primary-500 text-white shadow-md flex items-center justify-center cursor-crosshair transition-all duration-200 hover:scale-125 dark:border-surface-500/40 opacity-0 group-hover:opacity-100 group-hover:animate-pulse z-30"
									title="Drag to another state to connect"
									aria-label={`Connect transition from ${state.label}`}
									onpointerdown={(e) => startPortDrag(e, state)}
								>
									<iconify-icon icon="mdi:plus" width="14"></iconify-icon>
								</button>

								<!-- Header -->
								<div class="flex items-start gap-2.5 py-3 ps-4 pe-3">
									<div class="min-w-0 flex-1 pt-0.5">
										<div class="flex flex-wrap items-center gap-1.5">
											<button
												type="button"
												class="truncate text-start text-sm font-semibold text-surface-900 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500/40 rounded-xs dark:text-surface-50"
												onclick={() => selectNode(state.id)}
											>
												{state.label}
											</button>
											{#if state.isInitial}
												<span
													class="rounded-full bg-primary-500/10 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide text-primary-600 dark:text-primary-400"
												>
													{workflows_initial()}
												</span>
											{/if}
											{#if state.isFinal}
												<span
													class="rounded-full bg-success-500/10 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide text-success-600 dark:text-success-400"
												>
													Final
												</span>
											{/if}
										</div>
									</div>

									<div
										class="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100"
									>
										<Tooltip title="Drag to move">
											<span
												class="inline-flex size-7 items-center justify-center rounded-md text-surface-400 hover:bg-surface-500/10 hover:text-surface-600 dark:hover:bg-surface-800"
												aria-hidden="true"
											>
												<iconify-icon icon="mdi:drag-vertical" width="16"></iconify-icon>
											</span>
										</Tooltip>
										<Tooltip title={workflows_delete_state_aria()}>
											<button
												type="button"
												class="inline-flex size-7 items-center justify-center rounded-md text-surface-400 transition-colors hover:bg-error-500/10 hover:text-error-500"
												aria-label={`Delete state ${state.label}`}
												onclick={(e) => {
													e.stopPropagation();
													removeStateWithConfirm(state.id);
												}}
											>
												<iconify-icon icon="mdi:close" width="15" aria-hidden="true"></iconify-icon>
											</button>
										</Tooltip>
									</div>
								</div>

								<!-- Outgoing transitions -->
								<div class="border-t border-surface-100 px-3 py-2.5 dark:border-surface-500/40">
									{#if transitions.some((t) => t.from === state.id)}
										<div class="space-y-1">
											{#each transitions.filter((t) => t.from === state.id) as trans (trans.id)}
												<button
													type="button"
													class="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-start text-xs transition-colors
													{selectedTransitionId === trans.id
														? 'bg-primary-500/10 text-primary-600 dark:text-primary-400 font-medium'
														: 'hover:bg-surface-500/10 dark:hover:bg-surface-800/80'}"
													onclick={(event) => {
														event.stopPropagation();
														selectTransition(trans.id);
													}}
												>
													<span class="text-(--admin-text-muted)">→</span>
													<span class="min-w-0 flex-1 truncate font-medium">
														{states.find((s) => s.id === trans.to)?.label ?? trans.to}
													</span>
												</button>
											{/each}
										</div>
									{:else}
										<p class="py-1 text-center text-[10px] text-(--admin-text-muted)">
											No outgoing transitions
										</p>
									{/if}
								</div>
							</div>
						{/each}
					</div>

					<!-- Bottom-Right Canvas Controls (desktop only; moved into Properties header on <lg) -->
					<div
						class="hidden lg:flex absolute bottom-3 inset-e-3 z-30 items-center gap-1 rounded-lg border border-(--admin-border-default) bg-(--admin-surface-card)/90 p-1 shadow-md backdrop-blur-sm"
					>
						<Tooltip title="Zoom out">
							<button
								type="button"
								class="size-7 flex items-center justify-center rounded text-surface-600 hover:bg-surface-500/10 dark:text-surface-300 dark:hover:bg-surface-800 transition-colors"
								onclick={zoomOut}
								aria-label="Zoom out"
							>
								<iconify-icon icon="mdi:minus" width="16"></iconify-icon>
							</button>
						</Tooltip>
						<span class="px-1.5 text-xs font-mono font-medium text-(--admin-text-muted)">
							{Math.round(zoom * 100)}%
						</span>
						<Tooltip title="Zoom in">
							<button
								type="button"
								class="size-7 flex items-center justify-center rounded text-surface-600 hover:bg-surface-500/10 dark:text-surface-300 dark:hover:bg-surface-800 transition-colors"
								onclick={zoomIn}
								aria-label="Zoom in"
							>
								<iconify-icon icon="mdi:plus" width="16"></iconify-icon>
							</button>
						</Tooltip>
						<div class="h-4 w-px bg-surface-200 dark:bg-surface-700 mx-0.5"></div>
						<Tooltip title="Reset viewport (100%)">
							<button
								type="button"
								class="size-7 flex items-center justify-center rounded text-surface-600 hover:bg-surface-500/10 dark:text-surface-300 dark:hover:bg-surface-800 transition-colors"
								onclick={resetViewport}
								aria-label="Reset viewport"
							>
								<iconify-icon icon="mdi:fit-to-screen-outline" width="16"></iconify-icon>
							</button>
						</Tooltip>
					</div>
				</div>

				<!-- Properties Inspector (sticky footer on <lg, right sidebar on lg+) -->
				<AdminCard
					class="sticky bottom-0 z-30 shrink-0 max-h-[55dvh] overflow-y-auto lg:static lg:max-h-none border border-(--admin-border-default) bg-(--admin-surface-card) p-2.5 sm:p-5 shadow-md lg:shadow-sm"
				>
					<div
						class="{propertiesOpen
							? 'sticky top-0 z-10 -mx-2.5 -mt-2.5 px-2.5 pt-2.5 pb-2 border-b border-(--admin-border-default) bg-(--admin-surface-card) lg:static lg:m-0 lg:border-b-0 lg:p-0'
							: ''} flex items-center justify-between gap-2"
					>
						<button
							type="button"
							onclick={() => (propertiesOpen = !propertiesOpen)}
							aria-expanded={propertiesOpen}
							class="flex items-center gap-1.5 text-xs font-bold uppercase tracking-widest text-(--admin-text-muted) lg:pointer-events-none"
						>
							<span>{workflows_properties()}</span>
							<iconify-icon
								icon={propertiesOpen ? 'mdi:chevron-up' : 'mdi:chevron-down'}
								width="16"
								class="lg:hidden"
								aria-hidden="true"
							></iconify-icon>
						</button>

						<!-- Mobile/Tablet Zoom Controls inside Properties header -->
						<div
							class="flex lg:hidden items-center gap-0.5 rounded-lg border border-surface-500/30 bg-surface-500/10 p-0.5 dark:border-surface-500/40"
						>
							<button
								type="button"
								class="size-7 flex items-center justify-center rounded text-surface-600 hover:bg-surface-500/10 dark:text-surface-300 dark:hover:bg-surface-800"
								onclick={zoomOut}
								aria-label="Zoom out"
							>
								<iconify-icon icon="mdi:minus" width="15"></iconify-icon>
							</button>
							<span class="px-1 text-[11px] font-mono font-medium text-(--admin-text-muted)">
								{Math.round(zoom * 100)}%
							</span>
							<button
								type="button"
								class="size-7 flex items-center justify-center rounded text-surface-600 hover:bg-surface-500/10 dark:text-surface-300 dark:hover:bg-surface-800"
								onclick={zoomIn}
								aria-label="Zoom in"
							>
								<iconify-icon icon="mdi:plus" width="15"></iconify-icon>
							</button>
							<div class="mx-0.5 h-3.5 w-px bg-surface-500/30"></div>
							<button
								type="button"
								class="size-7 flex items-center justify-center rounded text-surface-600 hover:bg-surface-500/10 dark:text-surface-300 dark:hover:bg-surface-800"
								onclick={resetViewport}
								aria-label="Reset viewport"
							>
								<iconify-icon icon="mdi:fit-to-screen-outline" width="15"></iconify-icon>
							</button>
						</div>
					</div>

					<div class="{propertiesOpen ? 'mt-3 block' : 'hidden'} lg:mt-4 lg:block">
						{#if selectedNodeId}
							{@const node = states.find((s) => s.id === selectedNodeId)}
							{#if node}
								<div class="space-y-3 sm:space-y-4" in:fade={{ duration: 150 }}>
									<div class="flex items-center gap-2">
										<div
											class="h-3 w-3 rounded-full ring-2 ring-white dark:ring-surface-900"
											style="background-color: {node.color}"
										></div>
										<Badge variant="primary" size="sm">{workflows_state_label()}</Badge>
									</div>

									<div class="flex items-end gap-2.5">
										<div class="min-w-0 flex-1">
											<Input id="state-name" bind:value={node.label} label="Display Label" />
										</div>
										<div class="shrink-0">
											<label
												class="mb-1 block text-[11px] font-medium text-(--admin-text-muted)"
												for="accent-color">Color</label
											>
											<input
												id="accent-color"
												type="color"
												bind:value={node.color}
												aria-label="Accent Color"
												class="h-10 w-12 cursor-pointer rounded-lg border border-surface-500/30 bg-transparent p-1 dark:border-surface-500/40"
											/>
										</div>
									</div>

									<div
										class="grid grid-cols-2 gap-2 rounded-lg border border-surface-100 bg-surface-500/50 p-2.5 dark:border-surface-500/40 dark:bg-surface-900/50"
									>
										<Checkbox
											checked={node.isInitial ?? false}
											label="Initial State"
											size="sm"
											onchange={(checked) => {
												node.isInitial = checked;
												if (checked) {
													states.forEach((s) => {
														if (s.id !== node.id) s.isInitial = false;
													});
												}
											}}
										/>
										<Checkbox
											checked={node.isFinal ?? false}
											label="Final State"
											size="sm"
											onchange={(checked) => {
												node.isFinal = checked;
											}}
										/>
									</div>

									<Button
										variant="error"
										onclick={() => {
											removeStateWithConfirm(node.id);
										}}
										size="sm"
										class="w-full"
									>
										{workflows_delete_state()}
									</Button>
								</div>
							{/if}
						{:else if selectedTransitionId}
							{@const trans = transitions.find((t) => t.id === selectedTransitionId)}
							{#if trans}
								<div class="space-y-3 sm:space-y-4" in:fade={{ duration: 150 }}>
									<Badge variant="secondary" size="sm">{workflows_transition_label()}</Badge>

									<Input id="trans-label" bind:value={trans.label} label="Button Label" />

									<div class="grid grid-cols-2 gap-2.5">
										<Select
											bind:value={trans.from}
											label="From State"
											size="sm"
											options={states.map((s) => ({ value: s.id, label: s.label }))}
										/>
										<Select
											bind:value={trans.to}
											label="To State"
											size="sm"
											options={states.map((s) => ({ value: s.id, label: s.label }))}
										/>
									</div>

									<div class="space-y-2">
										<!-- copy:ignore -->
										<p class="text-xs font-semibold opacity-70">Required role(s) — RBAC</p>
										<!-- copy:ignore -->
										<p class="text-[11px] opacity-50">
											Who may run this step. Select several for "one of these roles"; select none to
											allow anyone holding <code>workflow:transition</code>.<!-- copy:ignore --> Admins
											always may.
										</p>
										<div class="flex flex-wrap gap-3">
											{#each roleOptions as role (role.value)}
												<label class="flex items-center gap-1.5 text-xs">
													<input
														type="checkbox"
														class="h-3.5 w-3.5 rounded border-surface-500"
														aria-label={`Allow role ${role.label}`}
														title={`Allow role ${role.label}`}
														checked={transitionAllowsRole(trans, role.value)}
														onchange={(event) =>
															toggleTransitionRole(trans, role.value, event.currentTarget.checked)}
													/>
													{role.label}
												</label>
											{/each}
										</div>
									</div>

									<Checkbox
										checked={trans.requireComment ?? false}
										label="Require a written reason for this step"
										onchange={(checked) => {
											trans.requireComment = checked;
										}}
									/>

									<Button
										variant="error"
										onclick={() => {
											removeTransition(trans.id);
										}}
										size="sm"
										class="mt-2 w-full"
									>
										{workflows_delete_transition()}
									</Button>
								</div>
							{/if}
						{:else}
							<div class="space-y-6" in:fade={{ duration: 150 }}>
								<div
									class="rounded-xl border border-surface-500/30 bg-surface-500/80 p-4 dark:border-surface-500/40 dark:bg-surface-900/60"
								>
									<p class="mb-3 text-sm font-semibold text-surface-600 dark:text-surface-100">
										{workflowName || 'Untitled workflow'}
									</p>
									<ul class="space-y-1.5 text-xs text-(--admin-text-muted)">
										<li class="flex items-center gap-2">
											<span class="inline-block h-1.5 w-1.5 rounded-full bg-surface-400"></span>
											{states.length}
											{states.length === 1 ? workflows_state_singular() : workflows_state_plural()}
										</li>
										<li class="flex items-center gap-2">
											<span class="inline-block h-1.5 w-1.5 rounded-full bg-surface-400"></span>
											{transitions.length}
											{transitions.length === 1
												? workflows_transition_singular()
												: workflows_transition_plural()}
										</li>
										<li class="flex items-center gap-2">
											<span class="inline-block h-1.5 w-1.5 rounded-full bg-surface-400"></span>
											{selectedCollectionId
												? (collectionOptions.find((o) => o.value === selectedCollectionId)?.label ??
													selectedCollectionId)
												: 'No collection selected'}
										</li>
									</ul>
								</div>

								<div class="flex flex-col items-center justify-center py-8 text-center">
									<div
										class="mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-surface-500/10 dark:bg-surface-800"
									>
										<iconify-icon
											icon="mdi:gesture-tap"
											width="28"
											class="text-(--admin-text-muted)"
										></iconify-icon>
									</div>
									<p class="text-sm font-medium text-(--admin-text-muted)">
										{workflows_inspector_hint()}
									</p>
									<p class="mt-1 max-w-56 text-balance text-xs text-(--admin-text-muted)">
										Click a state or transition arrow to edit its properties
									</p>
								</div>

								<div
									class="border-t border-surface-500/30 dark:border-surface-500/40 pt-3 text-[11px] text-(--admin-text-muted) space-y-2"
								>
									<p
										class="font-semibold text-(--admin-text-muted) uppercase tracking-wider text-[10px]"
									>
										Shortcuts
									</p>
									<div class="grid grid-cols-2 gap-x-2 gap-y-1.5">
										<p class="truncate">
											<kbd
												class="px-1 py-0.5 rounded bg-surface-500/10 dark:bg-surface-800 font-mono"
												>Del</kbd
											> Delete
										</p>
										<p class="truncate">
											<kbd
												class="px-1 py-0.5 rounded bg-surface-500/10 dark:bg-surface-800 font-mono"
												>Esc</kbd
											> Deselect
										</p>
										<p class="truncate">
											<kbd
												class="px-1 py-0.5 rounded bg-surface-500/10 dark:bg-surface-800 font-mono"
												>Arrows</kbd
											> Nudge
										</p>
										<p class="truncate">
											<kbd
												class="px-1 py-0.5 rounded bg-surface-500/10 dark:bg-surface-800 font-mono"
												>Alt+Drag</kbd
											> Pan
										</p>
									</div>
								</div>
							</div>
						{/if}
					</div>
				</AdminCard>
			</div>
			<AdminSaveBar
				dirty={hasWorkflowChanges}
				saving={savingWorkflow}
				sticky={false}
				errorMessage={saveError}
				summary={workflowUnsavedSummary}
				saveLabel={workflows_save()}
				discardLabel={settings_discard()}
				leaveTitle={unsaved_changes_title()}
				leaveMessage={LEAVE_WORKFLOW_MESSAGE}
				onSave={saveWorkflow}
				onDiscard={discardWorkflowChanges}
				testId="workflow-save-bar"
				saveTestId="workflow-save-bar-save"
				discardTestId="workflow-discard"
			/>
		</div>

		<StickyActions>
			<div
				class="flex w-full flex-wrap items-center justify-center sm:justify-end gap-1.5 sm:gap-2"
			>
				<Button
					variant="tertiary"
					onclick={addState}
					data-testid="workflow-add-state"
					title={workflows_add_state()}
					aria-label={workflows_add_state()}
					class="h-10 min-w-10 px-2.5 sm:px-3 flex items-center justify-center gap-1.5 whitespace-nowrap"
				>
					<iconify-icon icon="mdi:shape-polygon-plus" width="18" aria-hidden="true"></iconify-icon>
					<span class="hidden sm:inline">{workflows_add_state()}</span>
				</Button>
				<Button
					variant="secondary"
					onclick={addTransition}
					data-testid="workflow-add-transition"
					title={workflows_add_transition()}
					aria-label={workflows_add_transition()}
					class="h-10 min-w-10 px-2.5 sm:px-3 flex items-center justify-center gap-1.5 whitespace-nowrap"
				>
					<iconify-icon icon="mdi:arrow-decision-outline" width="18" aria-hidden="true"
					></iconify-icon>
					<span class="hidden sm:inline">{workflows_add_transition()}</span>
				</Button>
				<Button
					variant="tertiary"
					onclick={autoLayout}
					title="Auto Layout"
					aria-label="Auto Layout"
					class="h-10 min-w-10 px-2.5 sm:px-3 flex items-center justify-center gap-1.5 whitespace-nowrap"
				>
					<iconify-icon icon="mdi:view-grid-outline" width="18" aria-hidden="true"></iconify-icon>
					<span class="hidden sm:inline">Auto Layout</span>
				</Button>
				<Button
					variant="primary"
					onclick={saveWorkflow}
					loading={savingWorkflow}
					disabled={savingWorkflow}
					data-testid="workflow-save"
					class="h-10 px-3 sm:px-4 text-xs sm:text-sm flex items-center gap-1.5 whitespace-nowrap"
				>
					<iconify-icon icon="mdi:content-save" width="18" aria-hidden="true"></iconify-icon>
					<span>{workflows_save()}</span>
				</Button>
				<Button
					variant="ghost"
					onclick={() => deleteWorkflow(false)}
					disabled={!workflowId}
					data-testid="workflow-delete-definition"
					aria-label={workflows_delete_definition_aria()}
					title={workflows_delete_definition_aria()}
					class="h-10 px-2.5 sm:px-3 text-xs sm:text-sm flex items-center justify-center gap-1.5 whitespace-nowrap"
				>
					<iconify-icon icon="mdi:trash-can-outline" width="18" aria-hidden="true"></iconify-icon>
					<span>{workflows_delete_definition()}</span>
				</Button>
			</div>
		</StickyActions>
	</AdminPageShell>
</div>
