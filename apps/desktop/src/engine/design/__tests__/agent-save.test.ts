import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DESIGN_TOOL_INPUTS, type DesignAgentToolError } from "@zeros/design-runtime/agent-tools";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { closeState, setStateRootForTesting } from "../../git";
import { runGit } from "../../git/git-exec";
import { insertWorkspace } from "../../git/state";
import { WorkspaceService } from "../../workspace/service";
import { changeDesign, type DesignAgentConversation } from "../agent-change";
import { lookAtDesign } from "../agent-look";
import { DesignAgentMemory } from "../agent-memory";
import { designAgentPlace, type DesignAgentPlace } from "../agent-target";
import { resetWorkspaceDesignApisForTests } from "../design-api";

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
const change = (edits: unknown[], where = place) => changeDesign(DESIGN_TOOL_INPUTS.design_change.parse({ edits, picture: false }), where, conversation);
const create = (create: unknown[], edits?: unknown[]) => changeDesign(DESIGN_TOOL_INPUTS.design_change.parse({ create, edits, picture: false }), place, conversation);
const refused = (answer: Promise<unknown>) => answer.then(() => { throw new Error("It landed."); }, (error: DesignAgentToolError) => ({ code: error.code, message: error.message, ...error.more }));
const refusal = (edits: unknown[]) => refused(change(edits));
const read = (file: string) => readFileSync(path.join(root, "Design", file), "utf8");
interface Canvas { pages: { title: string; folder: string; frames: string[] }[]; frames: Record<string, Record<string, unknown>> }
const canvas = () => JSON.parse(read("meta/canvas.json")) as Canvas;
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
