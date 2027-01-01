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
  let window = new JSDOM("<a id=picker name=picker>x</a>", { runScripts: "outside-only", pretendToBeVisual: true }).window, gone: (() => void)[] = [], asks = 0, forged: unknown, kept = 0, waiting = 0, loads = false, late = false;
  const held: (() => void)[] = [];
  const contents = Object.assign(Object.create({ isLoadingMainFrame: () => loads }) as { isLoadingMainFrame: () => boolean }, {
    getURL: () => url, isDestroyed: () => false,
    mainFrame: { executeJavaScript: async (code: string) => { mains.push(code); } },
    // As Electron's: what is asked for while a page loads runs when that is over, in whatever is there then.
    executeJavaScriptInIsolatedWorld: (world: number, [script]: [{ code: string }]) => {
      expect([0, 999]).not.toContain(world);
      return contents.isLoadingMainFrame() || late ? new Promise(done => { held.push(() => done(contents.runs(script))); }) : contents.runs(script);
    },
    // What waits there fails when its page goes.
    runs: ({ code }: { code: string }): Promise<unknown> => {
      if (code.startsWith("new Promise")) asks += 1;
      const said = forged && code.startsWith("new Promise") ? forged : window.eval(code) as unknown;
      forged = undefined;
      const listens = code.includes("Symbol.for");
      if (listens) waiting += 1;
      return Promise.race([Promise.resolve(said).then(answer => { if (listens) waiting -= 1; if (Array.isArray(answer)) kept = Math.max(kept, answer.length); return answer; }), new Promise((_, fail) => { gone.push(() => fail(new Error("gone"))); })]);
    },
  });
  const picker = new PagePicker(contents as unknown as WebContents, said => heard.push(said));
  const speaks = (data: unknown, source: unknown = window) => window.dispatchEvent(new window.MessageEvent("message", { data, source: source as never }));
  return { picker, heard, mains, speaks, forges: (answer: unknown) => { forged = answer; }, kept: () => kept, asks: () => asks, waiting: () => waiting, window: () => window, loads: (now: boolean) => { loads = now; }, loading: () => contents.isLoadingMainFrame(), late: (now: boolean) => { late = now; }, arrive: () => { for (const run of held.splice(0)) run(); }, all: () => heard.flat().map(text => JSON.parse(text) as { type: string }), goes: (next = URL) => { url = next; window = new JSDOM("", { runScripts: "outside-only" }).window; picker.left(); for (const fail of gone) fail(); gone = []; } };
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
  const { picker, speaks, heard, all, kept } = page();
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
  expect([all().length <= 65, kept()]).toEqual([true, 64]);
  // Large ones keep it waiting for longer.
  await settle(1_000);
  heard.length = 0;
  let sent = 0;
  for (let ms = 0; ms < 1_000; ms += 10) { speaks(say("picks-changed", { text: "a".repeat(400_000) })); sent += 1; await settle(10); }
  expect([sent, heard.flat().join("").length < 3_000_000, heard.length > 1]).toEqual([100, true, true]);
});

it("counts again what a page's process gives, which may say anything", async () => {
  for (const [answer, letters, goesOn] of [
    [[1, null, { type: "zeros:picker:ready" }, "ready"], [5], true], [Array(1_000).fill("ready"), [64 * 5], true], [["a".repeat(600_000)], [], true], ["ready", [], false], [{ length: 1, 0: "ready" }, [], false],
  ] as const) {
    const { picker, heard, forges, asks, speaks } = page();
    forges(answer);
    picker.load();
    await settle(1_000);
    expect([heard.map(said => said.join("").length), asks() > 1]).toEqual([letters, goesOn]);
    // Put in anew, its picker is heard again.
    heard.length = 0;
    picker.load();
    speaks(say("ready"));
    await settle(500);
    expect(heard).toHaveLength(1);
    picker.left();
  }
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

it("hears the next page after one in which something happened while that came", async () => {
  const { picker, speaks, goes, loads, arrive, all } = page();
  picker.load();
  await settle();
  // Loaded anew, and scrolled meanwhile.
  loads(true);
  speaks(say("page-scroll", { y: 1 }));
  await settle(50);
  speaks(say("page-scroll", { y: 2 }));
  await settle(50);
  goes();
  loads(false);
  picker.load();
  arrive();
  await settle();
  speaks(say("single-selected"));
  await settle(50);
  expect(all()).toEqual([{ type: "zeros:picker:page-scroll", y: 1 }, { type: "zeros:picker:page-scroll", y: 2 }, { type: "zeros:picker:single-selected" }]);
});

it("takes nothing for a page that has gone, however late its listener gets to the next one", async () => {
  for (const first of [true, false]) {
    const { picker, speaks, goes, late, arrive, all, asks, waiting } = page();
    late(true);
    picker.load();
    late(false);
    goes();
    if (first) { arrive(); await settle(); }
    picker.load();
    await settle();
    if (!first) { arrive(); await settle(); }
    for (let y = 1; y < 4; y += 1) { speaks(say("page-scroll", { y })); await settle(50); }
    expect([all().map(said => (said as unknown as { y: number }).y), asks(), waiting()]).toEqual([[1, 2, 3], 5, 1]);
    picker.left();
  }
});

it("speaks with a page that never finishes loading", async () => {
  const { picker, speaks, loads, loading, window, all } = page(), got: unknown[] = [];
  Object.assign(window(), { postMessage: (message: unknown) => got.push(message) });
  loads(true);
  picker.load();
  picker.say(say("activate"));
  await settle();
  speaks(say("ready"));
  await settle();
  expect([JSON.parse(JSON.stringify(got)), all()]).toEqual([[say("activate")], [say("ready")]]);
  // To everybody else it still loads.
  expect(loading()).toBe(true);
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
  let there: unknown = false;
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
  void picker.drawn().then(() => { there = "late"; });
  await settle(1_000);
  expect(there).toBe("late");
});

it("tells the picker of a picture and hears what it marks, from that picker alone", async () => {
  const { picker, window, speaks } = page(), asked: unknown[] = [], pin = { box: { x: 1, y: 2, width: 20, height: 20 }, look: { color: "white" }, text: "1" };
  expect(await picker.stand(1, true)).toBeUndefined();
  picker.load();
  await settle();
  Object.assign(window(), { postMessage: (message: object) => asked.push(JSON.parse(JSON.stringify(message))) });
  const stands = async (still: number, bare: boolean, answers: Array<[unknown, unknown?]>) => {
    let got: unknown = "nothing";
    void picker.stand(still, bare).then(answer => { got = answer; });
    await settle();
    for (const [data, source] of answers) speaks(data, source === undefined ? window() : source);
    await settle();
    return got;
  };
  const stood = (still: number, more = {}) => say("stood", { still, scroll: { x: 0, y: 340 }, marks: [pin, { box: "none" }], ...more });
  expect(await stands(1, false, [[stood(1)]])).toEqual({ marks: [pin], scroll: { x: 0, y: 340 } });
  expect(await stands(2, true, [[stood(1)], [stood(2), new JSDOM("").window], [say("ready", { still: 2 })]])).toBe("nothing");
  expect(asked).toEqual([say("stand", { still: 1, bare: false }), say("stand", { still: 2, bare: true })]);
  // It isn't waited for any longer, and nobody goes on listening for it.
  await settle(1_000);
  expect(await stands(3, true, [[stood(3, { scroll: { x: "0", y: null }, marks: 7 })]])).toEqual({ marks: [] });
  expect(await stands(4, true, [[stood(4, { marks: [{ ...pin, text: "a".repeat(600_000) }] })]])).toBeUndefined();
  // A page's process may answer anything.
  for (const [answer, reads] of [[7, false], ["{", false], ["7", true], ["null", true], ["[]", true], [`["${"a".repeat(600_000)}"]`, false]] as const) {
    const { picker, forges } = page();
    picker.load();
    await settle();
    forges(answer);
    expect(await picker.stand(1, true)).toEqual(reads ? { marks: [] } : undefined);
    picker.left();
  }
});

it("knows once everything is heard that a page said, and doesn't wait for one that never stops", async () => {
  const { picker, speaks, heard } = page();
  let known = 0;
  const asks = () => { known = 0; void picker.heard().then(() => { known = heard.flat().length; }); };
  await picker.heard();
  picker.load();
  await settle();
  speaks(say("region-drag", { phase: "move" }));
  await settle();
  // It is told the next time that somebody listens.
  speaks(say("region-drag", { phase: "end" }));
  asks();
  await settle();
  expect(known).toBe(0);
  await settle(40);
  expect(known).toBe(2);
  asks();
  for (let turn = 0; turn < 100 && !known; turn += 1) { speaks(say("page-scroll")); await settle(5); speaks(say("page-scroll")); }
  expect(known).toBeGreaterThan(2);
});
