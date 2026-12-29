import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DESIGN_TOOL_INPUTS, type DesignAgentToolError } from "@zeros/design-runtime/agent-tools";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { closeState, setStateRootForTesting } from "../../git";
import { runGit } from "../../git/git-exec";
import { insertWorkspace } from "../../git/state";
import { WorkspaceService } from "../../workspace/service";
import { changeDesign } from "../agent-change";
import { lookAtDesign } from "../agent-look";
import { DesignAgentMemory } from "../agent-memory";
import type { DesignAgentConversation } from "../agent-save";
import { designAgentPlace, type DesignAgentPlace } from "../agent-target";
import { resetWorkspaceDesignApisForTests } from "../design-api";
import { forgetDesignDirectoryName } from "../directory-registry";

const page = (body: string) => `<!doctype html>\n<html><head></head><body>\n${body}\n</body></html>\n`;
const HOME = page('<main data-oid="root">\n  <h1 data-oid="title" style="color: red">Build</h1>\n  <p data-oid="lead">Fast.</p>\n</main>');
const ABOUT = page('<main data-oid="root">\n  <p data-oid="row">One</p>\n</main>');
const frame = (source: string) => ({ kind: "html", source, title: source, x: 0, y: 0, width: 400, height: 300 });
const CANVAS = { version: 2, id: "main", title: "Product",
  pages: [{ id: "p1", title: "Landing", folder: "landing", frames: ["home", "about"] }],
  frames: { home: frame("landing/home.html"), about: frame("landing/about.html") } };

let root: string;
let service: WorkspaceService;
let place: DesignAgentPlace;
let conversation: DesignAgentConversation;
const home = () => readFileSync(path.join(root, "Design/landing/home.html"), "utf8");
const about = () => readFileSync(path.join(root, "Design/landing/about.html"), "utf8");
const person = (op: string, params: Record<string, unknown> = {}) => service.handle(op, { workspaceId: "local-main", ...params }, { hostLocalResources: false });
/** What the answer says of the write. */
const send = async (input: object, where = place) => {
  const { answer: { findings: _findings, more: _more, pictures: _pictures, unfinished: _unfinished, ...written } } =
    await changeDesign(DESIGN_TOOL_INPUTS.design_change.parse({ picture: false, ...input }), where, conversation);
  return written;
};
const change = (edits: unknown[], where = place) => send({ edits }, where);
const create = (create: unknown[], edits?: unknown[]) => send({ create, edits });
const refused = (answer: Promise<unknown>) => answer.then(() => { throw new Error("It landed."); }, (error: DesignAgentToolError) => ({ code: error.code, message: error.message, ...error.more }));
const refusal = (edits: unknown[]) => refused(change(edits));
const read = (file: string) => readFileSync(path.join(root, "Design", file), "utf8");
interface Canvas { pages: { title: string; folder: string; frames: string[] }[]; frames: Record<string, Record<string, unknown>> }
const canvas = () => JSON.parse(read("meta/canvas.json")) as Canvas;
/** What stands where, and in which order. */
const order = () => JSON.stringify([canvas().pages.map(({ folder, frames }) => [folder, frames]), Object.entries(canvas().frames)]);
const saved = (file: string) => Object.values(canvas().frames).find(({ source }) => source === file);
const look = (target?: string) => lookAtDesign(DESIGN_TOOL_INPUTS.design_look.parse({ target }), place);

/** What a person does on the canvas. */
async function types(nodeId: string, text: string, file = "landing/home.html") {
  const { summary } = await person("design.foundation.open", { frame: file }) as { summary: { documentId: string; revision: string } };
  await person("design.transaction.apply", { frame: file, transaction: { schemaVersion: 1, transactionId: randomUUID(), documentId: summary.documentId, baseRevision: summary.revision,
    actor: { kind: "human", id: "person" }, intent: "Type", createdAt: Date.now(), operations: [{ operationId: randomUUID(), type: "node.set-text", nodeId, text }] } });
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "zeros-design-save-"));
  setStateRootForTesting(path.join(root, "state"));
  const files: Record<string, string> = {
    "meta/design.toml": 'format = "zeros-design"\nversion = 3\nid = "design_web"\ncanvas = "canvas.json"\n', "meta/canvas.json": JSON.stringify(CANVAS),
    "landing/home.html": HOME, "landing/about.html": ABOUT, "components/card.html": page("<p>Card</p>"),
  };
  for (const [file, source] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, "Design", file)), { recursive: true });
    await writeFile(path.join(root, "Design", file), source);
  }
  await runGit(root, ["init", "-q", "-b", "main"]);
  await runGit(root, ["add", "Design"]);
  await runGit(root, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "Fixture"]);
  service = new WorkspaceService(root);
  insertWorkspace(service["localMainEntry"]());
  await person("design.initialize");
  place = designAgentPlace(root, [{ id: "local-main", path: root }], new DesignAgentMemory());
  conversation = { turn: "turn-1", assertCurrent: vi.fn(), changed: vi.fn(), record: vi.fn((workspace, entry) => service["recordDesignHistory"](workspace, entry)) };
});
afterEach(async () => {
  resetWorkspaceDesignApisForTests();
  closeState();
  await rm(root, { recursive: true, force: true });
});

it("saves all of a change as one step that the person can take back and put back", async () => {
  await types("lead", "Typed before");
  await look("Design/landing/home.html");
  await look("Design/landing/about.html");
  const typed = home();
  const answer = await change([
    { target: "Design/landing/home.html#title", styles: { color: "blue" }, text: "Better" },
    { target: "Design/landing/home.html#lead", move: { to: "Design/landing/about.html#root", at: "end" } },
  ]);
  expect(answer).toEqual({ change: expect.stringMatching(/^change-\w+$/), turn: "turn-1", skipped: [], touched: [
    { target: "Design/landing/home.html#title", name: "Better", kind: "changed" },
    { target: "Design/landing/about.html#lead", was: "Design/landing/home.html#lead", name: "Typed before", kind: "moved" }] });
  const changed = [home(), about()];
  expect(changed[0]).toContain('style="color: blue">Better');
  expect(changed[1]).toContain('<p data-oid="lead">Typed before</p>');
  expect(conversation.record).toHaveBeenCalledTimes(1);
  expect(conversation.changed).toHaveBeenCalledWith(root);
  await person("design.history.undo");
  expect([home(), about()]).toEqual([typed, ABOUT]);
  // What the person did before it is still theirs to undo.
  await person("design.history.undo");
  expect(home()).toBe(HOME);
  await person("design.history.redo");
  await person("design.history.redo");
  expect([home(), about()]).toEqual(changed);
});

it("shows a frame that the conversation has not seen instead of changing it", async () => {
  const edit = { target: "Design/landing/home.html#title", text: "Blind" };
  const first = await refusal([edit]);
  expect(first).toMatchObject({ code: "look_first" });
  expect(first.look).toContain("Design/landing/home.html\n #root main");
  expect(home()).toBe(HOME);
  expect((await change([edit])).touched).toHaveLength(1);
});

it("leaves what the person changed meanwhile, and lands the rest", async () => {
  await look("Design/landing/home.html");
  await types("title", "Mine");
  const edits = [{ target: "Design/landing/home.html#title", text: "Agent's" }, { target: "Design/landing/home.html#lead", text: "Faster." }];
  const answer = await change(edits);
  expect(answer.skipped).toEqual([{ item: "edits[0]", code: "changed", message: expect.any(String), conflicts: [{ target: "Design/landing/home.html#title", property: "text", current: "Mine" }] }]);
  expect(answer.touched.map(({ target }) => target)).toEqual(["Design/landing/home.html#lead"]);
  expect(home()).toContain(">Mine</h1>");
  expect(home()).toContain(">Faster.</p>");
  // It has read that now.
  await change([edits[0]]);
  expect(home()).toContain(">Agent's</h1>");
  // Words typed after its own change are news again, and nothing at all lands.
  await types("title", "Mine again");
  const before = home();
  expect(await refusal([edits[0]])).toMatchObject({ code: "changed", conflicts: [{ current: "Mine again" }] });
  expect(home()).toBe(before);
});

it("keeps the person's later step on top, and undoes only the agent's below it", async () => {
  await look("Design/landing/home.html");
  await change([{ target: "Design/landing/home.html#title", text: "Agent" }]);
  await types("lead", "Person");
  await person("design.history.undo");
  expect(home()).toContain(">Agent</h1>");
  expect(home()).toContain(">Fast.</p>");
  await person("design.history.undo");
  expect(home()).toBe(HOME);
});

it("says for each item why it did not land", async () => {
  await look("Design/landing/home.html");
  const { skipped, code } = await refusal([
    { target: "Design/landing/gone.html#x", text: "x" }, { target: "Design/landing/", name: "Page" }, { target: "elsewhere/home.html", text: "x" },
    { target: "Design/landing/home.html#nope", text: "x" }, { target: "Design/landing/home.html#lead", insert: { html: "<div>", at: "after" } },
    { target: "Design/components/card.html", insert: { html: "<p>x</p>" } },
  ]);
  expect(code).toBe("not_found");
  expect(skipped!.map(({ item, code }) => [item, code])).toEqual([["edits[0]", "not_found"], ["edits[1]", "invalid"], ["edits[2]", "not_found"], ["edits[3]", "not_found"], ["edits[4]", "invalid"], ["edits[5]", "not_found"]]);
  expect(skipped![5]!.message).toContain("not a frame on the canvas");
  expect(home()).toBe(HOME);
});

it("writes nothing during a merge, or when the conversation has ended", async () => {
  await look("Design/landing/home.html");
  const edit = { target: "Design/landing/home.html#title", text: "Late" };
  vi.mocked(conversation.assertCurrent).mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw new Error("Stopped."); });
  await expect(change([edit])).rejects.toThrow("Stopped.");
  expect(home()).toBe(HOME);
  const git = (...args: string[]) => runGit(root, ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args]);
  vi.mocked(conversation.assertCurrent).mockImplementation(() => {});
  await git("checkout", "-qb", "other");
  writeFileSync(path.join(root, "Design/tokens.css"), "a{}\n");
  await git("add", "Design"); await git("commit", "-qm", "Other");
  await git("checkout", "-q", "main");
  writeFileSync(path.join(root, "Design/tokens.css"), "b{}\n");
  await git("add", "Design"); await git("commit", "-qm", "Main");
  await git("merge", "other").catch(() => {});
  expect(await refusal([edit])).toMatchObject({ code: "git_conflict" });
  expect(home()).toBe(HOME);
});

it("writes nothing in a Design folder whose canvas cannot be read, and says why", async () => {
  await look("Design/landing/home.html");
  const edit = { target: "Design/landing/home.html#title", text: "Better" };
  const { change: id } = await change([edit]);
  const saved = home(), canvas = read("meta/canvas.json");
  writeFileSync(path.join(root, "Design/meta/canvas.json"), "{");
  for (const input of [{ edits: [edit] }, { edits: [{ ...edit, text: "Best" }] }, { create: [{ target: "Design/landing/new.html", html: "<p>New</p>" }] }, { undo: id }])
    expect(await send(input).then(() => null, ({ code, target }) => [code, target])).toEqual(["unavailable", "Design/"]);
  expect(home()).toBe(saved);
  writeFileSync(path.join(root, "Design/meta/canvas.json"), canvas);
  expect((await change([{ ...edit, text: "Best" }])).skipped).toEqual([]);
});

it("changes a Design folder that is not open, without a step in the person's Undo", async () => {
  await mkdir(path.join(root, "Other/meta"), { recursive: true });
  await mkdir(path.join(root, "Other/landing"));
  await writeFile(path.join(root, "Other/meta/design.toml"), 'format = "zeros-design"\nversion = 3\nid = "design_other"\ncanvas = "canvas.json"\n');
  await writeFile(path.join(root, "Other/meta/canvas.json"), JSON.stringify(CANVAS));
  await writeFile(path.join(root, "Other/landing/home.html"), HOME);
  await writeFile(path.join(root, "Other/landing/about.html"), ABOUT);
  await types("lead", "Person");
  await look("Other/landing/home.html");
  const answer = await change([{ target: "Other/landing/home.html#title", text: "There" }, { target: "Design/landing/home.html#title", text: "Here" }]);
  expect(answer.skipped).toMatchObject([{ item: "edits[1]", code: "invalid" }]);
  expect(await readFile(path.join(root, "Other/landing/home.html"), "utf8")).toContain(">There</h1>");
  expect(conversation.record).not.toHaveBeenCalled();
  await person("design.history.undo");
  expect(home()).toBe(HOME);
});

it("gives the person the step also when nobody opened Design since Zeros started", async () => {
  await look("Design/landing/home.html");
  forgetDesignDirectoryName(root);
  await change([{ target: "Design/landing/home.html#title", text: "Ship" }]);
  await person("design.history.undo");
  expect(home()).toBe(HOME);
});

it("brings an older Design folder up to date first, and shows where its frames are now", async () => {
  await mkdir(path.join(root, "Old"));
  await writeFile(path.join(root, "Old/design.toml"), 'format = "zeros-design"\nversion = 2\nid = "design_old"\ncanvas = "canvas.json"\n');
  await writeFile(path.join(root, "Old/canvas.json"), JSON.stringify({ version: 1, frames: { home: { ...frame("home.html"), title: "Old home" } } }));
  await writeFile(path.join(root, "Old/home.html"), HOME);
  await look("Old/home.html");
  const first = await refusal([{ target: "Old/home.html#title", text: "New" }]);
  expect(first).toMatchObject({ code: "look_first", message: expect.stringContaining("older format") });
  const now = `Old/${/\S+home\.html/.exec(first.look!)![0]}`;
  expect(now).toMatch(/^Old\/[^/]+\/home\.html$/);
  await look(now);
  expect((await change([{ target: `${now}#title`, text: "New" }])).touched).toHaveLength(1);
  expect(await readFile(path.join(root, now), "utf8")).toContain(">New</h1>");
});

it("makes new frames beside the others and edits them in the same change, as one step", async () => {
  const before = read("meta/canvas.json");
  const answer = await create([
    { target: "Design/landing/price-list.html", html: '<main data-oid="root"><h1 data-oid="head">Prices</h1></main>', box: { width: 390, height: 844 } },
    { target: "Design/landing/whole.html", html: page("<p>Whole</p>").replace("<head>", "<head><title>Whole &amp; page</title>") },
    { target: "Design/landing/home-dark.html", from: "Design/landing/home.html", title: "  Home,\n dark " },
  ], [
    { target: "Design/landing/price-list.html#head", text: "Our prices" },
    { target: "Design/landing/home-dark.html#title", styles: { color: "white" } },
  ]);
  expect(answer).toMatchObject({ skipped: [], touched: [
    { target: "Design/landing/price-list.html", name: "Price list", kind: "created" },
    { target: "Design/landing/whole.html", name: "Whole & page", kind: "created" },
    { target: "Design/landing/home-dark.html", name: "Home, dark", kind: "created" }] });
  expect(answer.touched).toHaveLength(3);
  const list = read("landing/price-list.html");
  expect(list).toMatch(/ {2}<body style="background-color: [^"]+">\n {4}<main data-oid="root"><h1 data-oid="head">Our prices<\/h1><\/main>\n {2}<\/body>/);
  expect(list).toContain('<link rel="stylesheet" href="../tokens.css">\n    <title>Price list</title>');
  expect(read("landing/home-dark.html")).toBe(HOME.replace("color: red", "color: white"));
  // Both fixture frames stand at 0,0 and are 400 wide. A copy stands beside its origin.
  expect(saved("landing/price-list.html")).toMatchObject({ kind: "html", title: "Price list", x: 520, y: 0, width: 390, height: 844 });
  expect(saved("landing/whole.html")).toMatchObject({ x: 1030, y: 0, width: 1440, height: 900 });
  expect(saved("landing/home-dark.html")).toMatchObject({ x: 2590, y: 0, width: 400, height: 300 });
  expect(canvas().pages[0]!.frames).toHaveLength(5);
  const after = read("meta/canvas.json");
  // It made them, so it has seen them.
  await change([{ target: "Design/landing/price-list.html#head", text: "Prices again" }]);
  await person("design.history.undo");
  await person("design.history.undo");
  expect(read("meta/canvas.json")).toBe(before);
  expect(() => read("landing/price-list.html")).toThrow();
  await person("design.history.redo");
  expect(read("meta/canvas.json")).toBe(after);
  expect(read("landing/price-list.html")).toBe(list);
});

it("makes a component out of a layer and places it where the layer was", async () => {
  await look("Design/landing/home.html");
  writeFileSync(path.join(root, "Design/styles.css"), ".x{}\n");
  const answer = await create([{ target: "Design/parts/headline.html", from: "Design/landing/home.html#title", component: "headline", box: { width: 300, height: 80 } }], [
    { target: "Design/landing/home.html#title", insert: { html: '<zd-headline data-oid="first"></zd-headline>', at: "before" } },
    { target: "Design/landing/home.html#title", remove: true },
  ]);
  expect(answer.touched).toEqual([
    { target: "Design/parts/headline.html", name: "Headline", kind: "created" },
    { target: "Design/landing/home.html#first", name: expect.any(String), kind: "created" },
    { target: "Design/landing/home.html#title", name: "Build", kind: "removed" }]);
  expect(read("parts/headline.html")).toContain('<link rel="stylesheet" href="../styles.css">');
  expect(read("parts/headline.html")).toContain('<body>\n    <h1 data-oid="title" style="color: red">Build</h1>\n');
  expect(saved("parts/headline.html")).toMatchObject({ component: "headline", x: 0, y: 0, width: 300, height: 80 });
  expect(canvas().pages[1]).toMatchObject({ title: "Parts", folder: "parts" });
  const [made, placed] = [read("parts/headline.html"), home()];
  expect(placed).not.toContain("<h1");
  // The new page goes with the step, and comes back with it.
  await person("design.history.undo");
  expect(home()).toBe(HOME);
  expect(canvas().pages).toHaveLength(1);
  expect(existsSync(path.join(root, "Design/parts"))).toBe(false);
  await person("design.history.redo");
  expect([read("parts/headline.html"), home()]).toEqual([made, placed]);
});

it("says why a new frame does not fit, and skips what needs it", async () => {
  await look("Design/landing/home.html");
  const { code, skipped } = await refused(create([
    { target: "Design/landing/Home.html", html: "<p>x</p>" }, { target: "Design/new.html", html: "<p>x</p>" }, { target: "Design/assets/new.html", html: "<p>x</p>" },
    { target: "Design/Landing/new.html", html: "<p>x</p>" }, { target: "Elsewhere/new.html", html: "<p>x</p>" }, { target: "Design/landing/", html: "<p>x</p>" },
    { target: "Design/landing/open.html", html: "<div>" }, { target: "Design/landing/script.html", html: page("<script>1</script>") },
    { target: "Design/landing/copy.html", from: "Design/landing/open.html" }, { target: "Design/landing/gone.html", from: "Design/landing/home.html#nope" },
    { target: "Design/landing/part.html", html: "<p>x</p>", component: "card" }, { target: "Design/landing/part.html", html: "<p>x</p>", component: "Card" },
  ], [{ target: "Design/landing/open.html", insert: { html: "<p>y</p>" } }, { target: "Design/landing/home.html#lead", move: { to: "Design/landing/open.html" } }]));
  expect(code).toBe("exists");
  expect(skipped!.map(({ item, code }) => `${item} ${code}`)).toEqual([
    "create[0] exists", "create[1] invalid", "create[2] invalid", "create[3] invalid", "create[4] invalid", "create[5] invalid", "create[6] invalid", "create[7] invalid",
    "create[8] needs_skipped", "create[9] not_found", "create[10] exists", "create[11] invalid", "edits[0] needs_skipped", "edits[1] needs_skipped"]);
  expect(skipped![4]!.message).toContain("There is Design/.");
  expect(canvas().pages).toHaveLength(1);
  expect(home()).toBe(HOME);
  // What does fit lands, on the page background that the design has, and takes a name that one before it could not use.
  writeFileSync(path.join(root, "Design/styles.css"), "@layer base { html, body { background: black; } }\n");
  const answer = await create([{ target: "Design/landing/part.html", html: "<div>" }, { target: "Design/landing/part.html", html: "<p>x</p>" }]);
  expect(answer.touched).toMatchObject([{ target: "Design/landing/part.html" }]);
  expect(answer.skipped).toMatchObject([{ item: "create[0]", code: "invalid" }]);
  expect(read("landing/part.html")).toContain("<body>\n    <p");
});

it("shortens a title that it makes of a long file name, and writes through no link", async () => {
  const long = `${"long-".repeat(30)}name`;
  await create([{ target: `Design/landing/${long}.html`, html: "<p>x</p>" }]);
  expect(String(saved(`landing/${long}.html`)!.title).length).toBeLessThanOrEqual(120);
  await mkdir(path.join(root, "outside"));
  symlinkSync(path.join(root, "outside"), path.join(root, "Design/linked"));
  expect(await refused(create([{ target: "Design/linked/new.html", html: "<p>x</p>" }]))).toMatchObject({ code: "invalid" });
  expect(existsSync(path.join(root, "outside/new.html"))).toBe(false);
  expect(canvas().pages).toHaveLength(1);
});

it("names, places and moves whole frames, as one step that gives everything its place back", async () => {
  writeFileSync(path.join(root, "Design/landing/about.html"), ABOUT.replace("<main", '<img src="pic.png" data-oid="pic"><main'));
  const titled = HOME.replace("<head>", "<head><title>Home</title>");
  writeFileSync(path.join(root, "Design/landing/home.html"), titled);
  await look("Design/");
  await look("Design/landing/about.html");
  const [before, was] = [order(), about()];
  const answer = await change([
    { target: "Design/landing/home.html", name: " Start\n page ", box: { x: 40, width: 390 } },
    { target: "Design/landing/about.html", move: { to: "Design/story/" }, styles: { color: "navy" } },
    { target: "Design/landing/about.html#row", text: "Two" },
    { target: "Design/story/about.html#row", styles: { color: "teal" } },
  ]);
  expect(answer).toMatchObject({ skipped: [], touched: [
    { target: "Design/landing/home.html", name: "Start page", kind: "changed" },
    { target: "Design/story/about.html", was: "Design/landing/about.html", kind: "moved" },
    { target: "Design/story/about.html#row", was: "Design/landing/about.html#row", name: "Two", kind: "changed" }] });
  expect(home()).toContain("<title>Start page</title>");
  expect(saved("landing/home.html")).toMatchObject({ title: "Start page", x: 40, y: 0, width: 390, height: 300 });
  expect(existsSync(path.join(root, "Design/landing/about.html"))).toBe(false);
  const story = read("story/about.html");
  expect(story).toContain('src="../landing/pic.png"');
  expect(story).toMatch(/<p data-oid="row" style="color: ?teal;?">Two</);
  expect(saved("story/about.html")).toMatchObject({ x: 0, y: 0, width: 400, height: 300 });
  expect(canvas().pages).toMatchObject([{ frames: ["home"] }, { title: "Story", folder: "story", frames: ["about"] }]);
  const after = order();
  await person("design.history.undo");
  expect([order(), home(), about()]).toEqual([before, titled, was]);
  expect(existsSync(path.join(root, "Design/story"))).toBe(false);
  await person("design.history.redo");
  expect([order(), read("story/about.html")]).toEqual([after, story]);
  // It knows the frame at its new address. The first of a page keeps its place in the page when it only gets another name.
  await change([{ target: "Design/story/about.html#row", text: "Three" }, { target: "Design/landing/home.html", move: { to: "Design/landing/start.html" } }]);
  expect(saved("landing/start.html")).toMatchObject({ title: "Start page", x: 40 });
  await change([{ target: "Design/story/about.html", move: { to: "Design/landing/" } }]);
  expect(canvas().pages[0]!.frames).toEqual(["home", "about"]);
  expect(saved("landing/about.html")).toMatchObject({ x: 550, y: 0 });
  const [full, start] = [order(), read("landing/start.html")];
  await change([{ target: "Design/landing/start.html", move: { to: "Design/landing/first.html" } }]);
  const renamed = order();
  await person("design.history.undo");
  expect([order(), read("landing/start.html")]).toEqual([full, start]);
  await person("design.history.redo");
  expect(order()).toBe(renamed);
});

it("lets frames swap their files, and gives each its own back", async () => {
  await look("Design/landing/home.html");
  await look("Design/landing/about.html");
  await change([{ target: "Design/landing/home.html", name: "Home", box: { x: 10 } }]);
  const before = [order(), home(), about()];
  const swap = await change([
    { target: "Design/landing/home.html", move: { to: "Design/landing/swap.html" } }, { target: "Design/landing/about.html", move: { to: "Design/landing/home.html" } },
    { target: "Design/landing/swap.html", move: { to: "Design/landing/about.html" } }, { target: "Design/landing/home.html#title", text: "Still the same" }]);
  expect(swap).toMatchObject({ skipped: [], touched: [{ target: "Design/landing/about.html", was: "Design/landing/home.html" }, { target: "Design/landing/home.html", was: "Design/landing/about.html" }, { target: "Design/landing/about.html#title" }] });
  expect(home()).toBe(ABOUT);
  expect(about()).toContain("Still the same");
  expect(saved("landing/about.html")).toMatchObject({ title: "Home", x: 10 });
  const after = [order(), home(), about()];
  await person("design.history.undo");
  expect([order(), home(), about()]).toEqual(before);
  await person("design.history.redo");
  expect([order(), home(), about()]).toEqual(after);
  // It knows which one is where, and one can take the file of a frame that goes.
  await change([{ target: "Design/landing/home.html", remove: true }, { target: "Design/landing/about.html", move: { to: "Design/landing/home.html" } }, { target: "Design/landing/about.html#title", text: "Alone" }]);
  expect(home()).toContain("Alone");
  expect(existsSync(path.join(root, "Design/landing/about.html"))).toBe(false);
  await person("design.history.undo");
  expect([order(), home(), about()]).toEqual(after);
});

it("removes frames, but no component that something still places", async () => {
  await create([{ target: "Design/parts/badge.html", html: "<b>New</b>", component: "badge" }, { target: "Design/landing/draft.html", html: "<zd-badge></zd-badge>" }]);
  await look("Design/landing/home.html");
  const before = order();
  const badge = { target: "Design/parts/badge.html", remove: true };
  expect(await refusal([badge])).toMatchObject({ code: "invalid", message: expect.stringContaining("<zd-badge> is still placed in Design/landing/draft.html") });
  const answer = await change([{ target: "Design/landing/draft.html", remove: true }, badge, { target: "Design/landing/home.html", remove: true }, { target: "Design/landing/home.html#title", text: "x" },
    { target: "Design/landing/home.html", move: { to: "Design/landing/" } }]);
  expect(answer.touched).toEqual([{ target: "Design/landing/draft.html", name: "Draft", kind: "removed" }, { target: "Design/parts/badge.html", name: "Badge", kind: "removed" }, { target: "Design/landing/home.html", name: "landing/home.html", kind: "removed" }]);
  expect(answer.skipped).toMatchObject(["edits[3]", "edits[4]"].map(item => ({ item, code: "not_found", message: expect.stringContaining("took it away") })));
  expect(existsSync(path.join(root, "Design/landing/home.html"))).toBe(false);
  expect(Object.keys(canvas().frames)).toEqual(["about"]);
  await person("design.history.undo");
  expect([order(), home()]).toEqual([before, HOME]);
  expect(await refusal([{ target: "Design/landing/home.html#title", text: "Blind" }])).toMatchObject({ code: "look_first" });
});

it("leaves the title and place that the person gave a frame meanwhile", async () => {
  await look("Design/");
  await person("design.frame.rename", { frame: "landing/home.html", title: "Mine" });
  await person("design.canvas.update", { frame: "landing/home.html", x: 700, y: 0, w: 400, h: 300, z: 0 });
  const [name, right, wide] = [{ name: "Agent's" }, { box: { x: 900 } }, { box: { width: 390 } }].map(edit => ({ target: "Design/landing/home.html", ...edit }));
  const answer = await change([name, right, wide]);
  expect(answer.skipped).toMatchObject([
    { item: "edits[0]", code: "changed", conflicts: [{ target: "Design/landing/home.html", property: "name", current: "Mine" }] },
    { item: "edits[1]", code: "changed", conflicts: [{ target: "Design/landing/home.html", property: "x", current: "700" }] }]);
  expect(saved("landing/home.html")).toMatchObject({ title: "Mine", x: 700, width: 390 });
  // It has read both now.
  await change([name, right]);
  expect(saved("landing/home.html")).toMatchObject({ title: "Agent's", x: 900 });
  // A new conversation gets only the line that it needs, and a move needs none.
  const later = { ...place, memory: new DesignAgentMemory() };
  expect(await refused(change([name], later))).toMatchObject({ code: "look_first", look: 'Design/landing/home.html 900,0 390x300 name="Agent\'s"' });
  // Nothing to do is no step, and lines are not the frame: what is inside needs a look.
  vi.mocked(conversation.record).mockClear();
  expect((await change([right, name])).touched).toEqual([]);
  expect(conversation.record).not.toHaveBeenCalled();
  expect(await refusal([{ target: "Design/landing/home.html", styles: { color: "red" } }])).toMatchObject({ code: "look_first" });
  expect(await refusal([{ target: "Design/landing/home.html", move: { to: "Design/landing/about.html" } }])).toMatchObject({ code: "exists" });
  expect(await refusal([{ target: "Design/landing/home.html", move: { to: "Design/assets/" } }, { target: "Design/assets/home.html", name: "Moved" }])).toMatchObject({ skipped: [{ code: "invalid" }, { code: "needs_skipped" }] });
  expect(await refusal([{ target: "Design/landing/home.html", move: { to: "Design/landing/about.html#row" } }])).toMatchObject({ code: "invalid" });
  expect(await refusal([{ target: "Design/landing/home.html", name: "\n" }])).toMatchObject({ code: "invalid" });
  expect((await change([{ target: "Design/landing/about.html", move: { to: "Design/landing/us.html" } }], later)).touched).toHaveLength(1);
});

it("changes and removes notes, as steps of their own or together with frames", async () => {
  const items = [{ id: "note-1", kind: "note", x: 0, y: -200, width: 240, height: 120, text: "Keep it calm" }, { id: "long", kind: "note", x: 300, y: -200, width: 240, height: 120, text: `First line\n${"and more ".repeat(12)}` },
    { id: "docs", kind: "link", x: 600, y: -200, width: 240, target: "README.md" }];
  writeFileSync(path.join(root, "Design/meta/canvas.json"), JSON.stringify({ ...JSON.parse(read("meta/canvas.json")), pages: [{ ...canvas().pages[0]!, items }] }));
  const notes = () => (canvas().pages[0] as unknown as { items: typeof items }).items;
  await look("Design/");
  const before = read("meta/canvas.json");
  const answer = await change([{ target: "Design/landing/#note-1", text: "Keep it calmer", box: { x: 20 } }, { target: "Design/landing/#docs", name: "Read me" }, { target: "Design/landing/#docs", box: { height: 9 } }]);
  expect(answer.touched).toEqual([{ target: "Design/landing/#note-1", name: "Keep it calmer", kind: "changed" }, { target: "Design/landing/#docs", name: "Read me", kind: "changed" }]);
  expect(answer.skipped).toMatchObject([{ item: "edits[2]", code: "invalid", message: expect.stringContaining("height") }]);
  expect(notes()[0]).toEqual({ ...items[0], text: "Keep it calmer", x: 20 });
  await person("design.history.undo");
  expect(read("meta/canvas.json")).toBe(before);
  await person("design.history.redo");
  // A line shows only the start of long words. The whole note comes before a change of them.
  const shorter = { target: "Design/landing/#long", text: "Short" };
  expect(await refusal([shorter])).toMatchObject({ code: "look_first", look: expect.stringContaining("First line\nand more and more") });
  await person("design.canvas.item.put", { pageId: "p1", item: { ...items[0], text: "Mine" } });
  const mixed = await change([shorter, { target: "Design/landing/#note-1", remove: true }, { target: "Design/landing/home.html", name: "Start" }, { target: "Design/landing/#gone", text: "x" }]);
  expect(mixed.skipped).toMatchObject([{ item: "edits[1]", code: "changed", conflicts: [{ target: "Design/landing/#note-1", property: "text", current: "Mine" }] }, { item: "edits[3]", code: "not_found" }]);
  await change([{ target: "Design/landing/#note-1", remove: true }]);
  expect(notes().map(({ id }) => id)).toEqual(["long", "docs"]);
  await person("design.history.undo");
  await person("design.history.undo");
  expect(notes().map(({ text }) => text)).toEqual(["Mine", items[1]!.text, undefined]);
  expect(home()).toBe(HOME);
});

const undo = (id: string, where = place) => send({ undo: id }, where);

it("takes back what one change did, keeps what others did since, and does it again", async () => {
  await look("Design/landing/home.html");
  const first = await change([{ target: "Design/landing/home.html#title", styles: { color: "blue" }, text: "Agent" }, { target: "Design/landing/home.html#root", insert: { html: '<p data-oid="new">New</p>' } }]);
  await types("lead", "Person");
  await change([{ target: "Design/landing/home.html#title", styles: { margin: "4px" } }]);
  const both = home();
  const back = await undo(first.change);
  expect(back).toMatchObject({ turn: "turn-1", skipped: [], touched: [{ target: "Design/landing/home.html#title", name: "Build", kind: "changed" }, { target: "Design/landing/home.html#new", name: "New", kind: "removed" }] });
  expect(back.change).not.toBe(first.change);
  expect(home()).toMatch(/style="color: red; ?margin: ?4px;?">Build</);
  expect(home()).toContain(">Person</p>");
  expect(home()).not.toContain('"new"');
  const taken = home();
  // One step for the person, and the agent knows what it did.
  await person("design.history.undo");
  expect(home()).toBe(both);
  await person("design.history.redo");
  expect(home()).toBe(taken);
  await undo(back.change);
  expect(home()).toMatch(/style="color: blue; ?margin: ?4px;?">Agent</);
  expect(home()).toContain('<p data-oid="new">New</p>');
  await change([{ target: "Design/landing/home.html#title", text: "Once more" }]);
  expect(home()).toContain(">Once more</h1>");
});

it("takes back nothing when someone changed the same thing since", async () => {
  await look("Design/landing/home.html");
  const { change: id } = await change([{ target: "Design/landing/home.html#title", text: "Agent" }, { target: "Design/landing/home.html#lead", styles: { color: "blue" } }, { target: "Design/landing/home.html", name: "Agent's", box: { x: 40 } }]);
  await types("title", "Mine");
  await person("design.canvas.update", { frame: "landing/home.html", x: 700, y: 0, w: 400, h: 300, z: 0 });
  const [there, before] = [home(), order()];
  expect(await refused(undo(id))).toMatchObject({ code: "changed", message: expect.stringContaining("nothing was taken back"), conflicts: [
    { target: "Design/landing/home.html", property: "x", current: "700" }, { target: "Design/landing/home.html#title", property: "text", current: "Mine" }] });
  expect([home(), order()]).toEqual([there, before]);
  // It has read those now.
  await change([{ target: "Design/landing/home.html#title", text: "Read it" }, { target: "Design/landing/home.html", box: { x: 0 } }]);
  expect(home()).toContain(">Read it</h1>");
  expect(await refused(undo("change-000000000000"))).toMatchObject({ code: "not_found" });
  expect(await refused(undo(id, { ...place, memory: new DesignAgentMemory() }))).toMatchObject({ code: "not_found" });
});

it("takes new, moved and removed frames back, with their pages and places", async () => {
  await look("Design/landing/home.html");
  await look("Design/landing/about.html");
  const before = [order(), home(), about()];
  const answer = await create([{ target: "Design/parts/badge.html", html: "<b>New</b>", component: "badge" }], [
    { target: "Design/landing/home.html", remove: true }, { target: "Design/landing/about.html", move: { to: "Design/landing/home.html" }, name: "First" }, { target: "Design/landing/about.html#row", text: "Agent" }]);
  const after = [order(), home(), read("parts/badge.html")];
  const back = await undo(answer.change);
  expect(back.touched).toEqual([
    { target: "Design/parts/badge.html", name: "Badge", kind: "removed" }, { target: "Design/landing/home.html", name: "landing/home.html", kind: "created" },
    { target: "Design/landing/about.html", was: "Design/landing/home.html", name: "landing/about.html", kind: "moved" }, { target: "Design/landing/about.html#row", was: "Design/landing/home.html#row", name: "One", kind: "changed" }]);
  expect([order(), home(), about()]).toEqual(before);
  expect(existsSync(path.join(root, "Design/parts"))).toBe(false);
  const again = await undo(back.change);
  expect([order(), home(), read("parts/badge.html")]).toEqual(after);
  expect(existsSync(path.join(root, "Design/landing/about.html"))).toBe(false);
  // Something that others need, or put somewhere, stays.
  await create([{ target: "Design/landing/uses.html", html: "<zd-badge></zd-badge>" }]);
  expect(await refused(undo(again.change))).toMatchObject({ code: "changed", message: expect.stringContaining("<zd-badge> is placed here now") });
  await person("design.history.undo");
  writeFileSync(path.join(root, "Design/landing/about.html"), ABOUT);
  expect(await refused(undo(again.change))).toMatchObject({ code: "changed", message: expect.stringContaining("Another file has its name now") });
  expect([order(), home(), read("parts/badge.html")]).toEqual(after);
  await rm(path.join(root, "Design/landing/about.html"));
  // A page with something else on it stays, without the frame that goes.
  await create([{ target: "Design/parts/other.html", html: "<p>Other</p>" }]);
  await undo(again.change);
  expect([home(), about()]).toEqual(before.slice(1));
  expect(canvas().pages).toMatchObject([{ folder: "landing", frames: ["home", "about"] }, { folder: "parts" }]);
  expect(existsSync(path.join(root, "Design/parts/badge.html"))).toBe(false);
});

it("gives every frame its place in the page again, also beside one that goes", async () => {
  await look("Design/landing/home.html");
  const { change: id } = await create([{ target: "Design/landing/start.html", html: "<p>Start</p>" }], [{ target: "Design/landing/home.html", remove: true }]);
  await person("design.frame.create", { title: "Last", page: "p1" });
  const after = order();
  const back = await undo(id);
  expect(canvas().pages[0]!.frames.slice(0, 2)).toEqual(["home", "about"]);
  const before = order();
  await undo(back.change);
  expect(order()).toBe(after);
  await person("design.history.undo");
  expect(order()).toBe(before);
  await person("design.history.redo");
  expect(order()).toBe(after);
});

it("takes changes of notes back, but not over what someone wrote", async () => {
  const items = [{ id: "note-1", kind: "note", x: 0, y: -200, width: 240, height: 120, text: "Calm" }, { id: "note-2", kind: "note", x: 300, y: -200, width: 240, height: 120, text: "Second" }];
  writeFileSync(path.join(root, "Design/meta/canvas.json"), JSON.stringify({ ...JSON.parse(read("meta/canvas.json")), pages: [{ ...canvas().pages[0]!, items }] }));
  const notes = () => (canvas().pages[0] as unknown as { items?: typeof items }).items;
  await look("Design/");
  const { change: first } = await change([{ target: "Design/landing/#note-1", remove: true }, { target: "Design/landing/#note-2", text: "Agent", box: { x: 20 } }]);
  await person("design.canvas.item.put", { pageId: "p1", item: { ...notes()![0], y: 0 } });
  const back = await undo(first);
  expect(back.touched).toEqual([{ target: "Design/landing/#note-1", name: "Calm", kind: "created" }, { target: "Design/landing/#note-2", name: "Second", kind: "changed" }]);
  expect(notes()).toEqual([items[0], { ...items[1], y: 0 }]);
  await person("design.canvas.item.put", { pageId: "p1", item: { ...items[0], text: "Mine" } });
  expect(await refused(undo(back.change))).toMatchObject({ code: "changed", conflicts: [{ target: "Design/landing/#note-1", property: "text", current: "Mine" }] });
  expect(notes()![0]!.text).toBe("Mine");
  expect(await refused(undo(first))).toMatchObject({ code: "changed", message: expect.stringContaining("left to take back") });
});

it("gives the same answer to the same change, and writes nothing twice", async () => {
  await look("Design/landing/home.html");
  const edits = [{ target: "Design/landing/home.html#root", insert: { html: "<p>New</p>" } }, { target: "Design/landing/home.html#gone", text: "x" }];
  const first = await change(edits), once = home();
  expect(await change(edits)).toEqual({ ...first, repeated: true });
  const back = await undo(first.change);
  expect(await undo(first.change)).toEqual({ ...back, repeated: true });
  expect(home()).toBe(HOME);
  // Taken back, it is a wish to have it again. So is one after the person changed the frame.
  expect((await change(edits)).repeated).toBeUndefined();
  expect(home()).toBe(once);
  await person("design.history.undo");
  await change(edits);
  expect(home()).toBe(once);
  await types("lead", "Mine");
  await change(edits);
  expect(home().split(">New</p>")).toHaveLength(3);
});

it("keeps the person's Redo in a frame that a step only moved on the canvas", async () => {
  const canvasFile = read("meta/canvas.json");
  await look("Design/");
  await send({ create: [{ target: "Design/second/new.html", html: "<p>New</p>" }], edits: [{ target: "Design/landing/home.html", box: { x: 900 } }] });
  await types("title", "Mine");
  const last = [home(), order()];
  await person("design.history.undo");
  await person("design.history.undo");
  expect(home()).toBe(HOME);
  expect(read("meta/canvas.json")).toBe(canvasFile);
  await person("design.history.redo");
  await person("design.history.redo");
  expect([home(), order()]).toEqual(last);
});

it("does not write over words it never saw in a layer that it moved to another frame", async () => {
  await look("Design/landing/home.html");
  await look("Design/landing/about.html");
  await types("lead", "Mine");
  const { touched } = await change([{ target: "Design/landing/home.html#lead", move: { to: "Design/landing/about.html#root", at: "end" } }]);
  expect(touched).toEqual([{ target: "Design/landing/about.html#lead", was: "Design/landing/home.html#lead", name: "Mine", kind: "moved" }]);
  expect(await refusal([{ target: "Design/landing/about.html#lead", text: "Faster." }])).toMatchObject({ code: "changed", conflicts: [{ target: "Design/landing/about.html#lead", property: "text", current: "Mine" }] });
  // It was told of the words now.
  expect((await change([{ target: "Design/landing/about.html#lead", text: "Faster." }])).skipped).toEqual([]);
});
