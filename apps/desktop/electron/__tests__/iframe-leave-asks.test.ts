import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const main = vi.hoisted(() => ({
  commands: new Map<string, (args: Record<string, unknown>, event: unknown) => Promise<Record<string, unknown>>>(),
  frames: new Map<number, unknown>(),
}));
vi.mock("electron", () => ({
  webFrameMain: { fromId: (_process: number, routing: number) => main.frames.get(routing) ?? null },
  nativeImage: { createFromBuffer: vi.fn() },
  screen: { getAllDisplays: vi.fn(() => []) },
}));
vi.mock("../ipc/router", () => ({
  setCommand: (name: string, handler: never) => main.commands.set(name, handler),
}));
vi.mock("../ipc/events", () => ({ emitEvent: vi.fn() }));
vi.mock("../iframe-favicon", () => ({
  declaredIframeFaviconUrls: vi.fn(async () => []),
  iframeFaviconNavigationDisposition: vi.fn(() => "keep"),
  resolveIframeFaviconDataUrl: vi.fn(async () => null),
}));

import { closePastPageQuestions } from "../main-window-lifecycle";
import { emitEvent } from "../ipc/events";
import { registerIframePickerCommands } from "../ipc/iframe-picker";

const A = "zeros-browser-a";
const B = "zeros-browser-b";

/** A page as Chromium runs it: `unsaved` holds every way out until a question
 * is answered with "go", and `frozen` answers nothing at all. */
class Page {
  unsaved = false;
  frozen = false;
  gone: string[] = [];
  sent = 0;
  private listeners: Array<{ again: string; say: (report: unknown) => void }> = [];
  private forms = new Set<string>();
  readonly frame;
  constructor(
    readonly name: string,
    readonly routingId: number,
    private readonly contents: EventEmitter,
    parent: unknown,
  ) {
    this.frame = {
      name,
      url: `https://${name.at(-1)}.example/`,
      frameTreeNodeId: routingId,
      parent,
      framesInSubtree: [] as unknown[],
      isDestroyed: () => false,
      reload: vi.fn(() => {
        this.leave("reload");
        return true;
      }),
      executeJavaScript: vi.fn((code: string) => this.run(code)),
    };
    main.frames.set(routingId, this.frame);
  }
  private run(code: string): Promise<unknown> {
    if (this.frozen) return new Promise(() => undefined);
    const again = /"(zeros-[0-9a-f-]{36})"/.exec(code)?.[1];
    if (code.startsWith("new Promise") && again)
      return new Promise((say) => this.listeners.push({ again, say }));
    if (code.includes("dispatchEvent")) {
      if (again && this.forms.delete(again) && this.leave("form")) this.sent += 1;
      return Promise.resolve(true);
    }
    if (code === "document.title") return Promise.resolve("Draft");
    if (/^(location|history)\./.test(code)) this.leave(code);
    return Promise.resolve(undefined);
  }
  leave(how: string): boolean {
    if (this.unsaved) {
      const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      this.contents.emit("will-prevent-unload", event);
      if (!event.defaultPrevented) return false;
    }
    this.gone.push(how);
    if (how === "window") return true;
    this.contents.emit("did-start-navigation", { frame: this.frame, isSameDocument: false });
    return true;
  }
  /** The person's own click in the page. */
  click(kind: string, url?: string) {
    const listener = this.listeners.shift();
    this.leave(kind);
    // A page let go still says it had asked, before the next one replaces it.
    if (!this.unsaved) return;
    if (kind === "form" && listener) this.forms.add(listener.again);
    listener?.say({ kind: kind === "window" ? "history" : kind, url, active: true });
  }
}

function setup() {
  const contents = Object.assign(new EventEmitter(), { session: {}, mainFrame: {} as Record<string, unknown> });
  const win = Object.assign(new EventEmitter(), { webContents: contents, isDestroyed: () => false });
  const mainFrame = { name: "", url: "zeros://app/", frameTreeNodeId: 1, parent: null, isDestroyed: () => false, framesInSubtree: [] as unknown[] };
  contents.mainFrame = mainFrame;
  const a = new Page(A, 2, contents, mainFrame), b = new Page(B, 3, contents, mainFrame);
  mainFrame.framesInSubtree = [mainFrame, a.frame, b.frame];
  // In main.ts's order: a closing window answers before any tab is asked.
  closePastPageQuestions(win as never);
  const sent: string[] = [];
  registerIframePickerCommands({ mainWindow: win as never, onSend: (name) => sent.push(name) });
  for (const page of [a, b])
    contents.emit("did-frame-navigate", {}, page.frame.url, 200, "", false, 1, page.routingId);
  const owned = { sender: contents, senderFrame: mainFrame };
  const control = (args: Record<string, unknown>, event: unknown = owned) =>
    main.commands.get("browser:control-iframe")!({ frameName: A, ...args }, event);
  return { a, b, win, contents, control, mainFrame, sent };
}
const cards = () =>
  vi.mocked(emitEvent).mock.calls.filter(([name]) => name === "browser-frame-leave").map(([, payload]) => payload);
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(emitEvent).mockClear();
  main.commands.clear();
  main.frames.clear();
});
afterEach(() => vi.useRealTimers());

describe("a page that may have unsaved changes", () => {
  it.each([
    [{ action: "reload" }],
    [{ action: "back" }],
    [{ action: "forward" }],
    [{ action: "navigate", url: "https://a.example/next" }],
  ])("shows the card for %o, and Leave repeats it", async (request) => {
    const { a, control } = setup();
    a.unsaved = true;
    expect(await control(request)).toMatchObject({ ok: true });
    await settle();
    expect(cards()).toEqual([{ frameName: A, ...request }]);
    expect(a.gone).toEqual([]);
    // The tab says its old address again.
    expect(vi.mocked(emitEvent)).toHaveBeenCalledWith(
      "browser-frame-navigated",
      expect.objectContaining({ frameName: A, url: "https://a.example/", title: "Draft", loading: false }),
    );

    expect(await control({ ...request, leave: true })).toMatchObject({ ok: true });
    expect(a.gone).toHaveLength(1);
    expect(emitEvent).toHaveBeenCalledWith("browser-frame-leave-settled", { frameName: A });
    // Over with that: the next page's question is asked again.
    await control(request);
    await settle();
    expect(cards()).toHaveLength(2);
  });

  it("shows nothing when the page doesn't ask", async () => {
    const { a, control } = setup();
    await control({ action: "reload" });
    await control({ action: "navigate", url: "https://a.example/next" });
    await settle();
    expect(a.gone).toHaveLength(2);
    expect(cards()).toEqual([]);
  });

  it("asks in the tab whose page asked, also when it isn't the one in use", async () => {
    const { a, b, control } = setup();
    b.unsaved = true;
    b.click("link", "https://b.example/next");
    await control({ action: "reload" });
    await settle();
    expect(cards()).toEqual([
      { frameName: B, action: "navigate", url: "https://b.example/next", fromPage: true },
    ]);
    expect(a.gone).toEqual(["reload"]);
  });

  it("asks again after Stay for the next link", async () => {
    const { a } = setup();
    a.unsaved = true;
    a.click("link", "https://a.example/1");
    await vi.advanceTimersByTimeAsync(1_000);
    a.click("link", "https://a.example/2");
    await settle();
    expect(cards()).toHaveLength(2);
  });

  it("sends a held form once, however often Leave is clicked", async () => {
    const { a, control } = setup();
    a.unsaved = true;
    a.click("form", "https://a.example/save");
    await settle();
    expect(cards()).toEqual([{ frameName: A, action: "form", url: "https://a.example/save", fromPage: true }]);
    expect(a.sent).toBe(0);
    const [first, second] = await Promise.all([control({ action: "form" }), control({ action: "form" })]);
    expect(first).toMatchObject({ ok: true });
    expect(second).toMatchObject({ ok: false });
    expect(a.sent).toBe(1);
  });

  it("says so when a page that no longer answers can't be left", async () => {
    const { a, control } = setup();
    a.frozen = true;
    const answer = control({ action: "back", leave: true });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await answer).toMatchObject({ ok: false });
  });
});

describe("closing its tab", () => {
  it("holds the tab and asks", async () => {
    const { a, control } = setup();
    a.unsaved = true;
    const answer = control({ action: "close" });
    await settle();
    expect(await answer).toMatchObject({ ok: true, held: true });
    expect(cards()).toEqual([{ frameName: A, action: "close" }]);
  });

  it("lets the tab close when the page doesn't ask or doesn't answer", async () => {
    const { a, control } = setup();
    expect(await control({ action: "close" })).toMatchObject({ held: false });
    a.frozen = true;
    const answer = control({ action: "close" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await answer).toMatchObject({ held: false });
    expect(cards()).toEqual([]);
  });
});

it("asks nothing while the window closes, even with a card open", async () => {
  const { a, b, win, contents, control } = setup();
  a.unsaved = b.unsaved = true;
  await control({ action: "reload" });
  await settle();
  expect(cards()).toHaveLength(1);
  win.emit("close", {});
  a.click("window");
  b.click("window");
  expect([a.gone, b.gone]).toEqual([["window"], ["window"]]);
  await settle();
  expect(cards()).toHaveLength(1);
  expect(contents.listenerCount("will-prevent-unload")).toBe(2);
});

it("takes Leave and closing a tab only from the app's own page", async () => {
  const { a, contents, control } = setup();
  a.unsaved = true;
  const page = { sender: contents, senderFrame: a.frame };
  for (const request of [
    { action: "reload", leave: true },
    { action: "form" },
    { action: "close" },
  ]) expect(await control(request, page)).toMatchObject({ ok: false });
  expect(a.gone).toEqual([]);
  expect(cards()).toEqual([]);
});

describe("where the person sends a tab", () => {
  it.each([
    [{ action: "reload" }],
    [{ action: "back" }],
    [{ action: "forward" }],
    [{ action: "form" }],
    [{ action: "navigate", url: "https://shop.example/" }],
  ])("is told for %o, also when the page crashed", async (request) => {
    const { control, sent, mainFrame } = setup();
    await control(request);
    expect(sent).toEqual([A]);
    mainFrame.framesInSubtree = [mainFrame];
    expect(await control(request)).toMatchObject({ ok: false });
    expect(sent).toEqual([A, A]);
  });

  it("isn't for a stop, a close, a renewed preview, or anybody but the window", async () => {
    const { control, sent, contents } = setup();
    for (const request of [{ action: "stop" }, { action: "close" }, { action: "replace", url: "https://a.example/" }]) void control(request);
    await settle();
    await control({ action: "reload" }, { sender: contents, senderFrame: {} });
    expect(sent).toEqual([]);
  });
});
