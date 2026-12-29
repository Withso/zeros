import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DESIGN_TOOL_INPUTS } from "@zeros/design-runtime/agent-tools";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { closeState, setStateRootForTesting } from "../../git";
import { runGit } from "../../git/git-exec";
import { insertWorkspace } from "../../git/state";
import { WorkspaceService } from "../../workspace/service";
import { DesignAgentService, type DesignAgentServiceHost } from "../agent-service";
import { resetWorkspaceDesignApisForTests } from "../design-api";

const HOME = "Design/landing/home.html";
const canvas = { version: 2, id: "main", title: "Product", pages: [{ id: "p1", title: "Landing", folder: "landing", frames: ["home"] }],
  frames: { home: { kind: "html", source: "landing/home.html", title: "Home", x: 0, y: 0, width: 400, height: 300 } } };

let root: string;
const host = { checkouts: () => [{ id: "local-main", path: root, repoRoot: root }], record: vi.fn<DesignAgentServiceHost["record"]>(), changed: vi.fn<(root: string) => void>() };
const agent = (conversation: string) => ({ conversation, workingFolder: root, turn: `turn of ${conversation}`, assertCurrent: () => {} });
const look = (service: DesignAgentService, conversation: string) => service.look(DESIGN_TOOL_INPUTS.design_look.parse({ target: HOME }), agent(conversation));
const change = async (service: DesignAgentService, conversation: string, text: string) =>
  (await service.change(DESIGN_TOOL_INPUTS.design_change.parse({ edits: [{ target: `${HOME}#title`, text }], picture: false }), agent(conversation))).answer;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "zeros-design-service-"));
  setStateRootForTesting(path.join(root, ".state"));
  await runGit(root, ["init", "--initial-branch=main"]);
  await mkdir(path.join(root, "Design/landing"), { recursive: true });
  await mkdir(path.join(root, "Design/meta"), { recursive: true });
  await writeFile(path.join(root, "Design/meta/design.toml"), 'format = "zeros-design"\nversion = 3\nid = "design_web"\ncanvas = "canvas.json"\n');
  await writeFile(path.join(root, HOME), '<!doctype html>\n<html><body><h1 data-oid="title">Build</h1></body></html>\n');
  await writeFile(path.join(root, "Design/meta/canvas.json"), JSON.stringify(canvas));
  const workspaces = new WorkspaceService(root);
  insertWorkspace(workspaces["localMainEntry"]());
  await workspaces.handle("design.initialize", { workspaceId: "local-main" }, { hostLocalResources: false });
  host.record.mockClear();
  host.changed.mockClear();
});

afterEach(async () => {
  closeState();
  setStateRootForTesting(null);
  resetWorkspaceDesignApisForTests();
  await rm(root, { recursive: true, force: true });
});

it("remembers for each conversation what it saw, and tells the engine of a change", async () => {
  const service = new DesignAgentService(host);
  await look(service, "one");
  await look(service, "two");
  expect(await change(service, "one", "Ship")).toMatchObject({ turn: "turn of one", skipped: [] });
  expect(host.record).toHaveBeenCalledExactlyOnceWith(root, expect.objectContaining({ kind: "transfer" }));
  expect(host.changed).toHaveBeenCalledExactlyOnceWith(root);

  // The other one learns of that change before it writes over it.
  await expect(change(service, "two", "Sell")).rejects.toMatchObject({ code: "changed" });
  expect(await change(service, "one", "Launch")).toMatchObject({ skipped: [] });
  expect(await readFile(path.join(root, HOME), "utf8")).toContain(">Launch<");
});

it("lets go of the oldest conversations, which look again before they change something", async () => {
  const service = new DesignAgentService(host, 1);
  await look(service, "one");
  await look(service, "two");
  expect(await change(service, "two", "Ship")).toMatchObject({ skipped: [] });
  await expect(change(service, "one", "Sell")).rejects.toMatchObject({ code: "look_first" });
  expect(await change(service, "one", "Sell")).toMatchObject({ skipped: [] });
});

it("goes on in a Design folder that got another name", async () => {
  const service = new DesignAgentService(host);
  await look(service, "one");
  const { change: id } = await change(service, "one", "Ship");
  await rename(path.join(root, "Design"), path.join(root, "Product"));
  service.renamed(root, { from: "Design", to: "Product" });
  const landed = async (input: object) => (await service.change(DESIGN_TOOL_INPUTS.design_change.parse({ ...input, picture: false }), agent("one"))).answer;
  // It takes back what it did before, and changes the frame without another look.
  expect(await landed({ undo: id })).toMatchObject({ skipped: [] });
  expect(await landed({ edits: [{ target: "Product/landing/home.html#title", text: "Launch" }] })).toMatchObject({ skipped: [] });
  expect(await readFile(path.join(root, "Product/landing/home.html"), "utf8")).toContain(">Launch<");
});

it("goes on without a browser that does not start", async () => {
  const service = new DesignAgentService({ ...host, prepareBrowser: () => Promise.reject(new Error("No browser.")) });
  expect(await look(service, "one")).toContain("#title h1");
});
