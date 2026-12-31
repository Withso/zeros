import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

import {
  CAPTURE_FIT_PIXELS_MAX,
  CAPTURE_OUTPUT_PIXELS_MAX,
  browserFrameBoundsScript,
  captureFitScale,
  captureFitSize,
  clampCaptureRegion,
  isBrowserFrameName,
  parseCaptureRegionArgs,
  parseFrameBounds,
  pickerAllowedForUrl,
} from "../iframe-picker-policy";
import { PICKER_SCRIPT } from "../iframe-picker-script";

describe("Design Mode picker frame policy", () => {
  it("allows external https pages, loopback dev servers and cloud preview origins", () => {
    expect(pickerAllowedForUrl("https://www.apple.com/")).toBe(true);
    expect(pickerAllowedForUrl("http://example.com/path?q=1")).toBe(true);
    expect(pickerAllowedForUrl("http://localhost:3000/")).toBe(true);
    expect(pickerAllowedForUrl("http://127.0.0.1:5173/app")).toBe(true);
    expect(
      pickerAllowedForUrl("https://p-3000-abc123.preview.example.test/"),
    ).toBe(true);
  });

  it("rejects every non-web scheme and malformed URL", () => {
    for (const url of [
      "",
      "about:blank",
      "about:srcdoc",
      "data:text/html,<p>x</p>",
      "file:///etc/hosts",
      "blob:https://example.com/0f2c",
      "chrome-extension://abc/page.html",
      "chrome-error://chromewebdata/",
      "devtools://devtools/bundled/inspector.html",
      "javascript:alert(1)",
      "zeros://app/index.html",
      "not a url",
      `https://example.com/${"a".repeat(40_000)}`,
    ]) {
      expect(pickerAllowedForUrl(url), url).toBe(false);
    }
  });

  it("accepts only bounded zeros-browser frame names", () => {
    expect(isBrowserFrameName("zeros-browser-tab-1")).toBe(true);
    expect(isBrowserFrameName("zeros-browser-")).toBe(false);
    expect(isBrowserFrameName("main")).toBe(false);
    expect(isBrowserFrameName(`zeros-browser-${"x".repeat(400)}`)).toBe(false);
    expect(isBrowserFrameName(42)).toBe(false);
  });
});

describe("capture-region validation", () => {
  it("requires a Browser frame name and finite, positive geometry", () => {
    expect(
      parseCaptureRegionArgs({
        frameName: "zeros-browser-a",
        x: 10,
        y: 20,
        width: 30,
        height: 40,
      }),
    ).toEqual({
      frameName: "zeros-browser-a",
      rect: { x: 10, y: 20, width: 30, height: 40 },
    });
    for (const bad of [
      null,
      "x",
      { x: 1, y: 1, width: 1, height: 1 },
      { frameName: "devtools", x: 1, y: 1, width: 1, height: 1 },
      { frameName: "zeros-browser-a", x: Number.NaN, y: 1, width: 1, height: 1 },
      { frameName: "zeros-browser-a", x: 1, y: Infinity, width: 1, height: 1 },
      { frameName: "zeros-browser-a", x: -5, y: 1, width: 1, height: 1 },
      { frameName: "zeros-browser-a", x: 1, y: 1, width: 0, height: 1 },
      { frameName: "zeros-browser-a", x: 1, y: 1, width: 1e9, height: 1 },
      { frameName: "zeros-browser-a", x: "1", y: 1, width: 1, height: 1 },
    ]) {
      expect(parseCaptureRegionArgs(bad)).toBeNull();
    }
  });

  it("asks for a scaled capture only with fit set to true", () => {
    const args = { frameName: "zeros-browser-a", x: 1, y: 1, width: 10, height: 10 };
    expect(parseCaptureRegionArgs({ ...args, fit: true })?.fit).toBe(true);
    expect(parseCaptureRegionArgs({ ...args, fit: "yes" })).not.toHaveProperty("fit");
    expect(parseCaptureRegionArgs(args)).not.toHaveProperty("fit");
  });

  it("scales only a region down to the output budget, within the read budget", () => {
    expect(captureFitScale(1000, false)).toBe(1);
    expect(captureFitScale(CAPTURE_OUTPUT_PIXELS_MAX + 1, false)).toBeNull();
    expect(captureFitScale(CAPTURE_OUTPUT_PIXELS_MAX * 4, true)).toBe(0.5);
    expect(captureFitScale(CAPTURE_FIT_PIXELS_MAX + 1, true)).toBeNull();
    expect(captureFitScale(0, true)).toBeNull();
    expect(captureFitScale(1.5, true)).toBeNull();
  });

  it("sizes a region screenshot by its own pixels, not the dense-screen estimate", () => {
    // 1600 × 1000 device px fits: a standard screen's region is sent whole even
    // when the estimate (a 2x screen elsewhere) was four times that.
    expect(captureFitSize({ width: 1600, height: 1000 })).toEqual({ width: 1600, height: 1000 });
    expect(captureFitSize({ width: 4000, height: 4000 })).toEqual({ width: 2000, height: 2000 });
    const odd = captureFitSize({ width: 5000, height: 1 });
    expect(odd.width * odd.height).toBeLessThanOrEqual(CAPTURE_OUTPUT_PIXELS_MAX);
    expect(odd.height).toBe(1);
  });

  it("clamps a forged full-window rect to the iframe's own bounds", () => {
    const frame = { left: 240.5, top: 88, right: 1000.25, bottom: 700 };
    expect(
      clampCaptureRegion(
        { x: 0, y: 0, width: 5000, height: 5000 },
        frame,
        { width: 1280, height: 800 },
      ),
    ).toEqual({ x: 241, y: 88, width: 759, height: 612 });
  });

  it("returns null for rects entirely outside the iframe", () => {
    const frame = { left: 200, top: 100, right: 600, bottom: 500 };
    const content = { width: 1280, height: 800 };
    // App sidebar, left of the iframe.
    expect(
      clampCaptureRegion({ x: 0, y: 100, width: 199, height: 300 }, frame, content),
    ).toBeNull();
    // Below the iframe.
    expect(
      clampCaptureRegion({ x: 200, y: 500, width: 100, height: 100 }, frame, content),
    ).toBeNull();
  });

  it("also clamps to the window content area", () => {
    expect(
      clampCaptureRegion(
        { x: 100, y: 100, width: 900, height: 900 },
        { left: 0, top: 0, right: 2000, bottom: 2000 },
        { width: 800, height: 600 },
      ),
    ).toEqual({ x: 100, y: 100, width: 700, height: 500 });
  });

  it("goes from the page's pixels to the window's, and never past the frame", () => {
    const frame = { left: 101, top: 51, right: 303, bottom: 203 }, all = { x: 0, y: 0, width: 9000, height: 9000 }, content = { width: 1280, height: 800 };
    // 126.25 … 378.75, 63.75 … 253.75
    expect(clampCaptureRegion(all, frame, content, 1.25)).toEqual({ x: 127, y: 64, width: 251, height: 189 });
    // 1.1 × 200 is 220.00000000000003 for the computer, and no pixel less for that.
    expect(clampCaptureRegion(all, { left: 200, top: 100, right: 400, bottom: 300 }, content, 1.1)).toEqual({ x: 220, y: 110, width: 220, height: 220 });
    // At 80% the window holds more of the page's pixels than of its own.
    expect(clampCaptureRegion(all, { left: 0, top: 0, right: 1600, bottom: 1000 }, content, 0.8)).toEqual({ x: 0, y: 0, width: 1280, height: 800 });
  });

  it("parses only finite, non-empty frame bounds", () => {
    expect(parseFrameBounds({ left: 1, top: 2, right: 3, bottom: 4 })).toEqual({
      left: 1,
      top: 2,
      right: 3,
      bottom: 4,
    });
    expect(parseFrameBounds(null)).toBeNull();
    expect(parseFrameBounds({ left: 1, top: 2, right: 1, bottom: 4 })).toBeNull();
    expect(
      parseFrameBounds({ left: 1, top: 2, right: Number.NaN, bottom: 4 }),
    ).toBeNull();
  });
});

describe("browser frame bounds script", () => {
  type FakeFrame = {
    name: string;
    isConnected?: boolean;
    inert?: boolean;
    visible?: boolean;
    rect?: { left: number; top: number; right: number; bottom: number };
  };
  function run(frameName: string, frames: FakeFrame[]): unknown {
    const document = {
      getElementsByTagName: (tag: string) =>
        tag === "iframe"
          ? frames.map((frame) => ({
              getAttribute: (attr: string) => (attr === "name" ? frame.name : null),
              isConnected: frame.isConnected ?? true,
              closest: (selector: string) =>
                selector === "[inert]" && frame.inert ? {} : null,
              checkVisibility: () => frame.visible ?? true,
              getBoundingClientRect: () =>
                frame.rect ?? { left: 0, top: 0, right: 10, bottom: 10 },
            }))
          : [],
    };
    return new Function("document", `return ${browserFrameBoundsScript(frameName)};`)(
      document,
    );
  }

  it("reads the single matching visible iframe", () => {
    expect(
      run("zeros-browser-a", [
        { name: "zeros-browser-b" },
        { name: "zeros-browser-a", rect: { left: 5, top: 6, right: 7, bottom: 8 } },
      ]),
    ).toEqual({ left: 5, top: 6, right: 7, bottom: 8 });
  });

  it("fails closed for inert, hidden, missing or ambiguous frames", () => {
    expect(run("zeros-browser-a", [{ name: "zeros-browser-a", inert: true }])).toBeNull();
    expect(run("zeros-browser-a", [{ name: "zeros-browser-a", visible: false }])).toBeNull();
    expect(run("zeros-browser-a", [])).toBeNull();
    expect(
      run("zeros-browser-a", [{ name: "zeros-browser-a" }, { name: "zeros-browser-a" }]),
    ).toBeNull();
  });

  it("embeds the frame name as a literal, not code", () => {
    const hostile = 'zeros-browser-");globalThis.pwned=1;("';
    expect(browserFrameBoundsScript(hostile)).toContain(JSON.stringify(hostile));
    expect(run(hostile, [{ name: hostile }])).toEqual({
      left: 0,
      top: 0,
      right: 10,
      bottom: 10,
    });
    expect((globalThis as { pwned?: number }).pwned).toBeUndefined();
  });
});

describe("injected picker script", () => {
  it("is syntactically valid", () => {
    expect(() => new Function(PICKER_SCRIPT)).not.toThrow();
  });

  it.each([
    ["Russian", "В", "KeyD", true],
    ["Hebrew", "ג", "KeyD", true],
    ["a printed D on a different key", "D", "KeyH", true],
    ["a different printed Latin letter", "E", "KeyD", false],
    ["a different physical key", "Г", "KeyU", false],
    ["punctuation", ",", "KeyD", false],
    ["a named key", "Dead", "KeyD", false],
  ])("handles Shift+Command+D from the preview page for %s", (_, key, code, toggles) => {
    const postMessage = vi.fn();
    const window = Object.assign(new EventTarget(), { parent: { postMessage } });
    const document = new EventTarget();
    runInNewContext(PICKER_SCRIPT, { window, document });
    expect(postMessage).toHaveBeenCalledWith({ type: "zeros:picker:ready" }, "*");
    postMessage.mockClear();

    const event = Object.assign(new Event("keydown", { cancelable: true }), {
      key, code, shiftKey: true, metaKey: true,
    });
    document.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(toggles);
    if (toggles) expect(postMessage).toHaveBeenCalledExactlyOnceWith({ type: "zeros:picker:toggle-request" }, "*");
    else expect(postMessage).not.toHaveBeenCalled();
  });

  it("listens for the person's own Design Mode keys, or for none", () => {
    const postMessage = vi.fn();
    const parent = { postMessage };
    const window = Object.assign(new EventTarget(), { parent });
    const document = new EventTarget();
    runInNewContext(PICKER_SCRIPT, { window, document });
    const tell = (keys: unknown) =>
      window.dispatchEvent(Object.assign(new Event("message"), { source: parent, data: { type: "zeros:picker:toggle-keys", keys } }));
    const toggles = (key: string, code: string, held: Partial<Record<"shiftKey" | "metaKey" | "ctrlKey" | "altKey", boolean>>) => {
      postMessage.mockClear();
      document.dispatchEvent(Object.assign(new Event("keydown", { cancelable: true }), { key, code, shiftKey: false, metaKey: false, ctrlKey: false, altKey: false, ...held }));
      return postMessage.mock.calls.length > 0;
    };
    const standard = ["D", "KeyD", { shiftKey: true, metaKey: true }] as const;

    tell({ key: "G", code: "KeyG", meta: true, control: true, alt: false, shift: false });
    expect(toggles("g", "KeyG", { metaKey: true, ctrlKey: true })).toBe(true);
    expect(toggles("п", "KeyG", { metaKey: true, ctrlKey: true })).toBe(true);
    expect(toggles("g", "KeyG", { metaKey: true })).toBe(false);
    expect(toggles(...standard)).toBe(false);
    tell({ key: "F6", code: "F6", meta: false, control: false, alt: false, shift: false });
    expect(toggles("F6", "F6", {})).toBe(true);
    tell(null);
    expect(toggles("F6", "F6", {})).toBe(false);
    expect(toggles(...standard)).toBe(false);
    tell(undefined);
    expect(toggles(...standard)).toBe(true);
  });

  it("paints overlays through CSSOM so strict style-src CSP pages still work", () => {
    // Fork snapshots serialize style attributes on detached clones; only the
    // rendered overlay and freeze layer must avoid CSP-governed attributes.
    const overlayCode = PICKER_SCRIPT.slice(
      PICKER_SCRIPT.indexOf("// ── Overlay paint"),
      PICKER_SCRIPT.indexOf("// ── Targeting"),
    );
    expect(overlayCode.length).toBeGreaterThan(1000);
    expect(overlayCode).not.toMatch(/setAttribute\("style"/);
    expect(overlayCode).not.toMatch(/document\.body\.appendChild/);
    expect(overlayCode).toContain("style.setProperty(name, styles[name], \"important\")");
  });

  it("isolates overlays in a closed shadow root and hides its sentinel", () => {
    expect(PICKER_SCRIPT).toContain('attachShadow({ mode: "closed" })');
    expect(PICKER_SCRIPT).toContain('"all": "initial"');
    expect(PICKER_SCRIPT).toMatch(
      /Object\.defineProperty\(window, SENTINEL, \{[\s\S]*?enumerable: false/,
    );
    expect(PICKER_SCRIPT).not.toMatch(/window\[SENTINEL\] =/);
  });
});
