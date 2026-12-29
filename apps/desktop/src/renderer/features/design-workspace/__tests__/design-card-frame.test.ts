// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  designCardPlace, hideDesignCard, leaveDesignCard, moveDesignCardAlong, observeDesignCardPlace, passDesignCanvasWheel, showDesignCard, standDesignCard,
} from "../design-card-frame";

const element = () => document.body.appendChild(document.createElement("div"));
const size = { width: 240, height: 160 };

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe("the place of a card", () => {
  it("tells whoever stands beside it, now and at every change", () => {
    const card = element(), heard: unknown[] = [];
    standDesignCard(card, { x: 10, y: 20 }, false, size);
    const stop = observeDesignCardPlace(card, ({ x, y, aside }) => heard.push([x, y, aside]));
    moveDesignCardAlong(card, { x: 14, y: 20 });
    hideDesignCard(card);
    showDesignCard(card);
    stop();
    standDesignCard(card, { x: 0, y: 0 });
    expect(heard).toEqual([[10, 20, false], [14, 20, false], [14, 20, true], [14, 20, false]]);
    expect(card.style.transform).toBe("translate(0px, 0px)");
    leaveDesignCard(card);
    expect(designCardPlace(card)).toBeNull();
    expect(card.style.transform).toBe("");
  });

  it("changes softly only before the eyes of a person", () => {
    const card = element(), glides = (x: number, softly: boolean) => {
      standDesignCard(card, { x, y: 0 }, softly, size);
      return card.hasAttribute("data-gliding");
    };
    expect(glides(10, true)).toBe(false);
    expect(glides(20, false)).toBe(false);
    expect(glides(30, true)).toBe(true);
    // Placed there again on its way, it goes on softly.
    expect(glides(30, false)).toBe(true);
    expect(glides(40, true)).toBe(true);
    vi.advanceTimersByTime(400);
    expect(card.hasAttribute("data-gliding")).toBe(false);
    hideDesignCard(card);
    expect(glides(50, true)).toBe(false);
  });

  it("leaves the pointer to the canvas until that rests", () => {
    const card = element();
    for (let picture = 0; picture < 5; picture += 1) {
      moveDesignCardAlong(card, { x: picture, y: 0 });
      vi.advanceTimersByTime(100);
      expect(card.hasAttribute("data-moving-along")).toBe(true);
    }
    vi.advanceTimersByTime(200);
    expect(card.hasAttribute("data-moving-along")).toBe(false);
  });
});

describe("two fingers over a card", () => {
  it("move the canvas until the pointer moves", () => {
    const canvas = element(), card = element(), moved = vi.fn(), scrolled = vi.fn();
    canvas.addEventListener("wheel", ({ deltaY }) => moved(deltaY));
    card.addEventListener("wheel", scrolled);
    const stop = passDesignCanvasWheel(card, canvas);
    const wheel = (target: HTMLElement, clientX: number, deltaY: number) =>
      target.dispatchEvent(new WheelEvent("wheel", { clientX, clientY: 5, deltaY, bubbles: true, cancelable: true }));
    wheel(card, 40, 1);
    wheel(canvas, 40, 2);
    wheel(card, 40, 3);
    wheel(card, 40, 4);
    wheel(card, 41, 5);
    wheel(card, 40, 6);
    stop();
    expect(moved.mock.calls.flat()).toEqual([2, 3, 4]);
    expect(scrolled).toHaveBeenCalledTimes(3);
  });
});
