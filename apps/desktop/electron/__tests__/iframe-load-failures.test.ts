import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ webFrameMain: { fromId: () => null } }));

import {
  BrowserFrameNamePins,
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
});
