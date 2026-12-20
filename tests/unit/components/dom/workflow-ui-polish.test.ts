/**
 * @vitest-environment jsdom
 * @file tests/unit/components/dom/workflow-ui-polish.test.ts
 * @description Real DOM tests for A9 Review Queue dashboard widget, A10 friendly
 * workflow actor names, and A11 clickable transition label pills & responsive toolbar.
 *
 * ### Features:
 * - Review Queue widget fetches `/api/workflows?queue=mine`, renders items & empty state
 * - WorkflowActions renders friendly `actorNames`, `'you'` for current user, 8-char fallback
 * - Workflow Builder transition label pills select transitions, separate overlaps, and wrap toolbar
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "$app/state";
import ReviewQueueWidget from "@src/routes/(app)/dashboard/widgets/review-queue/index.svelte";
import WorkflowActions from "@components/collection-display/workflow-actions.svelte";
import WorkflowPage from "@src/routes/(app)/config/workflows/+page.svelte";
import { collections } from "@src/stores/collection-store.svelte";
import type { WorkflowDefinition } from "@src/types/workflow-types";
import { click, renderComponent, renderPage, settle } from "./render";

const api = vi.hoisted(() => ({
  listWorkflowCollections: vi.fn(),
  listWorkflowRoles: vi.fn(),
  loadWorkflow: vi.fn(),
  saveWorkflowDefinition: vi.fn(),
  deleteWorkflowDefinition: vi.fn(),
}));

vi.mock("@src/routes/(app)/config/workflows/workflows-api", () => api);

const modal = vi.hoisted(() => ({
  showConfirm: vi.fn((options: { onConfirm?: () => void }) => options.onConfirm?.()),
  modalState: {},
}));

vi.mock("@utils/modal.svelte", () => modal);

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("A9 UI — Review Queue dashboard widget", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("fetches /api/workflows?queue=mine and renders count, title, collection, state, and edit link", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse({
        success: true,
        data: [
          {
            entryId: "entry-42",
            collectionId: "posts",
            collectionName: "Blog Posts",
            title: "Launch Announcement",
            currentState: "review",
            stateLabel: "In Review",
            stateColor: "#fbbf24",
            editUrl: "/en/collection/posts?edit=entry-42",
          },
          {
            entryId: "entry-43",
            collectionId: "docs",
            title: "API Guide",
            currentState: "legal",
            stateLabel: "Legal Review",
            editUrl: "/en/collection/docs?edit=entry-43",
          },
        ],
      }),
    );

    const { target, cleanup } = renderComponent(ReviewQueueWidget, {
      widgetId: "rq-1",
      size: { w: 1, h: 2 },
    });

    try {
      await vi.waitFor(() => {
        expect(target.textContent).toContain("2 entries pending");
      });

      expect(fetchSpy).toHaveBeenCalled();
      expect(String(fetchSpy.mock.calls[0]?.[0])).toBe("/api/workflows?queue=mine");
      expect(target.textContent).toContain("Launch Announcement");
      expect(target.textContent).toContain("Blog Posts");
      expect(target.textContent).toContain("In Review");

      const links = [...target.querySelectorAll<HTMLAnchorElement>("a[href]")];
      expect(links.map((a) => a.getAttribute("href"))).toEqual([
        "/en/collection/posts?edit=entry-42",
        "/en/collection/docs?edit=entry-43",
      ]);
    } finally {
      cleanup();
    }
  });

  it("renders clean empty state when no entries are waiting for review", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(jsonResponse({ success: true, data: [] }));

    const { target, cleanup } = renderComponent(ReviewQueueWidget, {
      widgetId: "rq-empty",
      size: { w: 1, h: 2 },
    });

    try {
      await vi.waitFor(() => {
        expect(target.textContent).toContain("No entries waiting for your review");
      });
    } finally {
      cleanup();
    }
  });
});

describe("A10 UI — Friendly actor names in WorkflowActions", () => {
  const ORIGINAL_PAGE_DATA = page.data;

  beforeEach(() => {
    (page as { data: unknown }).data = { user: { _id: "11111111-1111-1111-1111-111111111111" } };
  });

  afterEach(() => {
    (page as { data: unknown }).data = ORIGINAL_PAGE_DATA;
    vi.restoreAllMocks();
  });

  it("displays friendly actorNames, 'you' for self, and 8-char fallback instead of raw UUIDs", async () => {
    const aliceId = "22222222-2222-2222-2222-222222222222";
    const unknownId = "abcdef12-3456-7890-abcd-ef1234567890";
    const selfId = "11111111-1111-1111-1111-111111111111";

    const definition: WorkflowDefinition = {
      _id: "wf-1",
      collectionId: "posts",
      name: "Editorial",
      states: [
        { id: "draft", label: "Draft", color: "#94a3b8", isInitial: true },
        { id: "review", label: "In Review", color: "#fbbf24", requiresAssignee: true },
        { id: "published", label: "Published", color: "#22c55e", isFinal: true },
      ],
      transitions: [
        { id: "t1", from: "draft", to: "review", label: "Submit" },
        { id: "t2", from: "review", to: "published", label: "Approve" },
      ],
    };

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("entryId=")) {
        return jsonResponse({
          success: true,
          data: {
            _id: "inst-1",
            entryId: "e-1",
            collectionId: "posts",
            currentState: "review",
            assigneeId: aliceId,
            actorNames: {
              [aliceId]: "Alice Reviewer",
            },
            history: [
              {
                fromState: "draft",
                toState: "review",
                userId: selfId,
                timestamp: 1_700_000_000_000,
              },
              {
                fromState: "review",
                toState: "draft",
                userId: aliceId,
                timestamp: 1_700_000_010_000,
              },
              {
                fromState: "draft",
                toState: "review",
                userId: unknownId,
                timestamp: 1_700_000_020_000,
              },
            ],
            allowedTransitions: [],
          },
        });
      }
      return jsonResponse({ success: true, data: definition });
    });

    const { target, cleanup } = renderComponent(WorkflowActions, {
      collectionId: "posts",
      entryId: "e-1",
    });

    try {
      await vi.waitFor(() => {
        expect(target.textContent).toContain("Alice Reviewer");
      });

      const text = target.textContent ?? "";
      expect(text).toContain("Alice Reviewer");
      expect(text).toContain("· you");
      expect(text).toContain("· abcdef12");
      expect(text).not.toContain(aliceId);
      expect(text).not.toContain(unknownId);
    } finally {
      cleanup();
    }
  });

  it("renders Confirm Move as a primary action button in transition confirmation", async () => {
    const definition: WorkflowDefinition = {
      _id: "wf-1",
      collectionId: "posts",
      name: "Editorial",
      states: [
        { id: "draft", label: "Draft", color: "#94a3b8", isInitial: true },
        { id: "review", label: "In Review", color: "#fbbf24" },
      ],
      transitions: [{ id: "t1", from: "draft", to: "review", label: "Submit for Review" }],
    };

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("entryId=")) {
        return jsonResponse({
          success: true,
          data: {
            _id: "inst-2",
            entryId: "e-confirm",
            collectionId: "posts",
            currentState: "draft",
            history: [],
            allowedTransitions: [
              {
                id: "t1",
                from: "draft",
                to: "review",
                label: "Submit for Review",
                requiresComment: false,
                allowed: true,
              },
            ],
          },
        });
      }
      return jsonResponse({ success: true, data: definition });
    });

    const { target, cleanup } = renderComponent(WorkflowActions, {
      collectionId: "posts",
      entryId: "e-confirm",
    });

    try {
      await vi.waitFor(() => {
        expect(target.textContent).toContain("Submit for Review");
      });

      const transitionBtn = Array.from(target.querySelectorAll("button")).find((btn) =>
        btn.textContent?.includes("Submit for Review"),
      );
      expect(transitionBtn).toBeTruthy();
      await click(transitionBtn);

      const confirmBtn = target.querySelector<HTMLButtonElement>(
        "[data-testid=workflow-transition-confirm]",
      );
      expect(confirmBtn).toBeTruthy();
      expect(confirmBtn?.textContent).toContain("Confirm Move");
      expect(confirmBtn?.className).toContain("preset-filled-primary-500");
    } finally {
      cleanup();
    }
  });
});

describe("A11 — Clickable transition label pills and responsive toolbar", () => {
  beforeEach(() => {
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 0;
    });
    vi.stubGlobal("cancelAnimationFrame", () => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("selects a transition when clicking its label pill, separates bidirectional pills, and wraps toolbar", async () => {
    const { target, cleanup } = renderPage(WorkflowPage, {
      isAdmin: true,
      collections: [{ _id: "posts", name: "Blog Posts" }],
      roles: [{ _id: "reviewer", name: "Reviewer" }],
    });

    try {
      await settle();
      await settle();

      const pillT1 = target.querySelector<HTMLElement>("[data-testid=workflow-transition-pill-t1]");
      const pillT3 = target.querySelector<HTMLElement>("[data-testid=workflow-transition-pill-t3]");
      expect(pillT1).toBeTruthy();
      expect(pillT3).toBeTruthy();

      // Bidirectional arrows (draft <-> review) should have distinct non-overlapping vertical offsets
      const top1 = Number.parseFloat(pillT1?.style.top ?? "0");
      const top3 = Number.parseFloat(pillT3?.style.top ?? "0");
      expect(Math.abs(top1 - top3)).toBeGreaterThanOrEqual(32);

      // Clicking the transition label pill opens the transition inspector immediately
      const selectBtn = target.querySelector<HTMLButtonElement>(
        "[data-testid=workflow-transition-select-t1]",
      );
      expect(selectBtn).toBeTruthy();
      await click(selectBtn);

      const transLabelInput = target.querySelector<HTMLInputElement>("input#trans-label");
      expect(transLabelInput).toBeTruthy();
      expect(transLabelInput?.value).toBe("Submit for Review");

      // The action bar lives in the page title header (no bottom footer bar),
      // wraps cleanly, and Delete definition is not clipped to size-9.
      const titleHeader = target.querySelector<HTMLElement>("[data-testid=admin-page-title]");
      const deleteBtn = target.querySelector<HTMLButtonElement>(
        "[data-testid=workflow-delete-definition]",
      );
      expect(deleteBtn).toBeTruthy();
      expect(titleHeader?.contains(deleteBtn ?? null)).toBe(true);
      expect(deleteBtn?.parentElement?.className).toContain("flex-wrap");
      expect(deleteBtn?.className).not.toContain("size-9");
    } finally {
      cleanup();
    }
  });

  it("hides Submit for Review when user lacks write/submit permission (allowed: false)", async () => {
    const definition: WorkflowDefinition = {
      _id: "wf-1",
      collectionId: "posts",
      name: "Editorial",
      states: [
        { id: "draft", label: "Draft", color: "#94a3b8", isInitial: true },
        { id: "review", label: "In Review", color: "#fbbf24" },
      ],
      transitions: [{ id: "t1", from: "draft", to: "review", label: "Submit for Review" }],
    };

    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/workflow/instances/")) {
        return jsonResponse({
          success: true,
          data: {
            instance: {
              _id: "inst-1",
              workflowId: "wf-1",
              collectionId: "posts",
              entryId: "e-1",
              currentState: "draft",
              history: [],
            },
            allowedTransitions: [
              {
                id: "t1",
                from: "draft",
                to: "review",
                label: "Submit for Review",
                allowed: false,
                reason: "Missing write permission",
              },
            ],
          },
        });
      }
      return jsonResponse({ success: true, data: definition });
    });

    const { target, cleanup } = renderComponent(WorkflowActions, {
      collectionId: "posts",
      entryId: "e-1",
    });

    try {
      await vi.waitFor(() => {
        expect(target.textContent).toContain("Workflow Status");
      });
      expect(target.querySelector("[data-testid=workflow-transition-review]")).toBeNull();
      expect(target.textContent).not.toContain("Submit for Review");
    } finally {
      cleanup();
    }
  });

  it("syncs the right-side Status panel to published after a final transition (N5)", async () => {
    const definition: WorkflowDefinition = {
      _id: "wf-1",
      collectionId: "posts",
      name: "Editorial",
      gatePublication: true,
      states: [
        { id: "review", label: "In Review", color: "#fbbf24" },
        { id: "published", label: "Published", color: "#22c55e", isFinal: true },
      ],
      transitions: [{ id: "t2", from: "review", to: "published", label: "Approve" }],
    };

    collections.activeValue = { _id: "e-1", title: "Entry", status: "unpublish" } as never;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("/api/workflows") && init?.method === "PATCH") {
        return jsonResponse({
          success: true,
          data: {
            _id: "inst-1",
            entryId: "e-1",
            collectionId: "posts",
            currentState: "published",
            history: [],
            allowedTransitions: [],
          },
        });
      }
      if (url.includes("entryId=")) {
        return jsonResponse({
          success: true,
          data: {
            _id: "inst-1",
            entryId: "e-1",
            collectionId: "posts",
            currentState: "review",
            history: [],
            allowedTransitions: [
              { id: "t2", from: "review", to: "published", label: "Approve", allowed: true },
            ],
          },
        });
      }
      return jsonResponse({ success: true, data: definition });
    });

    const { target, cleanup } = renderComponent(WorkflowActions, {
      collectionId: "posts",
      entryId: "e-1",
    });

    try {
      await vi.waitFor(() => {
        expect(target.querySelector("[data-testid=workflow-transition-published]")).toBeTruthy();
      });
      await click(
        target.querySelector("[data-testid=workflow-transition-published]") as HTMLElement,
      );
      await settle();
      await click(target.querySelector("[data-testid=workflow-transition-confirm]") as HTMLElement);

      await vi.waitFor(() => expect(collections.activeValue?.status).toBe("publish"));
    } finally {
      cleanup();
      collections.activeValue = {} as never;
    }
  });
});
