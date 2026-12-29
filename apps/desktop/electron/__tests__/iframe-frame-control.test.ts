import { describe, expect, it, vi } from "vitest";

import {
  controlBrowserIframe,
  parseBrowserIframeControl,
  type BrowserIframeControl,
} from "../iframe-frame-control";

describe("ordinary Browser iframe controls", () => {
  it("replaces native preview history inside the admitted frame", async () => {
    const request = parseBrowserIframeControl({ frameName: "zeros-browser-native", action: "replace", url: "https://preview.example.test/assets" });
    expect(request).toEqual({ frameName: "zeros-browser-native", action: "replace", url: "https://preview.example.test/assets" });
    const executeJavaScript = vi.fn(async () => undefined);
    expect(await controlBrowserIframe({ isDestroyed: () => false, executeJavaScript, reload: () => true }, request as BrowserIframeControl)).toBe(true);
    expect(executeJavaScript).toHaveBeenCalledWith('location.replace("https://preview.example.test/assets")', true);
    expect(parseBrowserIframeControl({ frameName: "zeros-browser-native", action: "replace", url: "file:///tmp/unsafe" })).toBeNull();
  });

  it("accepts only a bounded named Browser frame and fixed control action", () => {
    expect(
      parseBrowserIframeControl({
        frameName: "zeros-browser-tab-123",
        action: "back",
      }),
    ).toEqual({ frameName: "zeros-browser-tab-123", action: "back" });
    expect(
      parseBrowserIframeControl({
        frameName: "zeros-browser-tab-123",
        action: "execute",
        script: "require('node:fs').rmSync('/')",
      }),
    ).toBeNull();
    expect(
      parseBrowserIframeControl({ frameName: "main", action: "reload" }),
    ).toBeNull();
  });

  it("passes Leave on only for actions a page can hold back", () => {
    const frameName = "zeros-browser-tab-123";
    const url = "https://example.com/";
    for (const action of ["back", "forward", "reload"])
      expect(parseBrowserIframeControl({ frameName, action, leave: true })).toEqual({ frameName, action, leave: true });
    expect(parseBrowserIframeControl({ frameName, action: "navigate", url, leave: true }))
      .toEqual({ frameName, action: "navigate", url, leave: true });
    expect(parseBrowserIframeControl({ frameName, action: "reload", leave: "yes" })).toEqual({ frameName, action: "reload" });
    for (const action of ["stop", "close", "form"])
      expect(parseBrowserIframeControl({ frameName, action, leave: true })).toEqual({ frameName, action });
    expect(parseBrowserIframeControl({ frameName, action: "replace", url, leave: true }))
      .toEqual({ frameName, action: "replace", url });
  });

  it("canonicalizes only HTTP(S) address navigation without credentials", () => {
    expect(
      parseBrowserIframeControl({
        frameName: "zeros-browser-tab-123",
        action: "navigate",
        url: "https://user:secret@example.com/path?q=1",
      }),
    ).toEqual({
      frameName: "zeros-browser-tab-123",
      action: "navigate",
      url: "https://example.com/path?q=1",
    });
    expect(
      parseBrowserIframeControl({
        frameName: "zeros-browser-tab-123",
        action: "navigate",
        url: "file:///tmp/secret",
      }),
    ).toBeNull();
  });

  it("traverses the live frame history and reloads without replacing the iframe", async () => {
    const executeJavaScript = vi.fn(() => Promise.resolve());
    const reload = vi.fn(() => true);
    const frame = {
      isDestroyed: () => false,
      executeJavaScript,
      reload,
    };

    await expect(controlBrowserIframe(frame, { action: "back" })).resolves.toBe(
      true,
    );
    await expect(
      controlBrowserIframe(frame, { action: "forward" }),
    ).resolves.toBe(true);
    await expect(
      controlBrowserIframe(frame, {
        action: "navigate",
        url: "https://example.com/next",
      }),
    ).resolves.toBe(true);
    await expect(
      controlBrowserIframe(frame, { action: "reload" }),
    ).resolves.toBe(true);

    expect(executeJavaScript.mock.calls).toEqual([
      ["history.back()", true],
      ["history.forward()", true],
      ['location.assign("https://example.com/next")', true],
    ]);
    expect(reload).toHaveBeenCalledOnce();
  });

  it("stops the frame's own loading from its current document", async () => {
    const request = parseBrowserIframeControl({
      frameName: "zeros-browser-tab-123",
      action: "stop",
    });
    expect(request).toEqual({ frameName: "zeros-browser-tab-123", action: "stop" });
    const executeJavaScript = vi.fn(() => Promise.resolve());
    const reload = vi.fn(() => true);
    await expect(
      controlBrowserIframe(
        { isDestroyed: () => false, executeJavaScript, reload },
        { action: "stop" },
      ),
    ).resolves.toBe(true);
    expect(executeJavaScript.mock.calls).toEqual([["window.stop()", false]]);
    expect(reload).not.toHaveBeenCalled();
  });

  it("fails closed for a destroyed frame or a dispatch error", async () => {
    await expect(
      controlBrowserIframe(
        {
          isDestroyed: () => true,
          executeJavaScript: vi.fn(() => Promise.resolve()),
          reload: vi.fn(() => true),
        },
        { action: "back" },
      ),
    ).resolves.toBe(false);

    await expect(
      controlBrowserIframe(
        {
          isDestroyed: () => false,
          executeJavaScript: () => {
            throw new Error("frame detached");
          },
          reload: () => true,
        },
        { action: "forward" },
      ),
    ).resolves.toBe(false);
  });
});
