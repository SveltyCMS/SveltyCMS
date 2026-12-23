/**
 * @vitest-environment jsdom
 * @file tests/unit/components/dom/inbox-interaction.test.ts
 * @description Real DOM interaction tests for the Inbox page progressive enhancement
 * and reviewer queue Enter-key submission guard.
 *
 * Features:
 * - `{@attach enhance(...)}` attaches SvelteKit `enhance` to all inbox forms (3.7 attachment API)
 * - Pressing Enter in `[data-testid="queue-reject-comment"]` calls `preventDefault()`
 * - `requestSubmit(bulkRejectBtn)` fires only when items are selected, comment is non-blank,
 *   and no bulk action is currently in flight
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockEnhance } = vi.hoisted(() => ({
  mockEnhance: vi.fn(),
}));

vi.mock("$app/forms", () => ({
  enhance: mockEnhance,
  applyAction: vi.fn(() => Promise.resolve()),
  deserialize: vi.fn((value: string) => JSON.parse(value)),
}));

vi.mock("$app/state", () => ({
  page: {
    url: new URL("http://localhost/inbox"),
    params: {},
    data: { systemLanguage: "en" },
  },
}));

import InboxPage from "@src/routes/(app)/inbox/+page.svelte";
import { click, renderPage, settle, typeText } from "./render";

type EnhanceCallback = (input: {
  submitter: HTMLElement | null;
}) => (outcome: {
  result: { type: string };
  update: (opts?: { reset?: boolean }) => Promise<void>;
}) => Promise<void>;

const enhancedCalls: Array<[HTMLFormElement, unknown]> = [];

const SAMPLE_DATA = {
  systemLanguage: "en",
  unread: 1,
  unavailable: false,
  smtpConfigured: true,
  emailNotifications: false,
  messages: [
    {
      id: "msg-1",
      subject: "Review requested",
      body: "Please review the draft post.",
      kind: "notification",
      recipientRoleId: null,
      createdAt: "2026-12-20T10:00:00.000Z",
      readAt: null,
      resolvedAt: null,
      url: "/en/collection/posts/entry-1",
    },
  ],
  pendingQueue: [
    {
      collectionId: "posts",
      entryId: "entry-1",
      entryTitle: "Launch announcement",
      currentState: "in_review",
      stateLabel: "In Review",
      editUrl: "/en/collection/posts/entry-1",
    },
  ],
};

function pressEnter(el: HTMLInputElement): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    key: "Enter",
    bubbles: true,
    cancelable: true,
  });
  el.dispatchEvent(event);
  return event;
}

describe("Inbox page (client interaction)", () => {
  beforeEach(() => {
    mockEnhance.mockReset();
    enhancedCalls.length = 0;
    // SvelteKit 3.7: enhance(submit) returns an Attachment<HTMLFormElement>.
    mockEnhance.mockImplementation((submitOrForm: unknown, maybeSubmit?: unknown) => {
      if (typeof submitOrForm === "function") {
        const submit = submitOrForm;
        return (form: HTMLFormElement) => {
          enhancedCalls.push([form, submit]);
          return () => {};
        };
      }
      // Legacy action form (not used by inbox after 3.7) — keep a compatible shape.
      enhancedCalls.push([submitOrForm as HTMLFormElement, maybeSubmit]);
      return { destroy: vi.fn() };
    });
  });

  it("attaches enhance directly to every inbox form", async () => {
    const { target, cleanup } = renderPage(InboxPage, SAMPLE_DATA);
    await settle();

    try {
      const forms = Array.from(target.querySelectorAll("form"));
      // markAllRead, setEmailPreference, reviewer queue bulk form, markRead
      expect(forms).toHaveLength(4);
      expect(mockEnhance).toHaveBeenCalledTimes(4);

      const enhancedForms = enhancedCalls.map(([form]) => form);
      for (const form of forms) {
        expect(enhancedForms).toContain(form);
      }
      const actions = forms.map((f) => f.getAttribute("action"));
      expect(actions).toContain("?/markAllRead");
      expect(actions).toContain("?/setEmailPreference");
      expect(actions).toContain("?/markRead");
    } finally {
      cleanup();
    }
  });

  it("prevents default on Enter in queue reject comment and submits only when selected, non-blank, and idle", async () => {
    const { target, cleanup } = renderPage(InboxPage, SAMPLE_DATA);
    await settle();

    try {
      const commentInput = target.querySelector<HTMLInputElement>(
        '[data-testid="queue-reject-comment"]',
      );
      const bulkRejectBtn = target.querySelector<HTMLButtonElement>("#queue-bulk-reject-btn");
      const queueForm = commentInput?.form;
      expect(commentInput).not.toBeNull();
      expect(bulkRejectBtn).not.toBeNull();
      expect(queueForm).not.toBeNull();

      const requestSubmit = vi.fn();
      if (queueForm) queueForm.requestSubmit = requestSubmit;

      // 1. No selection, non-blank comment -> blocked
      await typeText(commentInput, "Needs edits");
      const noSelectionEvent = pressEnter(commentInput!);
      await settle();
      expect(noSelectionEvent.defaultPrevented).toBe(true);
      expect(requestSubmit).not.toHaveBeenCalled();

      // 2. Selected, blank/whitespace comment -> blocked
      const itemCheckbox = target
        .querySelector('[data-testid="queue-list"]')
        ?.querySelector("label");
      await click(itemCheckbox);
      await typeText(commentInput, "   ");
      const blankCommentEvent = pressEnter(commentInput!);
      await settle();
      expect(blankCommentEvent.defaultPrevented).toBe(true);
      expect(requestSubmit).not.toHaveBeenCalled();

      // 3. Selected, non-blank comment, idle -> calls requestSubmit(bulkRejectBtn)
      await typeText(commentInput, "Missing citation");
      const readyEvent = pressEnter(commentInput!);
      await settle();
      expect(readyEvent.defaultPrevented).toBe(true);
      expect(requestSubmit).toHaveBeenCalledTimes(1);
      expect(requestSubmit).toHaveBeenCalledWith(bulkRejectBtn);

      // 4. Busy action in flight -> blocked until update() settles
      const queueEnhanceCall = enhancedCalls.find(([form]) => form === queueForm);
      expect(queueEnhanceCall).toBeTruthy();
      const submitHandler = queueEnhanceCall![1] as EnhanceCallback;
      const afterSubmit = submitHandler({ submitter: bulkRejectBtn });
      await settle();

      const busyEvent = pressEnter(commentInput!);
      await settle();
      expect(busyEvent.defaultPrevented).toBe(true);
      expect(requestSubmit).toHaveBeenCalledTimes(1);

      let resolveUpdate!: () => void;
      const updatePromise = afterSubmit({
        result: { type: "failure" },
        update: () =>
          new Promise<void>((resolve) => {
            resolveUpdate = resolve;
          }),
      });
      resolveUpdate();
      await updatePromise;
      await settle();

      const afterIdleEvent = pressEnter(commentInput!);
      await settle();
      expect(afterIdleEvent.defaultPrevented).toBe(true);
      expect(requestSubmit).toHaveBeenCalledTimes(2);
    } finally {
      cleanup();
    }
  });
});
