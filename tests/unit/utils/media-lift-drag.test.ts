/**
 * @file tests/unit/utils/media-lift-drag.test.ts
 * @description Unit tests for the touch press-and-hold drag attachment.
 *
 * jsdom does not ship `PointerEvent`, so the test supplies a minimal stub and
 * drives the gesture with fake timers (no fixed sleeps).
 */
// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DraggableOptions } from "@thisux/sveltednd";

const innerMock = vi.hoisted(() => ({
  update: vi.fn(),
  destroy: vi.fn(),
}));

const draggableMock = vi.hoisted(() => vi.fn(() => innerMock));

vi.mock("@thisux/sveltednd", () => ({
  draggable: draggableMock,
}));

import { attachLiftAndCarry } from "@utils/media/media-lift-drag";

class PointerEventStub extends Event {
  clientX: number;
  clientY: number;
  pointerId: number;
  pointerType: string;
  isPrimary: boolean;
  button: number;
  buttons: number;

  constructor(type: string, init: Record<string, unknown> = {}) {
    super(type, { bubbles: !!init.bubbles, cancelable: !!init.cancelable });
    this.clientX = (init.clientX as number) ?? 0;
    this.clientY = (init.clientY as number) ?? 0;
    this.pointerId = (init.pointerId as number) ?? 0;
    this.pointerType = (init.pointerType as string) ?? "";
    this.isPrimary = (init.isPrimary as boolean) ?? false;
    this.button = (init.button as number) ?? 0;
    this.buttons = (init.buttons as number) ?? 0;
  }
}

function dispatch(node: EventTarget, type: string, init: Record<string, unknown> = {}): void {
  node.dispatchEvent(new PointerEventStub(type, { bubbles: true, cancelable: true, ...init }));
}

function options(): DraggableOptions<unknown> {
  return { disabled: false, container: "test-list" };
}

describe("attachLiftAndCarry", () => {
  let node: HTMLElement;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    (globalThis as unknown as { PointerEvent: unknown }).PointerEvent = PointerEventStub;
    node = document.createElement("div");
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("attaches with the drag initially disabled", () => {
    attachLiftAndCarry(options)(node);

    expect(draggableMock).toHaveBeenCalledWith(node, expect.objectContaining({ disabled: true }));
  });

  it("hands mouse input straight through without a hold", () => {
    attachLiftAndCarry(options)(node);

    dispatch(node, "pointerdown", { pointerType: "mouse", clientX: 0, clientY: 0 });

    expect(innerMock.update).toHaveBeenCalledWith(expect.objectContaining({ disabled: false }));
  });

  it("lifts a held touch and re-dispatches the pointerdown", () => {
    attachLiftAndCarry(options)(node);

    dispatch(node, "pointerdown", {
      pointerType: "touch",
      clientX: 10,
      clientY: 20,
      pointerId: 7,
      isPrimary: true,
    });
    vi.advanceTimersByTime(200);

    expect(innerMock.update).toHaveBeenLastCalledWith(expect.objectContaining({ disabled: false }));
  });

  it("cancels the hold when the pointer moves beyond the threshold", () => {
    attachLiftAndCarry(options)(node);

    dispatch(node, "pointerdown", { pointerType: "touch", clientX: 0, clientY: 0 });
    dispatch(document, "pointermove", { clientX: 30, clientY: 0 });
    vi.advanceTimersByTime(200);

    expect(innerMock.update).not.toHaveBeenCalledWith(expect.objectContaining({ disabled: false }));
  });

  it("re-arms the hold gate after a touch following a mouse drag", () => {
    attachLiftAndCarry(options)(node);

    dispatch(node, "pointerdown", { pointerType: "mouse", clientX: 0, clientY: 0 });
    dispatch(node, "pointerdown", { pointerType: "touch", clientX: 0, clientY: 0 });

    expect(innerMock.update).toHaveBeenLastCalledWith(expect.objectContaining({ disabled: true }));
  });

  it("re-arms after pointerup completes a lift", () => {
    attachLiftAndCarry(options)(node);

    dispatch(node, "pointerdown", { pointerType: "touch", clientX: 0, clientY: 0 });
    vi.advanceTimersByTime(200);
    dispatch(document, "pointerup");
    vi.advanceTimersByTime(0);

    expect(innerMock.update).toHaveBeenLastCalledWith(expect.objectContaining({ disabled: true }));
  });

  it("prevents default on touchmove while lifted", () => {
    attachLiftAndCarry(options)(node);

    dispatch(node, "pointerdown", { pointerType: "touch", clientX: 0, clientY: 0 });
    vi.advanceTimersByTime(200);

    const touchEvent = new Event("touchmove", { cancelable: true });
    node.dispatchEvent(touchEvent);

    expect(touchEvent.defaultPrevented).toBe(true);
  });

  it("cleans up listeners and destroys the inner action", () => {
    const destroy = attachLiftAndCarry(options)(node) as () => void;

    destroy();

    expect(innerMock.destroy).toHaveBeenCalled();
  });
});
