import { describe, expect, it, vi } from "vitest";

import {
  NativeBrowserSurfaceCommandQueue,
  NATIVE_BROWSER_BLOCKING_OVERLAY_SELECTOR,
  hasOpenNativeBrowserBlockingOverlay,
  nativeBrowserOverlayCoversSurface,
  nativeBrowserOverlayShouldParkSurface,
  requestImmediateNativeBrowserSurfacePark,
} from "../native-browser-overlay";

describe("native browser overlay suppression", () => {
  it("parks the native guest while any trusted app overlay is visible", () => {
    const querySelector = vi.fn(() => ({ role: "dialog" }));
    expect(hasOpenNativeBrowserBlockingOverlay({ querySelector })).toBe(true);
    expect(querySelector).toHaveBeenCalledWith(
      NATIVE_BROWSER_BLOCKING_OVERLAY_SELECTOR,
    );
    expect(NATIVE_BROWSER_BLOCKING_OVERLAY_SELECTOR).toContain(
      '[role="alertdialog"]',
    );
    expect(NATIVE_BROWSER_BLOCKING_OVERLAY_SELECTOR).toContain(
      '[data-zeros-native-overlay="popover"][data-state="open"]',
    );
    expect(NATIVE_BROWSER_BLOCKING_OVERLAY_SELECTOR).toContain(
      "[data-sonner-toast]",
    );
    expect(NATIVE_BROWSER_BLOCKING_OVERLAY_SELECTOR).toContain(
      '[role="tooltip"]',
    );
    expect(NATIVE_BROWSER_BLOCKING_OVERLAY_SELECTOR).toContain(
      '[data-slot="sheet-content"][data-state="open"]',
    );
  });

  it("keeps the live guest attached when no blocking overlay exists", () => {
    expect(
      hasOpenNativeBrowserBlockingOverlay({ querySelector: () => null }),
    ).toBe(false);
  });

  it("parks from a retained capture before a menu or tooltip paints", () => {
    expect(
      nativeBrowserOverlayShouldParkSurface({
        overlayOpen: true,
      }),
    ).toBe(true);
    expect(
      nativeBrowserOverlayShouldParkSurface({
        overlayOpen: true,
      }),
    ).toBe(true);
    expect(
      nativeBrowserOverlayShouldParkSurface({
        overlayOpen: false,
      }),
    ).toBe(false);
    expect(nativeBrowserOverlayShouldParkSurface({ overlayOpen: true })).toBe(
      true,
    );
  });

  it("requests native parking synchronously in the overlay-open event stack", () => {
    const order: string[] = [];
    const requested = requestImmediateNativeBrowserSurfacePark(
      {
        overlayOpening: true,
        browserSessionId: "browser-overlay-timing",
        surfaceId: "workbench:browser-tab",
      },
      (request) => {
        order.push(
          `${request.browserSessionId}:${request.surfaceId}:park-requested`,
        );
        return true;
      },
    );
    order.push("portal-mount");

    expect(requested).toBe(true);
    expect(order).toEqual([
      "browser-overlay-timing:workbench:browser-tab:park-requested",
      "portal-mount",
    ]);
    expect(
      requestImmediateNativeBrowserSurfacePark(
        {
          overlayOpening: false,
          browserSessionId: "browser-overlay-timing",
          surfaceId: "workbench:browser-tab",
        },
        vi.fn(),
      ),
    ).toBe(false);
  });

  it("serializes attach and detach commands across React effect replacements", async () => {
    const queue = new NativeBrowserSurfaceCommandQueue();
    const order: string[] = [];
    let finishAttach!: () => void;
    const attached = queue.enqueue(
      () =>
        new Promise<void>((resolve) => {
          order.push("attach:start");
          finishAttach = () => {
            order.push("attach:end");
            resolve();
          };
        }),
    );
    const detached = queue.enqueue(async () => {
      order.push("detach");
    });
    const reattached = queue.enqueue(async () => {
      order.push("reattach");
    });

    await Promise.resolve();
    expect(order).toEqual(["attach:start"]);
    finishAttach();
    await Promise.all([attached, detached, reattached]);
    expect(order).toEqual(["attach:start", "attach:end", "detach", "reattach"]);
  });
});

describe("native browser overlay coverage (14A)", () => {
  const rect = (left: number, top: number, width: number, height: number) => ({
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
  });
  const page = rect(400, 80, 600, 700);
  const viewport = { width: 1200, height: 800 };
  const root = (...rects: ReturnType<typeof rect>[]) => ({
    querySelectorAll: () =>
      rects.map((value) => ({ getBoundingClientRect: () => value })),
  });

  it("keeps the page live while overlays sit elsewhere in the window", () => {
    expect(nativeBrowserOverlayCoversSurface(root(), page, viewport)).toBe(
      false,
    );
    // A sidebar menu and a toast in the chat column.
    expect(
      nativeBrowserOverlayCoversSurface(
        root(rect(20, 100, 200, 160), rect(100, 700, 280, 60)),
        page,
        viewport,
      ),
    ).toBe(false);
  });

  it("freezes the page when an overlay crosses it or sits within the margin", () => {
    expect(
      nativeBrowserOverlayCoversSurface(
        root(rect(300, 100, 200, 160)),
        page,
        viewport,
      ),
    ).toBe(true);
    expect(
      nativeBrowserOverlayCoversSurface(
        root(rect(200, 100, 196, 160)),
        page,
        viewport,
      ),
    ).toBe(true);
  });

  it("treats an unmeasured or off-screen overlay as covering until it settles", () => {
    expect(
      nativeBrowserOverlayCoversSurface(root(rect(0, 0, 0, 0)), page, viewport),
    ).toBe(true);
    expect(
      nativeBrowserOverlayCoversSurface(
        root(rect(0, -400, 200, 160)),
        page,
        viewport,
      ),
    ).toBe(true);
  });

  it("leaves out an overlay nobody sees, also one without a box, and counts one that is still opening", () => {
    const overlay = (seen: boolean, value: ReturnType<typeof rect>) => ({
      getBoundingClientRect: () => value,
      // Only when asked for `visibility` does it look at that, as in Chromium.
      checkVisibility: (options?: { visibilityProperty?: boolean }) => seen || !options?.visibilityProperty,
    });
    const covers = (...overlays: ReturnType<typeof overlay>[]) =>
      nativeBrowserOverlayCoversSurface({ querySelectorAll: () => overlays }, page, viewport);
    const over = rect(500, 200, 320, 160), none = rect(0, 0, 0, 0);
    expect([covers(overlay(false, over)), covers(overlay(false, none)), covers(overlay(true, none))]).toEqual([false, false, true]);
    expect(covers(overlay(false, over), overlay(true, over))).toBe(true);
  });

  it("measures the page only once an overlay is open", () => {
    const measure = vi.fn(() => page);
    expect(nativeBrowserOverlayCoversSurface(root(), measure, viewport)).toBe(
      false,
    );
    expect(measure).not.toHaveBeenCalled();
    expect(
      nativeBrowserOverlayCoversSurface(
        root(rect(300, 100, 200, 160)),
        measure,
        viewport,
      ),
    ).toBe(true);
    expect(measure).toHaveBeenCalledTimes(1);
  });
});
