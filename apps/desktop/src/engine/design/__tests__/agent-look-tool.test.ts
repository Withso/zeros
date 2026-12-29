import { DESIGN_TOOL_INPUTS } from "@zeros/design-runtime/agent-tools";
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runGit } from "../../git/git-exec";
import { lookAtDesign } from "../agent-look";
import { designAgentPlace, type DesignAgentPlace } from "../agent-target";
import { setDesignCaptureConfig } from "../capture-client";
import { startDesignCaptureService, type DesignCaptureService, type DesignMeasureHost } from "../capture-service";
import { forgetDesignSelection, setDesignSelection } from "../selection";
import { designTestBrowser } from "./design-test-browser";

const { measure: measureInBrowser } = designTestBrowser();
let service: DesignCaptureService | undefined;
let folder: string;
beforeEach(async () => { folder = await mkdtemp(path.join(tmpdir(), "zeros-design-look-")); });
afterEach(async () => {
  setDesignCaptureConfig(undefined);
  await service?.stop();
  service = undefined;
  forgetDesignSelection("one");
  await rm(folder, { recursive: true, force: true });
});

const useBrowser = async (measure: DesignMeasureHost = measureInBrowser) => {
  service = await startDesignCaptureService(async () => { throw new Error("No picture."); }, undefined, undefined, undefined, measure);
  setDesignCaptureConfig({ url: service.url, token: service.token });
};

const HOME = `<!doctype html>
<html><head><style>*{margin:0;font:16px/20px monospace}.hero{display:flex;flex-direction:column;gap:8px}[data-zd-theme="dark"] .hero{gap:20px}</style></head>
<body>
<main data-oid="root" class="hero" data-name="Page">
  <h1 data-oid="title">Build
    today</h1>
  <zd-button data-oid="send"></zd-button>
</main>
</body></html>`;
const BUTTON = '<!doctype html><html><head></head><body><button data-oid="box" style="display:block;width:90px;height:30px"><b data-oid="label">Send</b></button></body></html>';
const frame = (source: string, title: string, x: number, more = {}) => ({ kind: "html", source, title, x, y: 0, width: 390, height: 844, ...more });
const CANVAS = {
  version: 2, id: "main", title: "Product",
  pages: [
    { id: "p1", title: "Landing", folder: "landing", frames: ["home", "about"], items: [
      { id: "note-1", kind: "note", x: 0, y: -200, width: 240, height: 120, text: `Keep it calm.\n${"More room above the title. ".repeat(4)}` },
      { id: "part", kind: "section", x: 0, y: -300, width: 400, text: "First steps" },
    ] },
    { id: "p2", title: "Parts", folder: "ui", frames: ["button"] },
  ],
  frames: {
    home: frame("landing/home.html", "Home", 0),
    about: frame("landing/about.html", "About us", 490),
    button: frame("ui/button.html", "Button", 0, { component: "button" }),
  },
};

async function checkout(name: string, canvas: object = CANVAS): Promise<string> {
  const root = path.join(folder, name);
  const files: Record<string, string> = {
    "meta/design.toml": `format = "zeros-design"\nversion = 3\nid = "design_${name}"\ncanvas = "canvas.json"\n`,
    "meta/canvas.json": JSON.stringify(canvas),
    "landing/home.html": HOME,
    "landing/about.html": '<!doctype html><html><body><p data-oid="who">Who we are &amp; why</p></body></html>',
    "ui/button.html": BUTTON,
  };
  for (const [file, source] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, "Design", file)), { recursive: true });
    await writeFile(path.join(root, "Design", file), source);
  }
  await runGit(root, ["init", "-q"]);
  await runGit(root, ["add", "."]);
  return root;
}
const alone = async (canvas?: object): Promise<DesignAgentPlace> => {
  const root = await checkout("web", canvas);
  return designAgentPlace(root, [{ id: "one", path: root }]);
};
const look = async (place: DesignAgentPlace, input: object = {}, signal?: AbortSignal) =>
  (await lookAtDesign(DESIGN_TOOL_INPUTS.design_look.parse(input), place, signal)).split("\n");
const select = (nodeIds: string[], file = "landing/home.html") => setDesignSelection("one", {
  frame: file, filePath: `Design/${file}`, sourceVersion: "0", nodeIds, breadcrumb: [], rects: [], keyComputedStyles: {}, updatedAt: 1 });

it("lists every folder with its pages, notes and frames, and what the person selected first", async () => {
  await useBrowser();
  const place = await alone();
  const list = [
    "Design/",
    ' Design/landing/ name="Landing"',
    '  Design/landing/#note-1 note 0,-200 240x120 "Keep it calm. More room above the title. More room above th…"',
    '  Design/landing/#part section 0,-300 400x28 "First steps"',
    '  Design/landing/home.html 0,0 390x844 name="Home"',
    '  Design/landing/about.html 490,0 390x844 name="About us"',
    ' Design/ui/ name="Parts"',
    '  Design/ui/button.html 0,0 390x844 name="Button" component=zd-button',
  ];
  expect(await look(place)).toEqual(list);
  expect(await look(place, { depth: 2 })).toEqual(["Design/", ' Design/landing/ name="Landing" +4', ' Design/ui/ name="Parts" +1']);
  expect(await look(place, { after: "Design/landing/about.html" })).toEqual(list.slice(6));

  select(["title", "send"]);
  const [title, send, ...rest] = await look(place);
  expect(title).toMatch(/^Design\/landing\/home\.html#title h1 0,0 390x20 "Build today" selected L5 \{display: block; .*font-size: 16px/);
  expect(send).toBe("Design/landing/home.html#send zd-button 0,28 90x30 component=Design/ui/button.html selected L7");
  expect(rest).toEqual(list);
  select([]);
  expect(await look(place)).toEqual(["Design/landing/home.html 0,0 390x844 name=\"Home\" selected", ...list]);
  // The selected layer, or its frame, can be gone since.
  select(["gone"]);
  expect(await look(place)).toEqual(list);
  select(["title"], "landing/gone.html");
  expect(await look(place)).toEqual(list);
});

it("opens a page, a note and a frame by the addresses a file tool takes too", async () => {
  await useBrowser();
  const place = await alone();
  const page = ["Design/landing/", ' #note-1 note 0,-200 240x120 "Keep it calm. More room above the title. More room above th…"',
    ' #part section 0,-300 400x28 "First steps"', ' home.html 0,0 390x844 name="Home"', ' about.html 490,0 390x844 name="About us"'];
  for (const target of ["Design/landing/", "./Design/landing", `${place.workingFolder}/Design/landing/`]) expect(await look(place, { target })).toEqual(page);
  expect(await look(place, { target: "Design/landing/", after: "Design/landing/home.html" })).toEqual([page[0], page[4]]);
  expect(await look(place, { target: "Design/landing/", after: "Design/landing/#note-1" })).toEqual([page[0], ...page.slice(2)]);
  expect((await look(place, { target: "Design" })).slice(0, 3)).toEqual(["Design/", ' landing/ name="Landing"',
    '  landing/#note-1 note 0,-200 240x120 "Keep it calm. More room above the title. More room above th…"']);
  expect((await look(place, { target: "Design/landing/#note-1" })).slice(2).join("\n")).toBe(CANVAS.pages[0]!.items![0]!.text);

  const frame = ["Design/landing/home.html", ' #root main 0,0 390x58 name="Page" L4', '  #title h1 0,0 390x20 "Build today" L5',
    "  #send zd-button 0,28 90x30 component=Design/ui/button.html L7"];
  expect(await look(place, { target: "Design/landing/home.html" })).toEqual(frame);
  expect(await look(place, { target: "Design/landing/home.html", after: "Design/landing/home.html#title" })).toEqual([frame[0], frame[3]]);
  expect((await look(place, { target: "Design/landing/home.html", styles: true }))[1]).toContain("gap: 8px");
  expect((await look(place, { target: "Design/landing/home.html#title", styles: true }))).toEqual(["Design/landing/home.html#title", expect.stringMatching(/^#title h1 0,0 390x20 .*font-size: 16px/)]);
  select(["title"]);
  expect((await look(place, { target: "Design/landing/home.html" }))[2]).toBe('  #title h1 0,0 390x20 "Build today" selected L5');
});

it("measures the theme the canvas shows", async () => {
  await useBrowser();
  const place = await alone({ ...CANVAS, themes: [{ id: "dark", label: "Dark", base: true }] });
  expect((await look(place, { target: "Design/landing/home.html" }))[1]).toContain("390x70");
});

it("finds layers, frames and notes across a folder", async () => {
  const place = await alone();
  expect(await look(place, { find: "build today" })).toEqual(['Design/landing/home.html 0,0 390x844 name="Home"', ' Design/landing/home.html#title h1 "Build today" L5']);
  expect(await look(place, { target: "Design/landing/", find: "are & why" })).toEqual(["Design/landing/", ' about.html 490,0 390x844 name="About us"', '  about.html#who p "Who we are & why" L1']);
  expect(await look(place, { find: "ui/button" })).toEqual(['Design/landing/home.html 0,0 390x844 name="Home"', " Design/landing/home.html#send zd-button component=Design/ui/button.html L7",
    'Design/ui/button.html 0,0 390x844 name="Button" component=zd-button']);
  expect(await look(place, { find: "first steps" })).toEqual(['Design/landing/#part section 0,-300 400x28 "First steps"']);
  expect(await look(place, { find: "Build today", after: "Design/landing/home.html" })).toEqual([' Design/landing/home.html#title h1 "Build today" L5']);
  expect(await look(place, { find: "nowhere" })).toEqual(['Nothing here contains "nowhere".']);
  expect((await look(place, { target: "Design/landing/home.html", find: "nowhere" })).slice(0, 2)).toEqual(["Design/landing/home.html", 'Nothing here contains "nowhere".']);
});

it("keeps several repositories apart, each with its own folder in front", async () => {
  const [web, docs] = [await checkout("web"), await checkout("docs")];
  await writeFile(path.join(docs, "Design/meta/canvas.json"), "{");
  const place = designAgentPlace(folder, [{ id: "one", path: web }, { id: "two", path: docs }]);
  const list = await look(place, { depth: 1 });
  expect(list).toEqual(["web/Design/ +7", expect.stringMatching(/^docs\/Design\/ ".+"$/)]);
  expect((await look(place, { target: `${web}/Design/landing/home.html` }))[0]).toBe("web/Design/landing/home.html");
  await expect(look(place, { target: "Design/landing/home.html" })).rejects.toMatchObject({ code: "not_found" });
  expect((await look(designAgentPlace(path.join(web, "Design/ui"), [{ id: "one", path: web }]), { target: "Design/ui/" }))[0]).toBe("Design/ui/");
});

it("lists an older folder, whose frames are all at its top", async () => {
  const root = path.join(folder, "old");
  await mkdir(path.join(root, "Design"), { recursive: true });
  await writeFile(path.join(root, "Design/.zeros-canvas.json"), JSON.stringify({ version: 3, frames: { "home.html": { x: 10, y: 20, w: 390, h: 844, z: 0 } }, frame_info: { "home.html": { title: "Home", kind: "frame" } } }));
  await writeFile(path.join(root, "Design/home.html"), HOME);
  await writeFile(path.join(root, "Design/new.html"), HOME);
  await runGit(root, ["init", "-q"]);
  await runGit(root, ["add", "."]);
  const place = designAgentPlace(root, [{ id: "one", path: root }]);
  expect(await look(place)).toEqual(["Design/", ' Design/home.html 10,20 390x844 name="Home"', " Design/new.html"]);
  expect(await look(place, { target: "Design/", depth: 1 })).toEqual(["Design/", ' home.html 10,20 390x844 name="Home"', " new.html"]);
  expect((await look(place, { target: "Design/home.html" }))[1]).toBe(' #root main name="Page" L4');
});

it("still lists a frame when nothing can measure it, and says so", async () => {
  const place = await alone();
  const lines = await look(place, { target: "Design/landing/home.html", depth: 1 });
  expect(lines).toEqual(["Design/landing/home.html", ' #root main name="Page" +2 L4', "No sizes: this computer has no browser to measure with."]);
  await useBrowser(async () => { throw new Error("Crashed."); });
  expect((await look(place, { target: "Design/landing/home.html", depth: 1 })).at(-1)).toBe("No sizes: This frame could not be measured.");

  const turn = new AbortController();
  await service!.stop();
  const host = vi.fn<DesignMeasureHost>((_input, signal) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason))));
  await useBrowser(host);
  const looking = look(place, { target: "Design/landing/home.html" }, turn.signal);
  await vi.waitFor(() => expect(host).toHaveBeenCalled());
  turn.abort(new Error("Turn ended."));
  await expect(looking).rejects.toThrow("Turn ended.");
});

it("refuses in the contract's words", async () => {
  const place = await alone();
  const refusal = (input: object) => look(place, input).then(() => null, error => [error.code, error.target]);
  expect(await refusal({ target: "Design/../secret/" })).toEqual(["invalid", "Design/../secret/"]);
  for (const target of ["src/", "Design/nowhere/", "Design/landing/gone.html", "Design/landing/home.html#gone", "Design/landing/#gone"])
    expect(await refusal({ target })).toEqual(["not_found", target]);
  expect(await refusal({ target: "Design/landing/home.html", after: "Design/landing/about.html#who" })).toEqual(["not_found", "Design/landing/about.html#who"]);
  expect(await refusal({ target: "Design/landing/", after: "./Design/landing/gone.html" })).toEqual(["not_found", "Design/landing/gone.html"]);
  expect(await refusal({ after: "Design/landing/gone.html" })).toEqual(["not_found", "Design/landing/gone.html"]);
  const empty = path.join(folder, "empty");
  await mkdir(empty);
  await expect(look(designAgentPlace(empty, [{ id: "one", path: empty }]))).rejects.toMatchObject({ code: "no_design_folder" });
});

it("names a Design folder whose canvas cannot be read, and why", async () => {
  const place = await alone({ ...CANVAS, pages: [...CANVAS.pages, { id: "p3", title: "Out", folder: "out", frames: [] }] });
  await mkdir(path.join(folder, "elsewhere"));
  await symlink(path.join(folder, "elsewhere"), path.join(place.workingFolder, "Design/out"));
  const reason = "Design storage must use real directories and unlinked regular files.";
  for (const target of ["Design/", "Design/landing/", "Design/landing/home.html", "Design/landing/#note-1"])
    await expect(look(place, { target })).rejects.toMatchObject({ code: "unavailable", target: "Design/", message: reason });
  expect(await look(place)).toEqual([`Design/ ${JSON.stringify(`${reason.slice(0, 59)}…`)}`]);
});

it("takes a whole path by the folder's real name too, when the workspace goes through a link", async () => {
  const real = await realpath(await checkout("web")), link = path.join(folder, "link");
  await symlink(real, link);
  const place = designAgentPlace(link, [{ id: "one", path: link }]);
  const home = await look(place, { target: "Design/landing/home.html" });
  for (const root of [link, real]) expect(await look(place, { target: `${root}/Design/landing/home.html` })).toEqual(home);
  await expect(look(place, { target: `${path.dirname(real)}/other/Design/landing/home.html` })).rejects.toMatchObject({ code: "invalid" });
});

it("leaves out a Design folder that is hidden, though Git still has it", async () => {
  const place = await alone(), meta = path.join(place.workingFolder, "Design/meta");
  await rename(path.join(meta, "design.toml"), path.join(meta, "design.unregistered.toml"));
  await expect(look(place)).rejects.toMatchObject({ code: "no_design_folder" });
});
