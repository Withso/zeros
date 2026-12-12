import { describe, expect, it } from "vitest";

import { FrameCrashWatch } from "../browser/frame-crashes";
import { decideFramePopupSource } from "../browser/frame-popups";

const APP_DEV = "http://localhost:5193";
const isAppDocumentUrl = (url: string) => url.startsWith(`${APP_DEV}/`) || url === APP_DEV;
const frames = [
  { frameName: "zeros-browser-a", origins: ["http://localhost:3000", "https://embed.example"] },
  { frameName: "zeros-browser-b", origins: ["https://staging.acme.dev"] },
];

describe("decideFramePopupSource", () => {
  it("never takes a popup with no referrer and no focused frame for the app's", () => {
    // A preview page's timer `window.open(url, "_blank", "noreferrer")`, or one
    // sent with Referrer-Policy: no-referrer, while the person is in the app's
    // UI looks exactly like a packaged app link. App links never come here
    // (renderer/platform/external-links.ts), so it is dropped.
    expect(
      decideFramePopupSource({ referrerUrl: "", isAppDocumentUrl, focusedFrameName: null, frames }),
    ).toEqual({ source: "unknown-frame" });
  });

  it("knows the dev renderer's own document", () => {
    expect(
      decideFramePopupSource({
        referrerUrl: `${APP_DEV}/`,
        isAppDocumentUrl,
        focusedFrameName: null,
        frames,
      }),
    ).toEqual({ source: "app" });
  });

  it("gives a page's noreferrer link to the tab whose frame has focus", () => {
    expect(
      decideFramePopupSource({
        referrerUrl: "",
        isAppDocumentUrl,
        focusedFrameName: "zeros-browser-b",
        frames,
      }),
    ).toEqual({ source: "frame", frameNames: ["zeros-browser-b"] });
  });

  it("gives a page's popup to the tab showing its site, even without focus", () => {
    expect(
      decideFramePopupSource({
        referrerUrl: "https://staging.acme.dev/login",
        isAppDocumentUrl,
        focusedFrameName: null,
        frames,
      }),
    ).toEqual({ source: "frame", frameNames: ["zeros-browser-b"] });
    // A nested frame's site counts for the tab holding it.
    expect(
      decideFramePopupSource({
        referrerUrl: "https://embed.example/",
        isAppDocumentUrl,
        focusedFrameName: null,
        frames,
      }),
    ).toEqual({ source: "frame", frameNames: ["zeros-browser-a"] });
  });

  it("prefers the focused tab when several show the site", () => {
    const twins = [
      { frameName: "zeros-browser-a", origins: ["http://localhost:3000"] },
      { frameName: "zeros-browser-c", origins: ["http://localhost:3000"] },
    ];
    expect(
      decideFramePopupSource({
        referrerUrl: "http://localhost:3000/",
        isAppDocumentUrl,
        focusedFrameName: "zeros-browser-c",
        frames: twins,
      }),
    ).toEqual({ source: "frame", frameNames: ["zeros-browser-c"] });
    expect(
      decideFramePopupSource({
        referrerUrl: "http://localhost:3000/",
        isAppDocumentUrl,
        focusedFrameName: null,
        frames: twins,
      }),
    ).toEqual({ source: "frame", frameNames: ["zeros-browser-a", "zeros-browser-c"] });
  });

  it("never sends a non-app referrer to the person's browser", () => {
    expect(
      decideFramePopupSource({
        referrerUrl: "https://elsewhere.example/",
        isAppDocumentUrl,
        focusedFrameName: null,
        frames,
      }),
    ).toEqual({ source: "unknown-frame" });
    expect(
      decideFramePopupSource({
        referrerUrl: "zeros-design://frame/",
        isAppDocumentUrl,
        focusedFrameName: null,
        frames,
      }),
    ).toEqual({ source: "unknown-frame" });
  });
});

describe("FrameCrashWatch", () => {
  const live = { id: 7, frameName: "zeros-browser-a", state: "web" as const };
  const dead = { id: 7, frameName: null, state: "gone" as const };

  it("reports a web page's frame that stays gone on two polls, once", () => {
    const watch = new FrameCrashWatch();
    expect(watch.observe([live])).toEqual([]);
    expect(watch.observe([dead])).toEqual([]);
    expect(watch.observe([dead])).toEqual(["zeros-browser-a"]);
    expect(watch.observe([dead])).toEqual([]);
  });

  it("knows a frame from its last committed page when it dies before a poll", () => {
    const watch = new FrameCrashWatch();
    watch.committed(7, "zeros-browser-a", true);
    watch.observe([dead]);
    expect(watch.observe([dead])).toEqual(["zeros-browser-a"]);
  });

  it("ignores gone frames it never saw as a Browser frame's web page", () => {
    const watch = new FrameCrashWatch();
    expect(watch.observe([dead])).toEqual([]);
    expect(watch.observe([dead])).toEqual([]);
    const blank = { id: 8, frameName: "zeros-browser-b", state: "other" as const };
    watch.observe([blank]);
    watch.observe([{ ...dead, id: 8 }]);
    expect(watch.observe([{ ...dead, id: 8 }])).toEqual([]);
  });

  it("reports again after the frame came back and died again", () => {
    const watch = new FrameCrashWatch();
    watch.observe([live]);
    watch.observe([dead]);
    expect(watch.observe([dead])).toEqual(["zeros-browser-a"]);
    expect(watch.observe([live])).toEqual([]);
    watch.observe([dead]);
    expect(watch.observe([dead])).toEqual(["zeros-browser-a"]);
  });

  it("forgets closed tabs and keeps others apart", () => {
    const watch = new FrameCrashWatch();
    const other = { id: 9, frameName: "zeros-browser-b", state: "web" as const };
    watch.observe([live, other]);
    watch.observe([live, { ...dead, id: 9 }]);
    expect(watch.observe([live, { ...dead, id: 9 }])).toEqual(["zeros-browser-b"]);
    watch.observe([live]);
    expect(watch.size).toBe(1);
  });
});
