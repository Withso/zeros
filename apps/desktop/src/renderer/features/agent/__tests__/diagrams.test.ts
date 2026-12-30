// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const kit = vi.hoisted(() => ({ loads: 0, fail: false }));
vi.mock("../../../shared/visualize/diagram-frame", () => ({
  diagramFrameHtml: async () => {
    kit.loads += 1;
    if (kit.fail) throw new Error("offline");
    return "<p></p>";
  },
}));

type Diagrams = typeof import("../../../shared/visualize/diagrams");
type Request = { id: number; code: string; variant: string };
const dark = { key: "dark", variant: "dark" as const };
const light = { key: "light", variant: "light" as const };
const SVG = '<svg xmlns="http://www.w3.org/2000/svg"></svg>';

let diagrams: Diagrams;
let sent: Request[];
let decode: ReturnType<typeof vi.fn>;

const frames = () => [...document.querySelectorAll("iframe")];
const say = (data: object, frame = frames()[0]) =>
  window.dispatchEvent(new MessageEvent("message", { source: frame.contentWindow, data: { type: "zeros-diagram", ...data } }));
const answer = (data: object = {}) => say({ id: sent.at(-1)!.id, svg: SVG, width: 200, height: 100, name: "Flowchart", ...data });
/** Lets promises settle without moving the clock on. */
const settle = () => vi.advanceTimersByTimeAsync(0);
/** Starts the frame that a wanted diagram opened. */
async function boot() {
  await settle();
  const frame = frames().at(-1)!;
  vi.spyOn(frame.contentWindow!, "postMessage").mockImplementation((data: Request) => { sent.push(data); });
  say({ ready: true }, frame);
  await settle();
  return frame;
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  document.body.replaceChildren();
  Object.assign(kit, { loads: 0, fail: false });
  sent = [];
  decode = vi.fn(async () => {});
  HTMLImageElement.prototype.decode = decode as never;
  // The test page would take seconds to read an address of megabytes.
  vi.spyOn(HTMLImageElement.prototype, "src", "set").mockImplementation(() => {});
  diagrams = await import("../../../shared/visualize/diagrams");
});
afterEach(() => vi.useRealTimers());

it("loads nothing until a diagram is wanted, then draws all of them one at a time in one closed-off frame", async () => {
  await vi.advanceTimersByTimeAsync(60_000);
  expect(kit.loads).toBe(0);
  expect(frames()).toHaveLength(0);

  for (const code of ["a", "b", "c"]) diagrams.wantDiagram(code, dark);
  const frame = await boot();
  expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
  expect(sent.map(({ code }) => code)).toEqual(["a"]);
  answer();
  await settle();
  expect(sent.map(({ code }) => code)).toEqual(["a", "b"]);
  answer();
  await settle();
  answer({ width: 300 });
  await settle();
  expect(kit.loads).toBe(1);
  expect(frames()).toHaveLength(1);
  expect(diagrams.knownDiagram("c")).toEqual({ width: 300, height: 100, name: "Flowchart" });
  expect(diagrams.diagramPicture("c", dark)).toBe("data:image/svg+xml," + encodeURIComponent(SVG));
});

it("draws what is on screen before the other appearance, and the same code only once", async () => {
  diagrams.wantDiagram("a", dark);
  diagrams.wantDiagram("a", light, Infinity);
  diagrams.wantDiagram("a", dark);
  diagrams.wantDiagram("b", dark);
  await boot();
  for (let i = 0; i < 3; i++) { answer(); await settle(); }
  expect(sent.map(({ code, variant }) => code + " " + variant)).toEqual(["a dark", "b dark", "a light"]);
});

it("draws the nearest to the view first, also when it is asked for last", async () => {
  diagrams.prepareDiagram("far above", dark, 4_000);
  diagrams.wantDiagram("above", dark, 600);
  diagrams.wantDiagram("above", light, Infinity);
  diagrams.prepareDiagram("next turn", dark, 1_200);
  diagrams.wantDiagram("in view", dark);
  await boot();
  for (let i = 0; i < 5; i++) { answer(); await settle(); }
  expect(sent.map(({ code, variant }) => code + " " + variant)).toEqual(["in view dark", "above dark", "next turn dark", "far above dark", "above light"]);
});

it("knows a diagram that was drawn ahead, and keeps its picture like any other", async () => {
  const cancel = diagrams.prepareDiagram("ahead", dark, 2_000);
  const given = diagrams.prepareDiagram("given up", dark, 3_000);
  await boot();
  given();
  answer();
  await settle();
  expect(sent.map(({ code }) => code)).toEqual(["ahead"]);
  expect(diagrams.knownDiagram("ahead")).toBeTruthy();
  expect(diagrams.diagramPicture("ahead", dark)).toBeDefined();
  // Not held, although its turn still waits: 60 newer ones take its place.
  for (let i = 0; i < 60; i++) (await draw("d" + i))();
  await vi.advanceTimersByTimeAsync(10);
  expect(diagrams.diagramPicture("ahead", dark)).toBeUndefined();
  expect(diagrams.knownDiagram("ahead")).toBeTruthy();
  cancel();
});

it("removes the frame after a while without work and opens a new one for the next diagram", async () => {
  diagrams.wantDiagram("a", dark);
  await boot();
  answer();
  await settle();
  await vi.advanceTimersByTimeAsync(29_000);
  expect(frames()).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(frames()).toHaveLength(0);
  expect(diagrams.diagramPicture("a", dark)).toBeDefined();

  diagrams.wantDiagram("b", dark);
  await boot();
  expect(sent.at(-1)!.code).toBe("b");
});

it("gives up on a diagram that takes too long, and draws the next one in a new frame", async () => {
  diagrams.wantDiagram("slow", dark);
  diagrams.wantDiagram("b", dark);
  const first = await boot();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(first.isConnected).toBe(false);
  expect(diagrams.knownDiagram("slow")).toBeNull();

  await boot();
  expect(sent.at(-1)!.code).toBe("b");
  // It is not tried again.
  diagrams.wantDiagram("slow", light);
  answer();
  await settle();
  expect(sent.filter(({ code }) => code === "slow")).toHaveLength(1);
});

it("keeps a drawn diagram when the other appearance takes too long, and tries that again once it is on screen", async () => {
  const releases = [diagrams.wantDiagram("a", dark), diagrams.wantDiagram("a", light, Infinity)];
  await boot();
  answer();
  await settle();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(sent).toHaveLength(2);
  expect(diagrams.knownDiagram("a")).toBeTruthy();
  expect(diagrams.diagramPicture("a", dark)).toBeDefined();
  // Not again and again: only when it is needed.
  await vi.advanceTimersByTimeAsync(20_000);
  expect(sent).toHaveLength(2);

  releases.forEach((release) => release());
  diagrams.wantDiagram("a", light);
  await boot();
  answer();
  await settle();
  expect(diagrams.diagramPicture("a", light)).toBeDefined();
});

it("says so when a diagram cannot be drawn in the look on screen, and still has it in the other one", async () => {
  await draw("a");
  diagrams.wantDiagram("a", light);
  await settle();
  answer({ svg: undefined });
  await settle();
  expect(diagrams.diagramPicture("a", light)).toBeNull();
  expect(diagrams.diagramPicture("a", dark)).toBeDefined();
  expect(diagrams.knownDiagram("a")).toBeTruthy();
});

it("keeps the code when the library does not load, and tries again for the next diagram", async () => {
  kit.fail = true;
  diagrams.wantDiagram("a", dark);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(kit.loads).toBe(1);
  expect(frames()).toHaveLength(0);
  expect(diagrams.knownDiagram("a")).toBeUndefined();

  kit.fail = false;
  diagrams.wantDiagram("b", dark);
  await boot();
  answer();
  await settle();
  answer();
  await settle();
  expect(diagrams.knownDiagram("a")).toBeTruthy();
  expect(diagrams.knownDiagram("b")).toBeTruthy();
});

it("removes a frame that never starts", async () => {
  diagrams.wantDiagram("a", dark);
  await settle();
  expect(frames()).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(frames()).toHaveLength(0);
  expect(diagrams.knownDiagram("a")).toBeUndefined();
});

it.each([
  ["no picture", { svg: undefined }],
  ["something that is not a picture", { svg: "<html></html>" }],
  ["too large a picture", { svg: "<svg>" + "x".repeat(2_000_001) }],
  ["too wide a picture", { width: 20_001 }],
  ["too high a picture", { height: 1e9 }],
  ["no width", { width: 0 }],
  ["a size that is no number", { height: Number.NaN }],
])("keeps the code when the frame sends %s", async (_what, data) => {
  diagrams.wantDiagram("a", dark);
  await boot();
  answer(data);
  await settle();
  expect(diagrams.knownDiagram("a")).toBeNull();
  expect(diagrams.diagramPicture("a", dark)).toBeNull();
});

it("keeps the code when the browser cannot show the picture", async () => {
  decode.mockRejectedValue(new Error("broken"));
  diagrams.wantDiagram("a", dark);
  await boot();
  answer();
  await settle();
  expect(diagrams.knownDiagram("a")).toBeNull();
});

it("listens only to its own frame and only to the answer it waits for", async () => {
  const other = document.body.appendChild(document.createElement("iframe"));
  diagrams.wantDiagram("a", dark);
  await boot();
  say({ id: sent[0].id, svg: SVG, width: 1, height: 1 }, other);
  say({ id: sent[0].id + 7, svg: SVG, width: 1, height: 1 }, frames().at(-1));
  await settle();
  expect(diagrams.knownDiagram("a")).toBeUndefined();
});

it("does not try blank or very long code", () => {
  expect(diagrams.isDrawable("flowchart LR")).toBe(true);
  expect(diagrams.isDrawable("")).toBe(false);
  expect(diagrams.isDrawable(" \n\t")).toBe(false);
  expect(diagrams.isDrawable("x".repeat(50_001))).toBe(false);
});

it("does not draw a diagram that is no longer wanted", async () => {
  diagrams.wantDiagram("a", dark);
  const release = diagrams.wantDiagram("b", dark);
  await boot();
  release();
  answer();
  await settle();
  expect(sent.map(({ code }) => code)).toEqual(["a"]);
});

async function draw(code: string, data?: object) {
  const release = diagrams.wantDiagram(code, dark);
  if (frames().length) await settle();
  else await boot();
  answer(data);
  await settle();
  return release;
}

it("lets go of the oldest pictures nobody shows, by number, and still knows their size", async () => {
  const held = await draw("held");
  for (let i = 0; i < 70; i++) (await draw("d" + i))();
  await vi.advanceTimersByTimeAsync(10);
  expect(diagrams.diagramPicture("held", dark)).toBeDefined();
  expect(diagrams.diagramPicture("d0", dark)).toBeUndefined();
  expect(diagrams.diagramPicture("d69", dark)).toBeDefined();
  expect(Array.from({ length: 70 }, (_, i) => diagrams.diagramPicture("d" + i, dark)).filter(Boolean)).toHaveLength(59);
  expect(diagrams.knownDiagram("d0")).toEqual({ width: 200, height: 100, name: "Flowchart" });
  held();
});

it("lets go of the oldest pictures nobody shows, by size", async () => {
  for (let i = 0; i < 6; i++) (await draw("d" + i, { svg: "<svg>" + "x".repeat(1_900_000) }))();
  await vi.advanceTimersByTimeAsync(10);
  expect(Array.from({ length: 6 }, (_, i) => !!diagrams.diagramPicture("d" + i, dark))).toEqual([false, false, true, true, true, true]);
});

it("drops the other appearance once nobody near the view needs it", async () => {
  const releases = [diagrams.wantDiagram("a", dark), diagrams.wantDiagram("a", light, Infinity)];
  await boot();
  answer();
  await settle();
  answer();
  await settle();
  expect(diagrams.diagramPicture("a", light)).toBeDefined();
  // A theme switch lets go and asks again in one go: nothing is drawn twice.
  releases.forEach((release) => release());
  const switched = [diagrams.wantDiagram("a", light), diagrams.wantDiagram("a", dark, Infinity)];
  await vi.advanceTimersByTimeAsync(10);
  expect(diagrams.diagramPicture("a", light)).toBeDefined();
  expect(diagrams.diagramPicture("a", dark)).toBeDefined();
  expect(sent).toHaveLength(2);

  switched.forEach((release) => release());
  await vi.advanceTimersByTimeAsync(10);
  expect(diagrams.diagramPicture("a", light)).toBeDefined();
  expect(diagrams.diagramPicture("a", dark)).toBeUndefined();
});
