// @vitest-environment jsdom
import { act, createElement, Fragment, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Turn } from "../turn-grouping";

vi.mock("@xterm/xterm", () => ({ Terminal: class {} }));
const { TurnContainer } = await import("../turn-container");

const intersectionCallbacks: IntersectionObserverCallback[] = [];

class TestIntersectionObserver {
  constructor(callback: IntersectionObserverCallback) {
    intersectionCallbacks.push(callback);
  }

  observe() {}
  disconnect() {}
  unobserve() {}
  takeRecords(): IntersectionObserverEntry[] { return []; }
}

describe("TurnContainer hidden memory", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("IntersectionObserver", TestIntersectionObserver);
    intersectionCallbacks.length = 0;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("keeps near content through hide and re-defers distant revealed turns", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    container.scrollTop = 620;
    const root = createRoot(container);
    const nearLifecycle = { mounts: 0, unmounts: 0 };
    const farLifecycle = { mounts: 0, unmounts: 0 };
    let nearChildRenders = 0;
    let farChildRenders = 0;
    function trackedContent(testId: string, lifecycle: typeof nearLifecycle) {
      return function TrackedContent() {
        useEffect(() => {
          lifecycle.mounts += 1;
          return () => { lifecycle.unmounts += 1; };
        }, []);
        return createElement("span", { "data-testid": testId }, testId);
      };
    }
    const NearContent = trackedContent("near-content", nearLifecycle);
    const FarContent = trackedContent("far-content", farLifecycle);
    const turn: Turn = {
      userPrompt: null,
      recordedTurnId: null,
      recordedStartedAt: 0,
      isSteer: false,
      events: [],
      providerEvents: [],
    };
    const nearChildren = () => {
      nearChildRenders += 1;
      return createElement(NearContent);
    };
    const farChildren = () => {
      farChildRenders += 1;
      return createElement(FarContent);
    };

    const render = (surfaceActive: boolean) =>
      createElement(Fragment, null,
        createElement(TurnContainer, {
          key: "near",
          turn,
          isActive: false,
          deferContent: true,
          surfaceActive,
          scrollRoot: container,
          children: nearChildren,
        }),
        createElement(TurnContainer, {
          key: "far",
          turn,
          isActive: false,
          deferContent: true,
          surfaceActive,
          scrollRoot: container,
          children: farChildren,
        }),
      );

    const intersect = async (index: number, isIntersecting: boolean) => {
      await act(async () => {
        intersectionCallbacks[index](
          [{ isIntersecting } as IntersectionObserverEntry],
          {} as IntersectionObserver,
        );
      });
    };

    try {
      await act(async () => root.render(render(true)));
      expect(intersectionCallbacks).toHaveLength(2);
      await intersect(0, true);
      const nearRendersAfterReveal = nearChildRenders;
      await intersect(1, true);
      const farRendersAfterReveal = farChildRenders;
      await intersect(1, false);
      await intersect(0, true);
      expect(nearChildRenders).toBe(nearRendersAfterReveal);
      expect(farChildRenders).toBe(farRendersAfterReveal);
      const nearMount = container.querySelector('[data-testid="near-content"]');
      expect(nearMount).not.toBeNull();
      expect(container.querySelector('[data-testid="far-content"]')).not.toBeNull();
      expect(nearLifecycle).toEqual({ mounts: 1, unmounts: 0 });
      expect(farLifecycle).toEqual({ mounts: 1, unmounts: 0 });

      await act(async () => root.render(render(false)));
      expect(container.querySelector('[data-testid="near-content"]')).toBe(nearMount);
      expect(container.querySelector('[data-testid="far-content"]')).toBeNull();
      expect(nearLifecycle).toEqual({ mounts: 1, unmounts: 0 });
      expect(farLifecycle).toEqual({ mounts: 1, unmounts: 1 });
      expect(container.scrollTop).toBe(620);
      const nearRendersBeforeStaleCallback = nearChildRenders;
      await intersect(0, false);
      expect(nearChildRenders).toBe(nearRendersBeforeStaleCallback);

      await act(async () => root.render(render(true)));
      expect(container.querySelector('[data-testid="near-content"]')).toBe(nearMount);
      expect(container.querySelector('[data-testid="far-content"]')).toBeNull();
      expect(intersectionCallbacks).toHaveLength(4);
      expect(nearLifecycle).toEqual({ mounts: 1, unmounts: 0 });
      expect(farLifecycle).toEqual({ mounts: 1, unmounts: 1 });
      await act(async () => root.render(render(false)));
      expect(container.querySelector('[data-testid="near-content"]')).toBe(nearMount);
      expect(container.querySelector('[data-testid="far-content"]')).toBeNull();
      expect(nearLifecycle).toEqual({ mounts: 1, unmounts: 0 });
      expect(farLifecycle).toEqual({ mounts: 1, unmounts: 1 });
      expect(container.scrollTop).toBe(620);

      await act(async () => root.render(render(true)));
      expect(container.querySelector('[data-testid="near-content"]')).toBe(nearMount);
      expect(container.querySelector('[data-testid="far-content"]')).toBeNull();
      expect(intersectionCallbacks).toHaveLength(6);
      await intersect(5, true);
      expect(container.querySelector('[data-testid="far-content"]')).not.toBeNull();
      expect(farLifecycle).toEqual({ mounts: 2, unmounts: 1 });
      expect(container.scrollTop).toBe(620);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("keeps initially required content mounted while its chat hides", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const turn: Turn = {
      userPrompt: null,
      recordedTurnId: null,
      recordedStartedAt: 0,
      isSteer: false,
      events: [],
      providerEvents: [],
    };

    try {
      await act(async () => root.render(createElement(TurnContainer, {
        turn,
        isActive: false,
        deferContent: true,
        initialContent: true,
        surfaceActive: false,
        children: createElement("span", { "data-testid": "required-content" }, "active transcript"),
      })));
      expect(container.querySelector('[data-testid="required-content"]')).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
