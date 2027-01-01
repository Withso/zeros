import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const electron = vi.hoisted(() => ({ byId: new Map<string, unknown>() }));
vi.mock("electron", () => ({
  webFrameMain: { fromId: (process: number, routing: number) => electron.byId.get(`${process}:${routing}`) ?? null },
}));

import { htmlFrameKind, htmlFrameName } from "../../shared/html-frame-name";
import { currentHtmlFrame, guardHtmlFrames, isHtmlFrame, placePickerInHtmlFrame } from "../html-frames";

const FILE = htmlFrameName("file", "a1");
const CARD = htmlFrameName("card", "b2");
const ARTIFACT = `zeros-artifact://artifact/${"a".repeat(64)}`;

interface FakeFrame {
  name: string;
  url: string;
  frameTreeNodeId: number;
  parent: FakeFrame | null;
  framesInSubtree: FakeFrame[];
  isDestroyed(): boolean;
}
let nextId = 1;
const frame = (name: string, url: string, parent: FakeFrame | null): FakeFrame => {
  const made: FakeFrame = { name, url, parent, frameTreeNodeId: nextId++, framesInSubtree: [], isDestroyed: () => false };
  electron.byId.set(`1:${made.frameTreeNodeId}`, made);
  return made;
};

function app() {
  const listeners = new Map<string, (...args: never[]) => void>();
  const mainFrame = frame("", "zeros://app/index.html", null);
  mainFrame.framesInSubtree = [mainFrame];
  const contents = { mainFrame, on: (event: string, listener: (...args: never[]) => void) => listeners.set(event, listener) };
  const left: string[] = [];
  guardHtmlFrames(contents as never, name => left.push(name));
  const emit = (event: string, ...args: unknown[]) => listeners.get(event)!(...(args as never[]));
  return {
    contents: contents as never,
    mainFrame,
    left,
    add(name: string, url = "", parent = mainFrame) {
      const made = frame(name, url, parent);
      mainFrame.framesInSubtree.push(made);
      emit("frame-created", {}, { frame: made });
      return made;
    },
    remove(gone: FakeFrame) {
      mainFrame.framesInSubtree = mainFrame.framesInSubtree.filter(kept => kept !== gone);
    },
    navigate(target: FakeFrame | null, url: string) {
      const preventDefault = vi.fn();
      emit("will-frame-navigate", { frame: target, url, isMainFrame: target === mainFrame, preventDefault });
      return preventDefault.mock.calls.length > 0;
    },
    commit(target: FakeFrame, url: string) {
      target.url = url;
      emit("did-frame-navigate", {}, url, 200, "", false, 1, target.frameTreeNodeId);
    },
  };
}

beforeEach(() => electron.byId.clear());

describe("the name of a closed-off frame", () => {
  it("says what the frame shows, and nothing else passes for one", () => {
    expect(htmlFrameKind(FILE)).toBe("file");
    expect(htmlFrameKind(CARD)).toBe("card");
    expect(htmlFrameName("file", ":r1:")).toBe("zeros-html-file-r1");
    for (const name of ["", "zeros-html-file-", "zeros-html-other-a", "zeros-browser-a", " zeros-html-file-a", "zeros-html-file-a\n", `zeros-html-file-${"a".repeat(65)}`, null, 4])
      expect(htmlFrameKind(name), String(name)).toBeNull();
  });
});

describe("the page of an HTML file stays where it is", () => {
  const targets = ["https://example.com/", "http://127.0.0.1:3000/", "data:text/html,x", "blob:null/1", "zeros://app/index.html#there",
    ARTIFACT, "about:blank", "about:srcdoc", "file:///etc/hosts", "mailto:a@b.example"];

  it("cancels every way out of the frame", () => {
    const window = app();
    const file = window.add(FILE, "about:srcdoc");
    for (const url of targets) expect(window.navigate(file, url), url).toBe(true);
  });

  it("cancels it for frames inside the page too", () => {
    const window = app();
    const file = window.add(FILE, "about:srcdoc");
    const inner = window.add("", "about:blank", file);
    const deeper = window.add("", "about:blank", inner);
    for (const url of targets) expect(window.navigate(inner, url) && window.navigate(deeper, url), url).toBe(true);
  });

  it("holds after the page renames its own frame", () => {
    const window = app();
    const file = window.add(FILE, "about:srcdoc");
    file.name = "zeros-browser-a";
    expect(window.navigate(file, "https://example.com/")).toBe(true);
    expect(isHtmlFrame(file as never)).toBe(true);
  });

  it("leaves every other frame alone", () => {
    const window = app();
    const file = window.add(FILE, "about:srcdoc");
    const browser = window.add("zeros-browser-a", "https://example.com/");
    const card = window.add(CARD, ARTIFACT);
    // A page can't make itself, or a frame inside it, one of ours.
    browser.name = FILE;
    const inside = window.add(FILE, "https://ads.example/", browser);
    for (const other of [browser, card, inside, window.mainFrame, null])
      expect(window.navigate(other, "https://example.com/next"), other?.name).toBe(false);
    expect(isHtmlFrame(browser as never)).toBe(false);
    expect(isHtmlFrame(inside as never)).toBe(false);
    expect(isHtmlFrame(file as never)).toBe(true);
    expect(isHtmlFrame(card as never)).toBe(true);
  });

  it("forgets frames that are gone", () => {
    const window = app();
    const file = window.add(FILE, "about:srcdoc");
    window.remove(file);
    window.add(htmlFrameName("file", "next"));
    expect(isHtmlFrame(file as never)).toBe(false);
  });
});

describe("the picker in a closed-off frame", () => {
  it("goes into the document Zeros put there, and only that", async () => {
    const window = app();
    const file = window.add(FILE, "about:srcdoc"), card = window.add(CARD, ARTIFACT);
    const inject = vi.fn(async () => true);
    expect(await placePickerInHtmlFrame(window.contents, FILE, inject)).toBe(true);
    expect(await placePickerInHtmlFrame(window.contents, CARD, inject)).toBe(true);
    expect(inject.mock.calls).toEqual([[file], [card]]);
    file.url = "about:srcdoc#there";
    expect(await placePickerInHtmlFrame(window.contents, FILE, inject)).toBe(true);
    inject.mockClear();
    for (const url of ["about:blank", "", "https://example.com/", "chrome-error://chromewebdata/", "data:text/html,x", "about:srcdocs", "zeros-artifact://other/x"]) {
      file.url = card.url = url;
      expect(await placePickerInHtmlFrame(window.contents, FILE, inject), url).toBe(false);
      expect(await placePickerInHtmlFrame(window.contents, CARD, inject), url).toBe(false);
    }
    file.url = ARTIFACT;
    expect(await placePickerInHtmlFrame(window.contents, FILE, inject)).toBe(false);
    expect(inject).not.toHaveBeenCalled();
  });

  it("refuses other names, Browser pages and pages that are gone", async () => {
    const window = app();
    const file = window.add(FILE, "about:srcdoc");
    window.add("zeros-browser-a", "https://example.com/");
    const inject = vi.fn(async () => true);
    for (const name of ["zeros-browser-a", htmlFrameName("file", "other"), "", undefined])
      expect(await placePickerInHtmlFrame(window.contents, name, inject)).toBe(false);
    file.isDestroyed = () => true;
    expect(await placePickerInHtmlFrame(window.contents, FILE, inject)).toBe(false);
    expect(inject).not.toHaveBeenCalled();
  });

  it("does not count for a page that took the place of the old one meanwhile", async () => {
    const window = app();
    const card = window.add(CARD, ARTIFACT);
    const next = `zeros-artifact://artifact/${"b".repeat(64)}`;
    expect(await placePickerInHtmlFrame(window.contents, CARD, async () => { window.commit(card, next); return true; })).toBe(false);
    // Nothing places it by itself: the new page only gets one when it is asked for again.
    const inject = vi.fn(async () => true);
    window.commit(card, ARTIFACT);
    expect(inject).not.toHaveBeenCalled();
    expect(await placePickerInHtmlFrame(window.contents, CARD, inject)).toBe(true);
  });

  it("follows an HTML file into the document an edit brings, without waiting for the one that is gone", async () => {
    const window = app();
    const file = window.add(FILE, "about:srcdoc"), card = window.add(CARD, ARTIFACT);
    // A script never answers when its document is replaced before it ran.
    const inject = vi.fn((_frame: unknown) => new Promise<boolean>(() => {}));
    const starts = placePickerInHtmlFrame(window.contents, FILE, inject);
    inject.mockImplementationOnce(() => new Promise(() => {})).mockResolvedValueOnce(true);
    window.commit(file, "about:srcdoc");
    await vi.waitFor(() => expect(inject).toHaveBeenCalledTimes(2));
    window.commit(file, "about:srcdoc");
    expect(await starts).toBe(true);
    expect(inject.mock.calls).toEqual([[file], [file], [file]]);
    // An artifact may have replaced its page itself, so its next one waits until the app asks.
    const asked = placePickerInHtmlFrame(window.contents, CARD, inject);
    window.commit(card, ARTIFACT);
    expect(await asked).toBe(false);
    expect(inject).toHaveBeenCalledTimes(4);
  });

  it("says when an artifact went elsewhere by itself, under the name the app gave it", () => {
    const window = app();
    const card = window.add(CARD, ARTIFACT), browser = window.add("zeros-browser-a", "https://example.com/");
    // The app shows another document there.
    window.commit(card, `zeros-artifact://artifact/${"b".repeat(64)}`);
    window.commit(browser, "https://example.com/next");
    expect(window.left).toEqual([]);
    card.name = "renamed";
    for (const url of ["https://example.com/", "about:blank", "data:text/html,x"]) window.commit(card, url);
    expect(window.left).toEqual([CARD, CARD, CARD]);
  });

  it("finds a frame by the name it was made with", () => {
    const window = app();
    const card = window.add(CARD, ARTIFACT);
    card.name = "renamed";
    expect(currentHtmlFrame(window.contents, CARD)).toBe(card);
    expect(currentHtmlFrame(window.contents, "renamed")).toBeNull();
  });
});

it("guards the frames of every main window before it loads anything", () => {
  const main = readFileSync("apps/desktop/electron/main.ts", "utf8");
  const create = main.slice(main.indexOf("function createMainWindow"), main.indexOf("setupDeepLink();"));
  const guard = create.search(/^ {2}guardHtmlFrames\(win\.webContents, frameName => emitEvent\("html-frame-left", \{ frameName \}\)\);$/m);
  expect(guard).toBeGreaterThan(0);
  expect(guard).toBeLessThan(create.search(/win\.load(URL|File)\(/));
  expect(create).toMatch(/^ {2}listenForAnnotateKey\(win\);$/m);
});
