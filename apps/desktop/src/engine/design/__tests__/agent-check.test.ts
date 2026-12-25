import { designCheckAnswerSchema, DESIGN_TOOL_INPUTS } from "@zeros/design-runtime/agent-tools";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runGit } from "../../git/git-exec";
import { checkDesign, designCheckAnswer } from "../agent-check";
import { designAgentPlace, type DesignAgentPlace } from "../agent-target";
import { DesignBrowserBusyError, measureDesignFrame, setDesignCaptureConfig } from "../capture-client";
import { startDesignCaptureService, type DesignCaptureService } from "../capture-service";
import { designTestBrowser } from "./design-test-browser";

vi.mock("../capture-client", async original => {
  const client = await original<typeof import("../capture-client")>();
  return { ...client, measureDesignFrame: vi.fn(client.measureDesignFrame) };
});

const { measure } = designTestBrowser();
let service: DesignCaptureService | undefined;
let folder: string;
/** The same page is drawn once per process, so each test has its own words. */
let words = 0;
beforeEach(async () => {
  words++;
  folder = await mkdtemp(path.join(tmpdir(), "zeros-design-check-"));
});
afterEach(async () => {
  setDesignCaptureConfig(undefined);
  await service?.stop();
  service = undefined;
  vi.mocked(measureDesignFrame).mockClear();
  await rm(folder, { recursive: true, force: true });
});
const useBrowser = async () => {
  service = await startDesignCaptureService(async () => { throw new Error("No capture."); }, undefined, undefined, undefined, measure);
  setDesignCaptureConfig({ url: service.url, token: service.token });
};

const page = (body: string, css = "") => `<!doctype html>\n<html><head><style>*{margin:0}body{background:white;color:black}${css}</style></head><body>\n${body}\n</body></html>`;
const GOOD = page('<main data-oid="root"><h1 data-oid="title">Build today</h1></main>');
const HOME = page(`<main data-oid="root">
<p data-oid="faint" style="color:lightgray">Hard to read</p>
<section data-oid="box" style="width:100px;height:20px;padding:3px;overflow:hidden">
<p data-oid="wide" class="wdie" style="width:300px">Too wide</p>
</section>
<zd-button data-oid="send"></zd-button>
</main>`, '[data-zd-theme="night"] body{background:black}[data-zd-theme="night"] p{color:lightgray}');
const ABOUT = page('<main data-oid="root"><p data-oid="row" class="wdie">One</p><p data-oid="last" onclick="go()">Two</p></main>');
const frame = (source: string, more = {}) => ({ kind: "html", source, title: source, x: 0, y: 0, width: 400, height: 300, ...more });
const CANVAS = {
  version: 2, id: "main", title: "Product", themes: [{ id: "day", label: "Day", base: true }, { id: "night", label: "Night" }],
  pages: [
    { id: "p1", title: "Landing", folder: "landing", frames: ["home", "about"], items: [{ id: "link-1", kind: "link", x: 0, y: 0, width: 200, target: "docs/gone.md" }] },
    { id: "p2", title: "Parts", folder: "ui", frames: ["button"] },
  ],
  frames: { home: frame("landing/home.html"), about: frame("landing/about.html"), button: frame("ui/button.html", { component: "button" }) },
};
async function checkout(name: string, files: Record<string, string> = {}): Promise<string> {
  const root = path.join(folder, name);
  const all: Record<string, string> = {
    "meta/design.toml": `format = "zeros-design"\nversion = 3\nid = "design_${name}"\ncanvas = "canvas.json"\n`,
    "meta/canvas.json": JSON.stringify(CANVAS),
    "landing/home.html": HOME, "landing/about.html": ABOUT,
    "ui/button.html": page('<button data-oid="faint" style="color:lightgray;background:white;padding:0">Send</button>'), ...files,
  };
  for (const [file, source] of Object.entries(all)) {
    await mkdir(path.dirname(path.join(root, "Design", file)), { recursive: true });
    await writeFile(path.join(root, "Design", file), source.replace("</main>", `<i data-oid="words">${words}</i></main>`));
  }
  await runGit(root, ["init", "-q"]);
  await runGit(root, ["add", "."]);
  return root;
}
const alone = async (files?: Record<string, string>): Promise<DesignAgentPlace> => {
  const root = await checkout("web", files);
  return designAgentPlace(root, [{ id: "one", path: root }]);
};
const check = async (place: DesignAgentPlace, input: object = {}, signal?: AbortSignal) => {
  const answer = await checkDesign(DESIGN_TOOL_INPUTS.design_check.parse(input), place, signal);
  expect(designCheckAnswerSchema.parse(answer)).toEqual(answer);
  return answer;
};
const lines = ({ findings }: Awaited<ReturnType<typeof check>>) => findings.map(({ target, rule, line }) => `${target} ${rule}${line ? ` L${line}` : ""}`);
const FILE = "Design/landing/home.html";

it("finds what is wrong in a frame's file and in how it looks, by layer and worst first", async () => {
  await useBrowser();
  const place = await alone();
  const answer = await check(place, { target: FILE });
  expect(answer).toMatchObject({ errors: 0, warnings: 4, more: 0 });
  expect(answer).not.toHaveProperty("note");
  expect(lines(answer)).toEqual([`${FILE}#wide unknown-class L6`, `${FILE}#faint contrast L4`, `${FILE}#box overflow L5`, `${FILE}#box spacing-scale L5`]);
  expect(answer.findings[1]!.message).toMatch(/^Text contrast is 1\.\d+:1; this text needs at least 4\.5:1\.$/);
  for (const finding of answer.findings) expect(finding.fix).toBeTruthy();

  // Another theme has other problems. An unknown one says which there are.
  expect(lines(await check(place, { target: FILE, theme: "night" }))).not.toContain(`${FILE}#faint contrast L4`);
  await expect(check(place, { target: FILE, theme: "dusk" })).rejects.toMatchObject({ code: "invalid", message: 'Unknown theme "dusk". Choose one of: day, night.' });
  // One layer, with everything inside it.
  expect(lines(await check(place, { target: `${FILE}#box` }))).toEqual([`${FILE}#wide unknown-class L6`, `${FILE}#box overflow L5`, `${FILE}#box spacing-scale L5`]);
  expect(lines(await check(place, { target: `${FILE}#wide` }))).toEqual([`${FILE}#wide unknown-class L6`]);
});

it("checks a page or everything, and names the same problem once", async () => {
  await useBrowser();
  const [web, docs] = [await checkout("web"), await checkout("docs", { "meta/canvas.json": "{" })];
  const place = designAgentPlace(folder, [{ id: "one", path: web }, { id: "two", path: docs }]);
  const landing = await check(place, { target: "web/Design/landing/" });
  expect(lines(landing).slice(0, 3)).toEqual(["web/Design/landing/about.html#last no-event-handlers L3", "web/Design/meta/canvas.json canvas-item-link-missing", "web/Design/landing/home.html#wide unknown-class L6"]);
  expect(landing.findings[2]!.message).toMatch(/ Also in web\/Design\/landing\/about\.html#row\.$/);
  expect(landing.errors).toBe(1);
  const all = await check(place);
  expect(all.errors).toBe(2);
  expect(all.findings.slice(0, 2).map(({ target, rule }) => [target, rule])).toEqual([["web/Design/landing/about.html#last", "no-event-handlers"], ["docs/Design/", "design-unreadable"]]);
  // What a component draws is a problem of its own file, not of each frame that has it.
  expect(all.findings.find(({ rule }) => rule === "contrast")!.message).toMatch(/ Also in web\/Design\/ui\/button\.html#faint\.$/);
  expect(lines(await check(place, { target: "web/Design/ui/" }))).toEqual(["web/Design/ui/button.html#faint contrast L3"]);
});

it("checks a frame whose file ends in capital letters", async () => {
  await useBrowser();
  const canvas = { ...CANVAS, pages: [{ id: "p1", title: "Landing", folder: "landing", frames: ["home"] }], frames: { home: frame("landing/Old.HTML") } };
  const place = await alone({ "meta/canvas.json": JSON.stringify(canvas), "landing/Old.HTML": GOOD });
  expect(await check(place, { target: "Design/landing/Old.HTML" })).toEqual({ errors: 0, warnings: 0, findings: [], more: 0 });
});

it("says that nothing is wrong, and what is gone", async () => {
  await useBrowser();
  const canvas = { ...CANVAS, pages: [{ id: "p1", title: "Landing", folder: "landing", frames: ["home", "about"] }], frames: { home: CANVAS.frames.home, about: CANVAS.frames.about } };
  const place = await alone({ "meta/canvas.json": JSON.stringify(canvas), "landing/home.html": GOOD, "landing/about.html": GOOD });
  expect(await check(place)).toEqual({ errors: 0, warnings: 0, findings: [], more: 0 });
  await rm(path.join(place.workingFolder, "Design/landing/about.html"));
  expect(lines(await check(place))).toEqual(["Design/landing/about.html frame-missing"]);
  for (const target of ["Design/landing/about.html", `${FILE}#gone`, "Design/nowhere/"]) await expect(check(place, { target })).rejects.toMatchObject({ code: "not_found", target });
  await expect(check(place, { target: "Design/landing/#note-1" })).rejects.toMatchObject({ code: "invalid" });
});

it("draws a page once while it stays the same, the latest change first", async () => {
  await useBrowser();
  const place = await alone();
  const file = (name: string) => path.join(place.workingFolder, "Design/landing", name);
  await utimes(file("home.html"), 1, 1);
  await check(place, { target: "Design/landing/", theme: "night" });
  const drawn = () => vi.mocked(measureDesignFrame).mock.calls.map(([{ html }]) => (html.includes("Hard to read") ? "home" : html.includes("Changed") ? "changed" : "about"));
  expect(drawn()).toEqual(["about", "home"]);
  await check(place, { target: "Design/landing/", theme: "night" });
  expect(drawn()).toHaveLength(2);
  await writeFile(file("about.html"), ABOUT.replace("Two", "Changed"));
  await check(place, { target: "Design/landing/", theme: "night" });
  expect(drawn()).toEqual(["about", "home", "changed"]);
});

it("still checks the files when it cannot draw, and says what is missing", async () => {
  const place = await alone();
  const without = await check(place, { target: "Design/landing/" });
  expect(without.errors).toBe(1);
  expect(without.note).toBe("Contrast, overflow and spacing are not checked in 2 of 2 frames: this computer has no browser.");
  await useBrowser();
  vi.mocked(measureDesignFrame).mockRejectedValueOnce(new Error("This frame could not be measured."));
  expect((await check(place, { target: "Design/landing/" })).note).toBe("Contrast, overflow and spacing are not checked in 1 of 2 frames: This frame could not be measured.");
  await writeFile(path.join(place.workingFolder, FILE), HOME.replace("Hard", "Very hard"));
  vi.mocked(measureDesignFrame).mockRejectedValueOnce(new DesignBrowserBusyError());
  expect((await check(place, { target: FILE })).note).toBe("Contrast, overflow and spacing are not checked in 1 of 1 frame: The browser is busy.");
  const turn = new AbortController();
  turn.abort(new Error("Turn ended."));
  await expect(check(place, {}, turn.signal)).rejects.toThrow("Turn ended.");
});

it("keeps a long answer short", () => {
  const finding = (target: string, message: string, more = {}) => ({ target, rule: "unknown-class", level: "warning" as const, message, fix: `Define ${message}`, ...more });
  const many = Array.from({ length: 300 }, (_, index) => finding(`Design/a.html#layer-${index}`, `Class ${index}`));
  const answer = designCheckAnswer(many);
  expect(answer.warnings).toBe(300);
  expect(answer.findings).toHaveLength(50);
  expect(answer.more).toBe(250);
  expect(answer.findings.filter(({ fix }) => fix)).toHaveLength(1);
  const long = designCheckAnswer(many.map(item => ({ ...item, message: item.message + "x".repeat(900) })));
  expect(JSON.stringify(long).length).toBeLessThan(9 * 1024);
  expect(long.findings.length + long.more).toBe(300);

  const same = designCheckAnswer(["a.html#one", "a.html#one", "a.html#two", "b.html", "c.html", "d.html"].map(target => finding(target, "Same.")));
  expect(same.findings).toEqual([{ target: "a.html#one", rule: "unknown-class", level: "warning", message: "Same. Also in #two, b.html, c.html and 1 more.", fix: "Define Same." }]);
  // Each error keeps its own repair.
  expect(designCheckAnswer([finding("a.html", "One", { level: "error" }), finding("b.html", "Two", { level: "error" })]).findings.map(({ fix }) => fix)).toEqual(["Define One", "Define Two"]);
});
