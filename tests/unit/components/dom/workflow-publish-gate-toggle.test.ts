/**
 * @vitest-environment jsdom
 * @file tests/unit/components/dom/workflow-publish-gate-toggle.test.ts
 * @description The builder must SET the publication gate, not only display a
 * state machine.
 *
 * WHY: `assertPublishAllowed` returns early unless the stored definition carries
 * `gatePublication === true`, and the schema default is `false`. The builder used
 * to post `{_id, collectionId, name, description, states, transitions}` — no
 * flag — so a workflow drawn in the GUI looked like a review pipeline and gated
 * nothing. These cases pin the client half of the fix:
 * - a NEW workflow arrives with the switch on and saved as `true`
 * - an existing definition's stored value is reflected (false stays false)
 * - an armed definition can be disarmed (and stays armed when left alone)
 *
 * ### Features:
 * - renders the gate switch in the details chrome
 * - default ON for a workflow that does not exist yet
 * - round-trips the stored value through load → save
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import WorkflowPage from "@src/routes/(app)/config/workflows/+page.svelte";
import type { WorkflowDefinition } from "@src/types/workflow-types";
import { click, renderPage, settle } from "./render";

const api = vi.hoisted(() => ({
  listWorkflowCollections: vi.fn(),
  listWorkflowRoles: vi.fn(),
  loadWorkflow: vi.fn(),
  saveWorkflowDefinition: vi.fn(),
}));

vi.mock("@src/routes/(app)/config/workflows/workflows-api", () => api);

vi.mock("@utils/modal.svelte", () => ({
  showConfirm: vi.fn(),
  modalState: {},
}));

const COLLECTIONS = [
  { _id: "posts", name: "Blog Posts" },
  { _id: "articles", name: "News Articles" },
  { _id: "guides", name: "Guides" },
];

const STATES: WorkflowDefinition["states"] = [
  { id: "s_draft", label: "Draft", color: "#94a3b8", isInitial: true, x: 24, y: 24 },
  { id: "s_review", label: "Under Review", color: "#fbbf24", x: 240, y: 24 },
  { id: "s_approved", label: "Approved", color: "#22c55e", isFinal: true, x: 456, y: 24 },
];
const TRANSITIONS: WorkflowDefinition["transitions"] = [
  { id: "t_submit", from: "s_draft", to: "s_review", label: "Request Review" },
  { id: "t_approve", from: "s_review", to: "s_approved", label: "Approve" },
];

const UNGATED: WorkflowDefinition = {
  _id: "wf-posts-1",
  collectionId: "posts",
  name: "Editorial Workflow",
  gatePublication: false,
  states: STATES,
  transitions: TRANSITIONS,
};

const GATED: WorkflowDefinition = {
  _id: "wf-guides-1",
  collectionId: "guides",
  name: "Guides Review",
  gatePublication: true,
  states: STATES,
  transitions: TRANSITIONS,
};

function gateCheckbox(target: HTMLElement): HTMLInputElement {
  const box = target.querySelector<HTMLInputElement>(
    "[data-testid=workflow-gate-publication] input[type=checkbox]",
  );
  if (!box) throw new Error("gate checkbox not rendered");
  return box;
}

async function selectCollection(target: HTMLElement, id: string): Promise<void> {
  const select = target.querySelector<HTMLSelectElement>(
    "div[data-testid=workflow-collection-select] select",
  );
  if (!select) throw new Error("workflow collection select not rendered");
  select.value = id;
  select.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
}

function toggleGate(target: HTMLElement, checked: boolean): void {
  const box = gateCheckbox(target);
  box.checked = checked;
  box.dispatchEvent(new Event("change", { bubbles: true }));
  box.dispatchEvent(new Event("input", { bubbles: true }));
}

async function save(target: HTMLElement): Promise<Record<string, unknown>> {
  const button = target.querySelector<HTMLButtonElement>("[data-testid=workflow-save]");
  if (!button) throw new Error("save button not rendered");
  await click(button);
  expect(api.saveWorkflowDefinition).toHaveBeenCalledTimes(1);
  return api.saveWorkflowDefinition.mock.calls[0][0] as Record<string, unknown>;
}

describe("Workflow builder — publication gate switch", () => {
  beforeEach(() => {
    api.listWorkflowCollections.mockReset();
    api.listWorkflowRoles.mockReset();
    api.saveWorkflowDefinition.mockReset();
    api.loadWorkflow.mockReset();
    api.loadWorkflow.mockImplementation(async (collectionId: string) => {
      if (collectionId === "posts") return { success: true, data: UNGATED };
      if (collectionId === "guides") return { success: true, data: GATED };
      return { success: true, data: null };
    });
    api.saveWorkflowDefinition.mockResolvedValue({
      success: true,
      data: { ...UNGATED, _id: "saved-id" },
    });
  });

  it("defaults ON for a new workflow and saves gatePublication=true", async () => {
    const rendered = renderPage(WorkflowPage, {
      isAdmin: true,
      collections: COLLECTIONS,
      roles: [],
    });

    try {
      await settle();
      await selectCollection(rendered.target, "articles");

      expect(gateCheckbox(rendered.target).checked).toBe(true);

      const payload = await save(rendered.target);
      expect(payload.gatePublication).toBe(true);
    } finally {
      rendered.cleanup();
    }
  });

  it("reflects a stored gatePublication=false and saves it unchanged", async () => {
    const rendered = renderPage(WorkflowPage, {
      isAdmin: true,
      collections: COLLECTIONS,
      roles: [],
    });

    try {
      await settle();
      await selectCollection(rendered.target, "posts");

      expect(gateCheckbox(rendered.target).checked).toBe(false);

      const payload = await save(rendered.target);
      expect(payload.gatePublication).toBe(false);
    } finally {
      rendered.cleanup();
    }
  });

  it("keeps an armed definition armed and lets an admin disarm it", async () => {
    const rendered = renderPage(WorkflowPage, {
      isAdmin: true,
      collections: COLLECTIONS,
      roles: [],
    });

    try {
      await settle();
      await selectCollection(rendered.target, "guides");

      expect(gateCheckbox(rendered.target).checked).toBe(true);
      expect((await save(rendered.target)).gatePublication).toBe(true);

      api.saveWorkflowDefinition.mockClear();
      toggleGate(rendered.target, false);
      await settle();

      const disarmed = await save(rendered.target);
      expect(disarmed.gatePublication).toBe(false);
    } finally {
      rendered.cleanup();
    }
  });
});
