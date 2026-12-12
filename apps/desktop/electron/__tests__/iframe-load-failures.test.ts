import { describe, expect, it, vi } from "vitest";

const electronMocks = vi.hoisted(() => ({
  frames: new Map<string, unknown>(),
  emitted: [] as Array<{ name: string; payload: unknown }>,
}));

vi.mock("electron", () => ({
  webFrameMain: {
    fromId: (processId: number, routingId: number) =>
      electronMocks.frames.get(`${processId}:${routingId}`) ?? null,
  },
}));
vi.mock("../ipc/events", () => ({
  emitEvent: (name: string, payload: unknown) =>
    electronMocks.emitted.push({ name, payload }),
}));

import type { BrowserWindow } from "electron";
import {
  BrowserFrameNamePins,
  attachIframeLoadFailureReporter,
  browserFrameLoadFailure,
} from "../ipc/iframe-load-failures";

describe("Browser iframe load failures", () => {
  it("reports a failed http(s) load of a pinned Browser frame without credentials", () => {
    expect(
      browserFrameLoadFailure({
        frameName: "zeros-browser-tab-1",
        errorCode: -102,
        validatedUrl: "http://user:secret@localhost:3000/login",
      }),
    ).toEqual({
      frameName: "zeros-browser-tab-1",
      url: "http://localhost:3000/login",
      errorCode: -102,
    });
  });

  it("ignores cancellations, unknown frames and non-web documents", () => {
    const base = {
      frameName: "zeros-browser-tab-1",
      errorCode: -105,
      validatedUrl: "https://acme.dev/",
    };
    expect(browserFrameLoadFailure({ ...base, errorCode: -3 })).toBeNull();
    expect(browserFrameLoadFailure({ ...base, errorCode: 0 })).toBeNull();
    expect(browserFrameLoadFailure({ ...base, frameName: null })).toBeNull();
    expect(
      browserFrameLoadFailure({ ...base, validatedUrl: "file:///etc/hosts" }),
    ).toBeNull();
    expect(browserFrameLoadFailure({ ...base, validatedUrl: "not a url" })).toBeNull();
  });

  it("keeps the name a frame had when it was created", () => {
    const pins = new BrowserFrameNamePins();
    pins.pin(7, "zeros-browser-tab-a");
    // A visited page renaming itself cannot claim another tab's frame.
    pins.pin(7, "zeros-browser-tab-b");
    pins.pin(8, "ad-frame");
    expect(pins.name(7)).toBe("zeros-browser-tab-a");
    expect(pins.name(8)).toBeNull();
    pins.clear();
    expect(pins.name(7)).toBeNull();
  });

  it("bounds the pinned frames", () => {
    const pins = new BrowserFrameNamePins();
    for (let id = 0; id < 600; id += 1) pins.pin(id, `zeros-browser-tab-${id}`);
    expect(pins.name(0)).toBeNull();
    expect(pins.name(599)).toBe("zeros-browser-tab-599");
  });

  it("reports an error page's failure on did-fail-provisional-load, which Electron emits first", () => {
    const handlers = new Map<string, (...args: unknown[]) => void>();
    const mainFrame = { parent: null };
    const frame = { parent: mainFrame, frameTreeNodeId: 41, name: "zeros-browser-tab-1" };
    electronMocks.frames.set("9:3", frame);
    electronMocks.emitted.length = 0;
    const win = {
      webContents: {
        mainFrame,
        on: (name: string, handler: (...args: unknown[]) => void) => handlers.set(name, handler),
      },
      on: () => undefined,
    } as unknown as BrowserWindow;
    attachIframeLoadFailureReporter(win);
    handlers.get("frame-created")?.({}, { frame });
    handlers.get("did-fail-provisional-load")?.(
      {}, -102, "ERR_CONNECTION_REFUSED", "http://localhost:3000/", false, 9, 3,
    );
    expect(electronMocks.emitted).toEqual([
      {
        name: "browser-frame-load-failed",
        payload: { frameName: "zeros-browser-tab-1", url: "http://localhost:3000/", errorCode: -102 },
      },
    ]);
    expect(handlers.has("did-fail-load")).toBe(true);
  });
});
