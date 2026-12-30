// @ts-expect-error It comes without types.
import { JSDOM } from "jsdom";
import type { WebContents } from "electron";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PICKER_SCRIPT } from "../../iframe-picker-script";
import { PagePicker } from "../page-picker";

// Local's picker in a page of another computer. All that is heard there is the page's own word: bounded, and passed on as text.

const URL = "http://localhost:5173/cart", say = (op: string, more = {}) => ({ type: `zeros:picker:${op}`, ...more });
function page(url = URL) {
  const heard: string[][] = [], mains: string[] = [];
  let window = new JSDOM("<a id=picker name=picker>x</a>", { runScripts: "outside-only", pretendToBeVisual: true }).window, gone: (() => void)[] = [], asks = 0;
  const contents = {
    getURL: () => url, isDestroyed: () => false,
    mainFrame: { executeJavaScript: async (code: string) => { mains.push(code); } },
    // As Electron's: what waits there fails when its page goes.
    executeJavaScriptInIsolatedWorld: (world: number, [{ code }]: [{ code: string }]) => {
      expect([0, 999]).not.toContain(world);
      if (code.startsWith("new Promise")) asks += 1;
      return Promise.race([Promise.resolve(window.eval(code) as unknown), new Promise((_, fail) => { gone.push(() => fail(new Error("gone"))); })]);
    },
  };
  const picker = new PagePicker(contents as unknown as WebContents, said => heard.push(said));
  const speaks = (data: unknown, source: unknown = window) => window.dispatchEvent(new window.MessageEvent("message", { data, source: source as never }));
  return { picker, heard, mains, speaks, asks: () => asks, window: () => window, all: () => heard.flat().map(text => JSON.parse(text) as { type: string }), goes: (next = URL) => { url = next; window = new JSDOM("", { runScripts: "outside-only" }).window; picker.left(); for (const fail of gone) fail(); gone = []; } };
}
const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
afterEach(() => { vi.useRealTimers(); });

it("puts Local's picker into a page that has loaded, and hears what that says as text", async () => {
  const { picker, mains, speaks, heard, asks } = page();
  picker.load();
  await settle();
  expect(mains).toEqual([PICKER_SCRIPT]);
  speaks(say("ready"));
  await settle();
  expect(heard).toEqual([['{"type":"zeros:picker:ready"}']]);
  await settle(50);
  speaks(say("single-selected", { payload: { selector: "#title", "text": "</script>" } }));
  await settle();
  expect(heard[1]).toEqual(['{"type":"zeros:picker:single-selected","payload":{"selector":"#title","text":"</script>"}}']);
  // Asked for once more it isn't heard twice.
  picker.load();
  await settle(50);
  speaks(say("exited"));
  await settle(50);
  expect([heard.length, asks()]).toEqual([3, 4]);
});

it("hears only the page itself, and only what a picker says", async () => {
  const { picker, speaks, heard, window } = page();
  picker.load();
  await settle();
  const frame = new JSDOM("").window;
  for (const [data, source] of [[say("ready"), frame], [say("ready"), null], [say("activate")], [say("fork-result", { ok: true })], [say("toString")], [{ type: "other" }], ["zeros:picker:ready"], [null], [{ type: { toString: () => "zeros:picker:ready" } }]] as const) speaks(data, source === undefined ? window() : source);
  await settle(50);
  expect(heard).toEqual([]);
});

it("passes on only so much, however much a page says", async () => {
  const { picker, speaks, heard, all } = page();
  picker.load();
  await settle();
  speaks(say("ready", { text: "a".repeat(600_000) }));
  await settle(50);
  expect(heard).toEqual([]);
  // One is taken at once. Of the rest, what fits waits its turn.
  for (let count = 0; count < 10_000; count += 1) speaks(say("page-scroll", { x: 0, y: count }));
  await settle();
  expect(all()).toHaveLength(1);
  await settle(20);
  expect(all().length).toBeLessThanOrEqual(65);
  // Large ones keep it waiting for longer.
  await settle(1_000);
  heard.length = 0;
  let sent = 0;
  for (let ms = 0; ms < 1_000; ms += 10) { speaks(say("picks-changed", { text: "a".repeat(400_000) })); sent += 1; await settle(10); }
  expect([sent, heard.flat().join("").length < 3_000_000, heard.length > 1]).toEqual([100, true, true]);
});

it("lets go of a page that goes, and starts anew with the next", async () => {
  const { picker, speaks, heard, goes, mains, all } = page();
  picker.load();
  await settle();
  goes("http://localhost:5173/pay");
  await settle(50);
  speaks(say("ready"));
  await settle(50);
  expect(heard).toEqual([]);
  picker.load();
  await settle();
  speaks(say("exited"));
  await settle();
  expect([mains.length, all()]).toEqual([2, [{ type: "zeros:picker:exited" }]]);
  // An error page, or a page of a kind that Local's picker never gets either.
  goes("chrome-error://chromewebdata/");
  picker.load();
  await settle();
  expect(mains.length).toBe(2);
});

it("tells the picker what the app says, as data", async () => {
  const { picker, window } = page(), got: unknown[] = [];
  Object.assign(window(), { postMessage: (message: unknown, to: string) => got.push([message, to]) });
  const pins = say("set-pins", { pins: [{ id: "\u2028\"'`${alert(1)}</script>", number: 1, targets: [] }] });
  picker.say(pins);
  await settle();
  expect(got).toEqual([]);
  picker.load();
  picker.say(pins);
  await settle();
  expect(JSON.parse(JSON.stringify(got))).toEqual([[pins, "*"]]);
});

it("waits until the page has drawn what it was told, and not for long", async () => {
  const { picker, window } = page();
  // No picker, nothing to wait for.
  await picker.drawn();
  picker.load();
  await settle();
  let there = false;
  const frames: (() => void)[] = [];
  window().requestAnimationFrame = (run: () => void) => frames.push(run);
  void picker.drawn().then(() => { there = true; });
  await settle();
  frames.shift()!();
  await settle();
  expect([there, frames.length]).toEqual([false, 1]);
  frames.shift()!();
  await settle();
  expect(there).toBe(true);
  // A page that nobody can see draws nothing.
  there = false;
  void picker.drawn().then(() => { there = true; });
  await settle(1_000);
  expect(there).toBe(true);
});
