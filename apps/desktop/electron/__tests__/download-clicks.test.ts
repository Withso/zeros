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

  it("counts it when the person sends the page somewhere, and once more for the page that arrives", () => {
    clicks.press("tab");
    clicks.isNew("tab", false);
    clicks.send("tab");
    // The page before it still starts one, and moves about in itself.
    expect(clicks.isNew("tab", false)).toBe(true);
    clicks.start("tab", false);
    clicks.start("tab", true);
    clicks.arrive("tab");
    expect(clicks.isNew("tab", false)).toBe(true);
    expect(clicks.isNew("tab", false)).toBe(false);
  });

  it("says when the page arrives that the person asked for, or a file in its place, once", () => {
    expect([clicks.arrive("tab"), clicks.replaces("tab")]).toEqual([false, false]);
    clicks.send("tab");
    clicks.start("tab", false);
    expect([clicks.arrive("tab"), clicks.arrive("tab"), clicks.replaces("tab")]).toEqual([true, false, false]);
    clicks.send("tab");
    clicks.start("tab", false);
    expect([clicks.replaces("tab"), clicks.replaces("tab")]).toEqual([true, false]);
    // A click in the page starts one more, in place of nothing.
    clicks.send("tab");
    clicks.press("tab");
    expect(clicks.replaces("tab")).toBe(false);
  });

  it("says when the page arrives that the app loaded anew, which is no click", () => {
    const arrives = () => { clicks.start("tab", false); return clicks.arrive("tab"); };
    clicks.renew("tab");
    expect(arrives()).toBe(false);
    clicks.press("tab");
    clicks.isNew("tab", false);
    clicks.renew("tab");
    expect([clicks.isNew("tab", false), arrives(), clicks.replaces("tab"), clicks.isNew("tab", false), arrives()]).toEqual([false, true, false, false, false]);
    // The person's own Reload stays one, whatever the app does meanwhile.
    clicks.send("tab");
    clicks.renew("tab");
    expect([clicks.isNew("tab", false), arrives(), clicks.isNew("tab", false)]).toEqual([true, true, true]);
    clicks.renew("tab");
    clicks.send("tab");
    expect([clicks.isNew("tab", false), arrives(), clicks.isNew("tab", false)]).toEqual([true, true, true]);
  });

  it("doesn't count where a page goes by itself", () => {
    clicks.press("tab");
    clicks.isNew("tab", false);
    const reloadsItself = (page: string) => { clicks.start(page, false); clicks.arrive(page); };
    reloadsItself("tab");
    reloadsItself("never seen");
    expect(clicks.isNew("tab", false)).toBe(false);
    // The person's address was a file, or they went back in the same page.
    for (const inPage of [false, true]) {
      clicks.send("tab");
      clicks.isNew("tab", true);
      clicks.start("tab", inPage);
      reloadsItself("tab");
      expect(clicks.isNew("tab", false)).toBe(false);
    }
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
