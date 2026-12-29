import { DESIGN_TOOL_INPUTS, designChangeAnswerSchema } from "@zeros/design-runtime/agent-tools";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runGit } from "../../git/git-exec";
import { changeDesign } from "../agent-change";
import { lookAtDesign } from "../agent-look";
import { DesignAgentMemory } from "../agent-memory";
import { designAgentPlace, type DesignAgentPlace } from "../agent-target";
import { DesignBrowserBusyError, measureDesignFrame, setDesignCaptureConfig } from "../capture-client";
import { startDesignCaptureService, type DesignCaptureService } from "../capture-service";
import { designTestBrowser } from "./design-test-browser";

vi.mock("../capture-client", async original => {
  const client = await original<typeof import("../capture-client")>();
  return { ...client, measureDesignFrame: vi.fn(client.measureDesignFrame) };
});

const { measure, colors } = designTestBrowser();
let service: DesignCaptureService | undefined;
let root: string;
let place: DesignAgentPlace;

const page = (body: string) => `<!doctype html>\n<html><head><title>Page</title><style>*{margin:0}body{background:white;color:black}</style></head><body>\n${body}\n</body></html>`;
/** Two old problems: words that are hard to read, and an unknown class. */
const HOME = page('<main data-oid="root">\n<h1 data-oid="title">Build today</h1>\n<p data-oid="faint" style="color:lightgray">Hard to read</p>\n<p data-oid="row" class="wdie">One</p>\n</main>');
const PLAIN = page("<main>\n<p style=\"color:lightgray\">Hard to read</p>\n<p>One</p>\n</main>");
const FILES = ["home", "plain", "c", "d", "e"];
const frame = (name: string, index: number) => ({ kind: "html", source: `landing/${name}.html`, title: name, x: index * 500, y: 0, width: 400, height: 300 });
const at = (name: string) => `Design/landing/${name}.html`;
const read = (name: string) => readFile(path.join(root, at(name)), "utf8");

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "zeros-design-answer-"));
  const files: Record<string, string> = {
    "meta/design.toml": 'format = "zeros-design"\nversion = 3\nid = "design_web"\ncanvas = "canvas.json"\n',
    "meta/canvas.json": JSON.stringify({ version: 2, id: "main", title: "Product", pages: [{ id: "p1", title: "Landing", folder: "landing", frames: FILES }], frames: Object.fromEntries(FILES.map((name, index) => [name, frame(name, index)])) }),
    ...Object.fromEntries(FILES.map(name => [`landing/${name}.html`, name === "plain" ? PLAIN : HOME])),
  };
  for (const [file, source] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, "Design", file)), { recursive: true });
    await writeFile(path.join(root, "Design", file), source);
  }
  await runGit(root, ["init", "-q"]);
  place = designAgentPlace(root, [{ id: "one", path: root }], new DesignAgentMemory());
  for (const name of FILES) await lookAtDesign(DESIGN_TOOL_INPUTS.design_look.parse({ target: at(name) }), place);
  service = await startDesignCaptureService(async () => { throw new Error("No capture."); }, undefined, undefined, undefined, measure);
  setDesignCaptureConfig({ url: service.url, token: service.token });
  vi.mocked(measureDesignFrame).mockClear();
});
afterEach(async () => {
  setDesignCaptureConfig(undefined);
  await service?.stop();
  await rm(root, { recursive: true, force: true });
});

const send = async (input: object, signal?: AbortSignal) => {
  const { answer, pngs } = await changeDesign(DESIGN_TOOL_INPUTS.design_change.parse(input), place, { turn: "turn-1", assertCurrent: () => {}, record: () => {} }, signal);
  expect(designChangeAnswerSchema.parse(answer)).toEqual(answer);
  expect(pngs).toHaveLength(answer.pictures.length);
  return { ...answer, pngs, problems: answer.findings.map(({ target, rule }) => `${target} ${rule}`) };
};
const change = (...edits: object[]) => send({ edits });

it("shows what it made, and all that is wrong there", async () => {
  const made = await send({ create: [{ target: at("new"), html: '<div data-oid="box" style="width:400px;height:300px;background:blue"><p data-oid="dark" style="color:navy">Dark</p></div>', box: { width: 400, height: 300 } }] });
  expect(made.pictures).toEqual([{ target: at("new"), theme: null, width: 800, height: 600, scale: 2 }]);
  expect(await colors(made.pngs[0]!, [[400, 400]])).toEqual([[0, 0, 255, 255]]);
  expect(made.problems).toEqual([`${at("new")}#dark contrast`]);
  expect(made).not.toHaveProperty("unfinished");
  // One look of the browser is enough for both.
  expect(measureDesignFrame).toHaveBeenCalledTimes(1);
});

it("names what a change made wrong or left in what it touched, not older problems", async () => {
  const home = at("home");
  expect((await change({ target: `${home}#title`, styles: { color: "lightyellow" } })).problems).toEqual([`${home}#title contrast`]);
  expect(measureDesignFrame).toHaveBeenCalledTimes(2);
  expect((await change({ target: `${home}#title`, styles: { color: "black" } })).problems).toEqual([]);
  // The frame before this change was drawn already, after the last one.
  expect(measureDesignFrame).toHaveBeenCalledTimes(3);
  // A repair that did not work is told again.
  expect((await change({ target: `${home}#faint`, text: "Still hard to read" })).problems).toEqual([`${home}#faint contrast`]);
  expect((await change({ target: `${home}#title`, attributes: { class: "wdie" } })).problems).toEqual([`${home}#title unknown-class`]);
  // Layers without ids of their own get other addresses here, but their problems are the same.
  const plain = at("plain");
  const first = await change({ target: plain, insert: { html: "<section>New</section>", at: "start" } });
  expect(first.problems).toEqual([]);
  expect((await change({ target: plain, insert: { html: '<p data-oid="more" style="color:lightgray">More</p>', at: "end" } })).problems).toEqual([`${plain}#more contrast`]);
});

it("draws only what looks different", async () => {
  const moved = await change({ target: at("home"), name: "Start", box: { x: 9_000 } }, { target: at("c"), move: { to: "Design/other/" } });
  expect(moved.touched).toHaveLength(2);
  expect(await read("home")).toContain("<title>Start</title>");
  expect(moved).toMatchObject({ pictures: [], findings: [], more: 0 });
  expect(measureDesignFrame).not.toHaveBeenCalled();
  const wider = await change({ target: at("home"), box: { width: 500 } });
  expect(wider.pictures).toMatchObject([{ target: at("home"), width: 1000, scale: 2 }]);
  expect((await send({ undo: wider.change })).pictures).toMatchObject([{ target: at("home"), width: 800 }]);
  const quiet = await send({ edits: [{ target: `${at("home")}#title`, styles: { color: "ivory" } }], picture: false });
  expect(quiet).toMatchObject({ pictures: [], problems: [`${at("home")}#title contrast`] });
});

it("has pictures of the first three frames, and gives them again to who lost the answer", async () => {
  const edits = FILES.filter(name => name !== "plain").map(name => ({ target: `${at(name)}#title`, styles: { color: "lightcyan" } }));
  const first = await change(...edits);
  expect(first.pictures.map(({ target }) => target)).toEqual([at("home"), at("c"), at("d")]);
  // The same trouble in four frames is one finding.
  expect(first.findings).toMatchObject([{ target: `${at("home")}#title`, message: expect.stringContaining(`Also in ${at("c")}#title`) }]);
  expect(first).not.toHaveProperty("unfinished");
  const texts = await Promise.all(FILES.map(read));
  expect(await change(...edits)).toEqual({ ...first, repeated: true });
  expect(await Promise.all(FILES.map(read))).toEqual(texts);
});

it("says what it could not show, but never that nothing landed", async () => {
  const [home, c] = [at("home"), at("c")];
  const both = (color: string) => [home, c].map(target => ({ target: `${target}#title`, styles: { color } }));
  vi.mocked(measureDesignFrame).mockRejectedValueOnce(new Error("This frame could not be measured."));
  const one = await change(...both("linen"));
  expect(one.pictures).toMatchObject([{ target: c }]);
  expect(one.unfinished).toEqual([
    { target: home, part: "picture", code: "unavailable", message: "There is no picture. The browser could not draw it." },
    { target: home, part: "check", code: "unavailable", message: "Contrast, overflow and spacing are not checked. The browser could not draw it." }]);
  vi.mocked(measureDesignFrame).mockRejectedValueOnce(new DesignBrowserBusyError());
  expect((await change(...both("snow"))).unfinished).toMatchObject([{ target: "Design/", part: "picture", code: "busy", message: "There is no picture in 2 frames. The browser is busy." }, { part: "check", code: "busy" }]);
  setDesignCaptureConfig(undefined);
  const without = await send({ edits: [{ target: `${home}#title`, styles: { color: "red" }, attributes: { class: "nope" } }], picture: false });
  expect(without.unfinished).toEqual([{ target: home, part: "check", code: "unavailable", message: "Contrast, overflow and spacing are not checked. This computer has no browser." }]);
  // The file itself is checked anyway.
  expect(without.problems).toEqual([`${home}#title unknown-class`]);
  expect(await read("home")).toMatch(/style="color: ?red;?"/);
});
