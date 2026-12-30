import { beforeEach, describe, expect, it } from "vitest";

import { DownloadClicks, isPress } from "../browser/download-clicks";

let time = 1_000_000;
let clicks: DownloadClicks;
beforeEach(() => {
  time = 1_000_000;
  clicks = new DownloadClicks(() => time);
});

describe("which click a download belongs to", () => {
  it("counts one click for all files it starts, and each further click anew", () => {
    clicks.press("tab");
    expect(clicks.isNew("tab", true)).toBe(true);
    expect(clicks.isNew("tab", true)).toBe(false);
    time += 60_000;
    expect(clicks.isNew("tab", false)).toBe(false);
    clicks.press("tab");
    expect(clicks.isNew("tab", true)).toBe(true);
  });

  it("counts a click whose file comes long after it", () => {
    clicks.press("tab");
    clicks.isNew("tab", true);
    clicks.press("tab");
    time += 60_000;
    expect(clicks.isNew("tab", false)).toBe(true);
  });

  it("doesn't take the answer on the card, or a click elsewhere, for one in the page", () => {
    clicks.press("tab");
    clicks.isNew("tab", true);
    clicks.press(null);
    clicks.answered("tab");
    // Chromium still counts the click in the page.
    expect(clicks.isNew("tab", true)).toBe(false);
    clicks.press("other tab");
    clicks.press(null);
    expect(clicks.isNew("tab", false)).toBe(false);
  });

  it("counts a click the page kept the focus from, and an address typed in the bar", () => {
    clicks.press("tab");
    clicks.isNew("tab", true);
    clicks.press(null);
    expect(clicks.isNew("tab", true)).toBe(true);
  });

  it("counts a press nobody reported once", () => {
    clicks.press("tab");
    clicks.isNew("tab", true);
    time += 20_000;
    expect(clicks.isNew("tab", true)).toBe(true);
    expect(clicks.isNew("tab", true)).toBe(false);
  });

  it("takes a double click, a held key and typing for no further click", () => {
    expect(isPress({ type: "mouseUp", clickCount: 1 })).toBe(true);
    expect(isPress({ type: "mouseUp", clickCount: 2 })).toBe(false);
    expect(isPress({ type: "mouseDown", clickCount: 1 })).toBe(false);
    expect(isPress({ type: "keyDown", key: "Enter" })).toBe(true);
    expect(isPress({ type: "keyDown", key: " " })).toBe(true);
    expect(isPress({ type: "keyDown", key: "Enter", isAutoRepeat: true })).toBe(false);
    expect(isPress({ type: "keyDown", key: "a" })).toBe(false);
    expect(isPress({ type: "keyUp", key: "Enter" })).toBe(false);
  });
});
