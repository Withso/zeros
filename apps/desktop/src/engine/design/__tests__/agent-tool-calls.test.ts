import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { designChangeAnswerSchema, designPictureAnswerSchema, designToolErrorSchema } from "@zeros/design-runtime/agent-tools";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionTools } from "../../agents/session-tools";
import { closeState, setStateRootForTesting, type Workspace } from "../../git";
import { runGit } from "../../git/git-exec";
import { insertWorkspace } from "../../git/state";
import { WorkspaceService } from "../../workspace/service";
import { setDesignCaptureConfig } from "../capture-client";
import { startDesignCaptureService, type DesignCaptureService } from "../capture-service";
import { DesignCodeToolAdmissions } from "../code-tool-admission";
import { DESIGN_AGENT_CAPABILITY_ENV } from "../design-agent-mcp";
import { resetWorkspaceDesignApisForTests } from "../design-api";
import { designTestBrowser } from "./design-test-browser";

const { measure, colors } = designTestBrowser();
const HOME = "Design/landing/home.html";
const FOUR = ["design_look", "design_picture", "design_check", "design_change"];

let root: string;
let other: string;
let workspaces: WorkspaceService;
let browser: DesignCaptureService;
let closing: (() => Promise<unknown>)[];
const changed = vi.fn<(workspaceId: string) => void>();
const home = (folder = root) => readFile(path.join(folder, HOME), "utf8");
const person = (op: string, params: object = {}) => workspaces.handle(op, { workspaceId: "local-main", ...params }, { hostLocalResources: false });

/** A chat, and its agent at the other end of the connection. */
async function chat(conversationId: string, { workspaceId = "local-main", cwd = root } = {}) {
  const tools: AgentSessionTools = (await new DesignCodeToolAdmissions({
    agents: workspaces.designAgents,
    resolveWorkspace: id => workspaces.designAgentWorkspace(id),
    onChanged: changed,
  }).admit({ executionId: `run of ${conversationId}`, conversationId, workspaceId, cwd, signal: new AbortController().signal }))!;
  const client = new Client({ name: "agent", version: "1.0.0" });
  closing.push(() => client.close(), () => tools.dispose());
  const registration = tools.mcpServers[0]!;
  if (registration.transport !== "http") throw new Error("The Design server is not HTTP.");
  await client.connect(new StreamableHTTPClientTransport(new URL(registration.url), { requestInit: { headers: { Authorization: tools.env[DESIGN_AGENT_CAPABILITY_ENV]! } } }));
  const call = async (name: string, input: object = {}, signal?: AbortSignal) => {
    const { content, isError } = await client.callTool({ name, arguments: { ...input } }, undefined, { signal });
    const [first, ...rest] = content as { type: string; text: string; data: string; mimeType: string }[];
    return { isError, text: first!.text, pictures: rest };
  };
  const change = async (input: object) => designChangeAnswerSchema.parse(JSON.parse((await call("design_change", { picture: false, ...input })).text));
  const refusal = async (name: string, input: object) => {
    const answer = await call(name, input);
    expect(answer.isError).toBe(true);
    return designToolErrorSchema.parse(JSON.parse(answer.text));
  };
  return { tools, call, change, refusal, names: async () => (await client.listTools()).tools.map(({ name }) => name) };
}

async function design(folder: string, id: string) {
  const files = {
    "meta/design.toml": `format = "zeros-design"\nversion = 3\nid = "${id}"\ncanvas = "canvas.json"\n`,
    "meta/canvas.json": JSON.stringify({ version: 2, id: "main", title: "Product", pages: [{ id: "p1", title: "Landing", folder: "landing", frames: ["home"] }],
      frames: { home: { kind: "html", source: "landing/home.html", title: "Home", x: 0, y: 0, width: 400, height: 300 } } }),
    "landing/home.html": '<!doctype html>\n<html><head></head><body style="margin:0"><h1 data-oid="title" style="margin:0;height:100px;background:red">Build</h1></body></html>\n',
  };
  for (const [file, source] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(folder, "Design", file)), { recursive: true });
    await writeFile(path.join(folder, "Design", file), source);
  }
}

beforeEach(async () => {
  closing = [];
  changed.mockClear();
  root = await realpath(await mkdtemp(path.join(tmpdir(), "zeros-design-chat-")));
  setStateRootForTesting(path.join(root, ".state"));
  await runGit(root, ["init", "-q", "-b", "main"]);
  await design(root, "design_web");
  await runGit(root, ["add", "Design"]);
  await runGit(root, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "Fixture"]);
  // A second workspace of the same repository, in a folder of the first one.
  other = path.join(root, "trees/other");
  await runGit(root, ["worktree", "add", "-q", "-b", "other", other]);
  workspaces = new WorkspaceService(root);
  const main = workspaces["localMainEntry"]() as Workspace;
  insertWorkspace(main);
  insertWorkspace({ ...main, id: "other", path: other, branch: "other" });
  await person("design.initialize");
  browser = await startDesignCaptureService(async () => { throw new Error("No capture."); }, undefined, undefined, undefined, measure);
  setDesignCaptureConfig({ url: browser.url, token: browser.token });
});

afterEach(async () => {
  for (const close of closing) await close();
  setDesignCaptureConfig(undefined);
  await browser.stop();
  resetWorkspaceDesignApisForTests();
  closeState();
  setStateRootForTesting(null);
  await rm(root, { recursive: true, force: true });
});

it("gives a chat the four tools, and the person one step to take a change back", async () => {
  const agent = await chat("one");
  expect((await agent.names()).filter(name => name.startsWith("design_"))).toEqual(FOUR);

  expect((await agent.call("design_look", { target: HOME })).text).toContain("#title h1 0,0 400x100");
  const first = await agent.call("design_change", { edits: [{ target: `${HOME}#title`, text: "Ship", styles: { background: "blue" } }] });
  const answer = designChangeAnswerSchema.parse(JSON.parse(first.text));
  expect(answer).toMatchObject({ skipped: [], touched: [{ target: `${HOME}#title`, kind: "changed" }], pictures: [{ target: HOME, width: 800, height: 600, scale: 2 }] });
  expect(first.pictures).toMatchObject([{ type: "image", mimeType: "image/png" }]);
  expect(await colors(first.pictures[0]!.data, [[700, 190]])).toEqual([[0, 0, 255, 255]]);
  expect(await home()).toContain(">Ship<");
  expect(changed).toHaveBeenCalledExactlyOnceWith("local-main");

  await person("design.history.undo");
  expect(await home()).toContain("background:red\">Build<");
});

it("answers with a picture, what is wrong, and why something can't be done", async () => {
  const agent = await chat("one");
  const { text, pictures } = await agent.call("design_picture", { target: `${HOME}#title` });
  expect(designPictureAnswerSchema.parse(JSON.parse(text))).toMatchObject({ target: `${HOME}#title`, scale: 2 });
  expect(await colors(pictures[0]!.data, [[10, 10]])).toEqual([[255, 0, 0, 255]]);
  expect(JSON.parse((await agent.call("design_check")).text)).toMatchObject({ errors: expect.any(Number), findings: expect.any(Array) });

  expect(await agent.refusal("design_look", { target: "Design/landing/gone.html" })).toEqual({ code: "not_found", message: expect.any(String), target: "Design/landing/gone.html" });
  // An input that does not fit names its place.
  const { code, message } = await agent.refusal("design_change", { edits: [{ target: `${HOME}#title`, text: "Ship" }, { target: `${HOME}#title`, styles: {} }] });
  expect([code, message]).toEqual(["invalid", "edits[1].styles: Give at least one."]);
  const unseen = await (await chat("two")).refusal("design_change", { edits: [{ target: `${HOME}#title`, text: "Ship" }] });
  expect(unseen).toMatchObject({ code: "look_first", look: expect.stringContaining("#title") });
  expect(await home()).toContain(">Build<");
  expect(changed).not.toHaveBeenCalled();
});

it("reaches only the workspace of its own chat", async () => {
  const main = await chat("one"), second = await chat("two", { workspaceId: "other", cwd: other });
  expect((await main.call("design_look")).text).not.toContain("trees");
  for (const target of [path.join(other, HOME), `trees/other/${HOME}`]) expect((await main.refusal("design_look", { target })).code).toBe("not_found");
  expect((await second.refusal("design_look", { target: path.join(root, HOME) })).code).toBe("invalid");

  await second.call("design_look", { target: HOME });
  await second.change({ edits: [{ target: `${HOME}#title`, text: "Ship" }] });
  expect(changed.mock.calls).toEqual([["other"]]);
  expect(await home(other)).toContain(">Ship<");
  expect(await home()).toContain(">Build<");
});

it("names the turn of each change, and writes nothing once the chat is closed", async () => {
  const agent = await chat("one");
  await agent.call("design_look", { target: HOME });
  const write = (text: string) => agent.change({ edits: [{ target: `${HOME}#title`, text }] });
  agent.tools.beginPrompt!();
  const turns = [(await write("Ship")).turn, (await write("Sell")).turn];
  agent.tools.beginPrompt!();
  turns.push((await write("Launch")).turn);
  expect([turns[0] === turns[1], turns[1] === turns[2]]).toEqual([true, false]);

  agent.tools.revoke();
  await expect(write("Late")).rejects.toThrow();
  expect(await home()).toContain(">Launch<");
});

it("goes on in the same chat after its agent started again, and after the Design folder got another name", async () => {
  const where = { workspaceId: "other", cwd: other };
  const before = await chat("one", where);
  await before.call("design_look", { target: HOME });
  const { change } = await before.change({ edits: [{ target: `${HOME}#title`, text: "Ship" }] });
  await before.tools.dispose();

  const after = await chat("one", where);
  await person("design.directory.change", { workspaceId: "other", change: { kind: "rename", directory: "Design", name: "Product" } });
  expect(await after.change({ undo: change })).toMatchObject({ skipped: [] });
  expect(await readFile(path.join(other, "Product/landing/home.html"), "utf8")).toContain(">Build<");
});

it("works from a folder below the checkout, also through a link, and still answers the older names", async () => {
  await symlink(path.join(root, "Design"), path.join(root, "link"));
  const agent = await chat("one", { cwd: path.join(root, "link") });
  expect((await agent.call("design_look", { target: HOME })).text).toContain("#title");
  const { tools } = JSON.parse((await agent.call("design_capabilities")).text) as { tools: string[] };
  expect(tools).toEqual(expect.arrayContaining(FOUR));
  expect((await agent.call("design_document_list")).text).toContain("landing/home.html");
});

describe("when a chat asks for more at once than there are places", () => {
  let begun: (string | undefined)[], finish: (() => void)[];
  beforeEach(() => {
    [begun, finish] = [[], []];
    const look = vi.spyOn(workspaces.designAgents, "look").mockImplementation(async ({ target }) => {
      begun.push(target);
      await new Promise<void>(resolve => { finish.push(resolve); });
      return `Seen ${target}`;
    });
    closing.push(async () => look.mockRestore());
  });
  const looks = (count: number) => Array.from({ length: count }, (_, at) => `look ${at}`);

  it("lets its looks wait, and answers all of them", async () => {
    const agent = await chat("one");
    const answers = looks(12).map(target => agent.call("design_look", { target }));
    await vi.waitFor(() => expect(begun).toHaveLength(4));
    // The older tools have no place in the line.
    await expect(agent.call("design_document_list")).rejects.toThrow("capacity");
    for (let at = 0; at < 12; at++) {
      await vi.waitFor(() => expect(finish.length).toBeGreaterThan(at));
      expect(begun.length).toBeLessThanOrEqual(at + 4);
      finish[at]!();
    }
    expect((await Promise.all(answers)).map(({ text }) => text)).toEqual(looks(12).map(target => `Seen ${target}`));
    expect((await agent.call("design_document_list")).text).toContain("landing/home.html");
  });

  it("drops a look that is called off, or whose turn or chat has ended, before it began", async () => {
    const agent = await chat("one"), off = new AbortController();
    agent.tools.beginPrompt!();
    const refused = (target: string, signal?: AbortSignal) => expect(agent.call("design_look", { target }, signal)).rejects.toThrow();
    const running = looks(4).map(target => agent.call("design_look", { target }).catch(() => null));
    await vi.waitFor(() => expect(begun).toHaveLength(4));

    const calledOff = refused("called off", off.signal), ofThisTurn = refused("of this turn");
    await new Promise(resolve => setTimeout(resolve, 50));
    off.abort("Stop");
    await calledOff;
    agent.tools.cancel!();
    await ofThisTurn;
    agent.tools.beginPrompt!();
    const next = agent.call("design_look", { target: "of the next turn" });
    await vi.waitFor(() => { finish.forEach(end => end()); expect(begun).toHaveLength(5); });
    finish[4]!();
    expect((await next).text).toBe("Seen of the next turn");
    await Promise.all(running);

    const last = looks(4).map(target => agent.call("design_look", { target }).catch(() => null));
    await vi.waitFor(() => expect(begun).toHaveLength(9));
    const ofThisChat = refused("of this chat");
    await new Promise(resolve => setTimeout(resolve, 50));
    agent.tools.revoke();
    await ofThisChat;
    finish.forEach(end => end());
    await Promise.all(last);
    expect(begun).toEqual([...looks(4), "of the next turn", ...looks(4)]);
  });
});
