import { CLOUD_V2_CLIENT_OPERATIONS, CloudV2ControlFrameSchema } from "@zeros/protocol/cloud-v2-relay";
// A workspace of several repositories (workspace-repositories-v1): each
// repository's checkout is prepared on its branch, Git requests go to the
// repository they name (or whose folder they give), and the project folder
// names each repository's own instruction files.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import type { BridgeMessage } from "@zeros/protocol/messages";
import { CloudWorker } from "../worker";
import { CLIENT_A, CLIENT_B, FakeRelay, WORKSPACE_KEY, browserFrame, config } from "./worker-fixtures";
import type { DesignEngineHost } from "../inbound-bridge";
import { configureDesignFonts, resetDesignFontsForTests } from "@zeros/design-engine/style-fonts";
import { workerChildEnvironment } from "../drivers/shared/agent-environment";
import { SessionStore } from "../sessions/session-store";
import { isGitMutation } from "../workspace/git";
import { WorkspaceService } from "../workspace/service";
import { WorkspaceScope } from "../workspace/scope";
import { gitCredential } from "../credentials/broker";
import { fetchPlannedSubmodules } from "../workspace/submodules";
import type { SetupRunner } from "../workspace/setup";

// The real fetch, observed: which checkouts ask for every planned submodule and which only for missing ones.
vi.mock("../workspace/submodules", async importOriginal => {
  const actual = await importOriginal<typeof import("../workspace/submodules")>();
  return { ...actual, fetchPlannedSubmodules: vi.fn(actual.fetchPlannedSubmodules) };
});

const exec = promisify(execFile);
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function fixture(options: {
  startup?: SetupRunner; savedWeb?: "succeeded" | "running"; runtimeClock?: () => number;
  single?: boolean; sizes?: boolean; rerun?: boolean; setup?: boolean; unborn?: boolean; environment?: boolean; acting?: boolean; terminal?: boolean; woken?: boolean; chat?: string; design?: (host: DesignEngineHost) => void } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "worker-repositories-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, "zeros-app"), state = join(directory, "state");
  await mkdir(state);
  if (options.savedWeb) {
    const setup = join(state, "repositories", "1", "workspace-setup");
    await mkdir(setup, { recursive: true });
    await writeFile(join(setup, `${config.workspace.id}.json`), JSON.stringify({
      workspaceId: config.workspace.id, state: options.savedWeb, startedAt: new Date(1000).toISOString(), rerunOf: 500,
    }));
  }
  // A wake: the second repository's own saved state from an earlier boot of this workspace.
  if (options.woken) {
    await mkdir(join(state, "repositories", "1"), { recursive: true });
    await writeFile(join(state, "repositories", "1", "workspace.json"), JSON.stringify({ workspaceId: config.workspace.id, root: join(root, "web"),
      baseBranch: "main", configuredBase: "main", createdAt: 1 }));
  }
  // A chat that an app put into the first repository's folder, before it knew of several.
  if (options.chat) {
    const store = await SessionStore.open(join(state, "sessions"), WORKSPACE_KEY);
    await store.upsert({ id: options.chat, folder: join(root, "api"), agentId: "claude", createdAt: 1, updatedAt: 2 });
    await store.flush();
  }
  const names = options.startup ? ["api", "web", "docs"] : ["api", "web"];
  for (const name of names) {
    const checkout = join(root, name);
    await mkdir(checkout, { recursive: true });
    const git = (...args: string[]) => exec("git", args, { cwd: checkout, env: workerChildEnvironment(), timeout: 10_000 });
    await git("init", "--initial-branch=main");
    await git("config", "user.name", "Fixture"); await git("config", "user.email", "fixture@example.invalid");
    if (options.unborn && name === "web") {
      await git("symbolic-ref", "HEAD", "refs/heads/zeros/app");
      continue;
    }
    await writeFile(join(checkout, "readme.txt"), `${name}\n`);
    if (name === "web") await writeFile(join(checkout, "CLAUDE.md"), "web instructions\n");
    await writeFile(join(checkout, ".gitignore"), ".env.local\n");
    await git("add", "."); await git("commit", "-m", "initial");
    await git("switch", "-c", "zeros/app");
  }
  if (options.terminal) {
    await rename(join(root, "web"), join(root, "web-real"));
    await symlink("web-real", join(root, "web"));
  }
  const repository = (name: string, owner = "withso"): NonNullable<typeof config.workspace.repositories>[number] => ({
    repository: `${owner}/${name}`, checkoutPath: join(root, name), branch: "zeros/app", baseBranch: "main",
    ...(options.startup || ((options.setup || options.unborn || options.savedWeb) && name === "web") ? { setup: "true" } : {}),
    ...((options.terminal || options.unborn) && name === "web" ? { environment: { versionId: "88888888-8888-4888-8888-888888888888", repositoryId: "43",
      variables: { WEB_ONLY: "yes" }, files: [] } } : {}),
    ...(options.environment && name === "web" ? { environment: { versionId: "88888888-8888-4888-8888-888888888888", repositoryId: "43",
      variables: {}, files: [{ path: ".env.local", content: "WEB_VALUE=synthetic-web\n" }] } } : {}) });
  const workspace = { ...config.workspace, repository: "withso/api", checkoutPath: join(root, "api"), branch: "zeros/app", baseBranch: "main",
    root, ...(options.startup ? { setup: "true" } : {}), repositories: names.map(name => repository(name)) };
  const relay = Object.assign(new FakeRelay(), {
    ...(options.design ? { setDesignEngine: options.design } : {}),
    reportSetup: vi.fn(async (_status: unknown) => {}), reportRepositorySetup: vi.fn(async (_repository: string, _status: unknown) => {}),
    ...(!options.unborn ? { reportRepositoryEnvironment: vi.fn(async (_repository: string, _report: unknown) => {}) } : {}) });
  const prepareCheckout = vi.fn(async (repo: typeof config.workspace) => {
    const unborn = options.unborn === true && repo.repository === "withso/web";
    return { createdBranch: options.setup === true || unborn || (!!options.startup && repo.repository !== "withso/web"), unborn };
  });
  const cloneCheckout = vi.fn(async () => false);
  const setupRunner = vi.fn<SetupRunner>(options.startup ?? (async () => 0));
  const worker = new CloudWorker({ directory: state, homeDirectory: directory, transport: relay, prepareCheckout, cloneCheckout, setupRunner, runtimeClock: options.runtimeClock, drivers: {}, workspaceServices: { watch: false } });
  cleanups.push(() => worker.dispose());
  worker.start();
  await relay.receive({ ...config, agents: {}, workspace: options.single ? { ...workspace, root: undefined, repositories: undefined } : workspace });
  const request = async (op: string, params: Record<string, unknown> = {}) => {
    const frame = browserFrame("WORKSPACE_REQUEST", { op, params });
    await relay.request(CLIENT_A, frame);
    return relay.response(frame.id) as Extract<BridgeMessage, { type: "WORKSPACE_RESPONSE" | "WORKSPACE_ERROR" }>;
  };
  const open = CloudV2ControlFrameSchema.parse({ t: "open", clientId: CLIENT_A,
    ...(options.rerun ? { setupRerun: true } : {}), ...(options.sizes ? { fileSizes: true } : {}) });
  await relay.receive(open);
  return { root, workspace, relay, prepareCheckout, cloneCheckout, setupRunner, request, worker };
}
const changed = (reply: { type: string; result?: unknown }) => JSON.stringify(reply.result);

it.skipIf(process.platform !== "linux")("scopes terminal variables to the canonical checkout of a symlinked repository", async () => {
  const f = await fixture({ terminal: true });
  for (const repository of ["web", "api"]) {
    await f.relay.request(CLIENT_A, browserFrame("PTY_CREATE", { sessionId: repository, cwd: join(f.root, repository) }));
    await expect.poll(() => f.relay.bridge("PTY_CREATED").some(({ frame }) => frame.type === "PTY_CREATED" && frame.sessionId === repository),
      { timeout: 8000 }).toBe(true);
    const condition = repository === "web" ? 'test "$WEB_ONLY" = yes' : 'test -z "$WEB_ONLY"';
    await f.relay.request(CLIENT_A, browserFrame("PTY_WRITE", { sessionId: repository, data: `${condition} && printf 'checked-%s\\n' ${repository}\r` }));
    await expect.poll(() => f.relay.bridge("PTY_DATA").some(({ frame }) => frame.type === "PTY_DATA" && frame.sessionId === repository &&
      frame.data.includes(`checked-${repository}`)), { timeout: 8000 }).toBe(true);
  }
}, 20_000);

it("tells the app's canvases when a Google font of one repository's Design folder arrives", async () => {
  const setDesignEngine = vi.fn<(host: DesignEngineHost) => void>();
  const f = await fixture({ design: setDesignEngine });
  configureDesignFonts({ fetch: (async (url: URL) => new Response(url.hostname === "fonts.googleapis.com"
    ? "@font-face { font-family: 'Inter'; src: url(https://fonts.gstatic.com/s/inter/v1/latin.woff2) format('woff2'); }" : "font")) as typeof fetch });
  try {
    const call = (op: string, params: Record<string, unknown> = {}) => setDesignEngine.mock.calls[0]![0].handle(
      { type: "DESIGN_ENGINE_REQUEST", id: randomUUID(), op, params: { workspaceId: `${WORKSPACE_KEY}/web`, ...params } },
      () => true, new AbortController().signal, { id: "connection", authority: "desktop" });
    const { snapshot } = await call("design.initialize") as { snapshot: { directory: string } };
    const created = await call("design.frame.create", { title: "Hero" }) as { snapshot: { frames: { file: string }[] } };
    const canvas = join(f.root, "web", snapshot.directory, "meta/canvas.json");
    await writeFile(canvas, JSON.stringify({ ...JSON.parse(await readFile(canvas, "utf8")), fonts: [{ family: "Inter", provider: "google" }] }));
    await call("design.frame", { frame: created.snapshot.frames[0]!.file });
    await expect.poll(() => f.relay.bridge("DB_CHANGED").map(({ frame }) => frame).filter(frame => frame.type === "DB_CHANGED" && frame.kinds.includes("designStyles")))
      .toEqual([expect.objectContaining({ kinds: ["designStyles"], workspaceIds: [config.workspace.id] })]);
  } finally { resetDesignFontsForTests(); }
}, 20_000);

it("prepares every repository's checkout and sends each Git request to the repository it names or whose folder it gives", async () => {
  const f = await fixture();
  expect(f.prepareCheckout.mock.calls.map(call => (call as unknown as [{ checkoutPath: string; repository: string }])[0]).map(entry => [entry.repository, entry.checkoutPath]))
    .toEqual([["withso/api", join(f.root, "api")], ["withso/web", join(f.root, "web")]]);
  // Only a repository after the first is cloned when missing, by its own name, into its own folder, before its branch is prepared.
  expect(f.cloneCheckout.mock.calls.map(call => { const [workspace, repository] = call as unknown as [{ checkoutPath: string }, string]; return [repository, workspace.checkoutPath]; }))
    .toEqual([["withso/web", join(f.root, "web")]]);
  expect(f.cloneCheckout.mock.invocationCallOrder[0]).toBeLessThan(f.prepareCheckout.mock.invocationCallOrder[1]!);
  await writeFile(join(f.root, "web", "only-web.txt"), "new\n");
  const first = await f.request("git.status");
  expect(first.type).toBe("WORKSPACE_RESPONSE");
  expect(changed(first)).not.toContain("only-web.txt");
  for (const params of [{ repository: "Withso/Web" }, { repoRoot: join(f.root, "web") }]) {
    const reply = await f.request("git.status", params);
    expect([params, reply.type]).toEqual([params, "WORKSPACE_RESPONSE"]);
    expect(changed(reply)).toContain("only-web.txt");
  }
  const other = await f.request("git.status", { repository: "acme/other" });
  expect(other).toMatchObject({ type: "WORKSPACE_ERROR" });
});

const gitChanges = [
  "git.prepareGithub", "git.stage", "git.unstage", "git.discard", "git.clean", "git.commit", "git.push", "git.pull",
  "git.rebase", "git.fetch", "git.stashSave", "git.stashPop", "git.stashApply", "git.stashDrop", "git.checkoutBranch",
  "git.createBranch", "git.renameBranch", "git.changeTarget", "git.merge", "git.cherryPick", "git.revert", "git.continue",
  "git.abort", "git.deleteBranch", "git.tagCreate", "git.tagDelete", "git.reset", "git.restore", "git.repoBranchCatalog",
];

it.each([true, false])("dispatches every checkout change to the selected service (single: %s)", async single => {
  const { root, request } = await fixture({ single });
  const service = vi.spyOn(WorkspaceService.prototype, "handle").mockImplementation(async function (this: WorkspaceService) {
    return { checkout: this.scope.root };
  });
  try {
    for (const op of [...gitChanges, "workspace.prepareGithub", "settings.write", "file.write"]) {
      const params = single ? { fetch: true } : { fetch: true, repository: "withso/web" };
      expect(await request(op, params), op).toMatchObject({
        type: "WORKSPACE_RESPONSE", result: { checkout: join(root, single ? "api" : "web") },
      });
    }
    for (const op of ["git.repoBranchCatalog", "git.status", "file.read"]) {
      expect(await request(op, { fetch: false }), op).toMatchObject({ result: { checkout: join(root, "api") } });
    }
  } finally {
    service.mockRestore();
  }
});

it("requires an explicit repository for each checkout change, even with a folder hint", async () => {
  const { root, request } = await fixture();
  const git = async (folder: string, ...args: string[]) =>
    (await exec("git", args, { cwd: join(root, folder), env: workerChildEnvironment() })).stdout;
  expect(CLOUD_V2_CLIENT_OPERATIONS.filter(op => op.startsWith("git.") && op !== "git.status").sort()).toEqual([...gitChanges].sort());
  expect(CLOUD_V2_CLIENT_OPERATIONS.filter(op => op.startsWith("file."))).toEqual(["file.write"]);
  expect(gitChanges.every(op => isGitMutation(op, { fetch: true }))).toBe(true);
  expect(await request("file.write", { path: "readme.txt", content: "new" })).toMatchObject({
    type: "WORKSPACE_RESPONSE", result: { kind: "error", path: "readme.txt", bytes: 0, error: "Couldn’t tell which repository this file belongs to. Try again." },
  });
  for (const op of [...gitChanges, "workspace.prepareGithub", "settings.write"]) {
    const reply = await request(op, { fetch: true, paths: ["readme.txt"], folder: join(root, "web") });
    expect(reply, op).toMatchObject({ type: "WORKSPACE_ERROR", code: "VALIDATION_FAILED", message: "Couldn’t tell which repository this change belongs to. Try again." });
  }
  for (const op of ["file.delete", "file.rename"]) {
    expect(await request(op, { path: "readme.txt", newPath: "new.txt" })).toMatchObject({ type: "WORKSPACE_ERROR" });
  }
  for (const folder of ["api", "web"]) {
    expect(await readFile(join(root, folder, "readme.txt"), "utf8")).toBe(`${folder}\n`);
    expect(await git(folder, "status", "--porcelain")).toBe("");
  }
  const repository = "withso/web";
  expect(await request("file.write", { repository, path: "readme.txt", content: "new" })).toMatchObject({ result: { kind: "success" } });
  expect(await request("git.stage", { repository, paths: ["readme.txt"] })).toMatchObject({ type: "WORKSPACE_RESPONSE" });
  expect(await git("web", "diff", "--cached", "--name-only")).toBe("readme.txt\n");
  expect(await readFile(join(root, "web", "readme.txt"), "utf8")).toBe("new");
  expect(await git("api", "status", "--porcelain")).toBe("");
});

it("reads the project folder's .context folder for a request that names it, and nothing else there", async () => {
  const f = await fixture();
  await mkdir(join(f.root, ".context", "demo"), { recursive: true });
  await writeFile(join(f.root, ".context", "demo", "map.html"), "<h1>project</h1>");
  await mkdir(join(f.root, "api", ".context", "demo"), { recursive: true });
  await writeFile(join(f.root, "api", ".context", "demo", "map.html"), "<h1>api</h1>");
  expect(await f.request("file.read", { path: ".context/demo/map.html", project: true }))
    .toMatchObject({ type: "WORKSPACE_RESPONSE", result: { kind: "text", content: "<h1>project</h1>" } });
  expect(await f.request("file.read", { path: ".context/demo/map.html" }))
    .toMatchObject({ type: "WORKSPACE_RESPONSE", result: { kind: "text", content: "<h1>api</h1>" } });
  for (const [op, params] of [["file.read", { path: "web/readme.txt" }], ["file.read", { path: ".context/../web/readme.txt" }], ["file.read", { path: ".context" }],
    ["file.write", { path: ".context/demo/map.html", content: "x" }], ["git.status", {}]] as const)
    expect([op, params, (await f.request(op, { ...params, project: true })).type]).toEqual([op, params, "WORKSPACE_ERROR"]);
  expect(await readFile(join(f.root, ".context", "demo", "map.html"), "utf8")).toBe("<h1>project</h1>");
});

it("renames each repository's branch on its own, refusing one that is pushed or whose new name is taken", async () => {
  const f = await fixture();
  const git = (name: string, ...args: string[]) => exec("git", args, { cwd: join(f.root, name), env: workerChildEnvironment(), timeout: 10_000 })
    .then(({ stdout }) => stdout.trim());
  const rename = (repository: string) => f.request("git.renameBranch", { repository, newName: "fix-login", expectedBranch: "zeros/app", unpublishedOnly: true });
  // Taken in api only: api keeps its branch, web still renames, each within its own prefix.
  await git("api", "branch", "zeros/fix-login");
  expect(await rename("withso/api")).toMatchObject({ type: "WORKSPACE_ERROR" });
  expect(await rename("withso/web")).toMatchObject({ type: "WORKSPACE_RESPONSE", result: { ok: true, branch: "zeros/fix-login" } });
  expect([await git("api", "branch", "--show-current"), await git("web", "branch", "--show-current")]).toEqual(["zeros/app", "zeros/fix-login"]);
  // Pushed: kept.
  await git("api", "branch", "-D", "zeros/fix-login");
  await git("api", "config", "branch.zeros/app.remote", "origin");
  expect(await rename("withso/api")).toMatchObject({ type: "WORKSPACE_ERROR" });
  expect(await git("api", "branch", "--show-current")).toBe("zeros/app");
});

it("prepares a later repository's checkout knowing whether this workspace's own state is on the disk", async () => {
  const checkoutOptions = (f: Awaited<ReturnType<typeof fixture>>) => f.prepareCheckout.mock.calls
    .map(call => call as unknown as [{ repository: string }, unknown, unknown, unknown]).find(([repo]) => repo.repository === "withso/web")?.[3];
  // First boot: a renamed (or switched) branch is not yet this workspace's.
  expect(checkoutOptions(await fixture())).toEqual({ owned: false, resumed: false });
  // A wake: kept with its work, as the first repository's is.
  expect(checkoutOptions(await fixture({ woken: true }))).toEqual({ owned: true, resumed: true });
});

it("names each repository's own instruction files in the project folder, and never replaces one it did not write", async () => {
  const f = await fixture();
  const agents = await readFile(join(f.root, "AGENTS.md"), "utf8"), claude = await readFile(join(f.root, "CLAUDE.md"), "utf8");
  expect(agents).toContain("- `api/` is withso/api, on branch `zeros/app` (based on `main`).");
  expect(agents).toContain("- `web/` is withso/web, on branch `zeros/app` (based on `main`). Read `web/CLAUDE.md` before working in it.");
  expect(claude).toContain("@web/CLAUDE.md");
  await writeFile(join(f.root, "AGENTS.md"), "mine\n");
  const { writeWorkspaceInstructions } = await import("../workspace/instructions");
  await writeWorkspaceInstructions(new WorkspaceScope(f.workspace));
  expect(await readFile(join(f.root, "AGENTS.md"), "utf8")).toBe("mine\n");
});

it("keeps every chat with the whole workspace, also one that an app puts into the first repository's folder", async () => {
  const f = await fixture({ chat: "saved" });
  const folders = async () => (await f.request("chats.list") as unknown as { result: { chats: Array<{ id: string; folder: string }> } }).result.chats
    .map(({ id, folder }) => [id, folder]).sort();
  expect(await folders()).toEqual([["saved", f.root]]);
  const chat = { id: "sent", agentId: "claude", createdAt: 1, updatedAt: 2 };
  expect(await f.request("chats.upsert", { chat: { ...chat, folder: join(f.root, "api") } })).toMatchObject({ type: "WORKSPACE_RESPONSE" });
  expect(await folders()).toEqual([["saved", f.root], ["sent", f.root]]);
  // A folder of another workspace stays refused.
  expect(await f.request("chats.upsert", { chat: { ...chat, folder: "/home/user/other" } })).toMatchObject({ type: "WORKSPACE_ERROR" });
  // An app that still takes the first repository for the root can go on with the chat.
  expect(await f.request("chats.setComposerMode", { chatId: "sent", folder: join(f.root, "api"), mode: "code", expectedRevision: 0 }))
    .toMatchObject({ type: "WORKSPACE_RESPONSE", result: { mode: "code" } });
  expect(await f.request("chats.summariesForFolder", { folder: join(f.root, "api") })).toMatchObject({ type: "WORKSPACE_RESPONSE" });
});

it("keeps each repository's scope to its own checkout and the root's to the project folder", async () => {
  const f = await fixture();
  const scope = new WorkspaceScope(f.workspace);
  expect([scope.root, scope.workspaceRoot, scope.several]).toEqual([join(f.root, "api"), f.root, true]);
  const web = scope.forRepository(scope.repositories[1]!);
  expect([web.root, web.workspace.repository, web.several]).toEqual([join(f.root, "web"), "withso/web", false]);
  expect(() => web.folder(join(f.root, "api"))).toThrow();
  const root = scope.atRoot();
  expect(root.root).toBe(f.root);
  expect(root.path("web/readme.txt")).toBe(join(f.root, "web", "readme.txt"));
  expect(root.folder(join(f.root, "web"))).toBe(join(f.root, "web"));
  // A repository folder must sit directly in the project folder, and the first must be the workspace's.
  expect(() => new WorkspaceScope({ ...f.workspace, repositories: [f.workspace.repositories[1]!, f.workspace.repositories[0]!] })).toThrow();
  expect(() => new WorkspaceScope({ ...f.workspace, repositories: [f.workspace.repositories[0]!, { ...f.workspace.repositories[1]!, checkoutPath: join(f.root, "x", "web") }] })).toThrow();
});

it("tells the broker which repository Git asks for", async () => {
  const net = await import("node:net");
  const directory = `/tmp/zeros-github-${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}`;
  await rm(directory, { recursive: true, force: true }); await mkdir(directory, { recursive: true });
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const received: unknown[] = [];
  const server = net.createServer(socket => socket.on("data", data => {
    received.push(JSON.parse(String(data)));
    socket.end(JSON.stringify({ token: "synthetic-token", expiresAt: Date.now() + 60_000 }) + "\n");
  }));
  await new Promise<void>(resolve => server.listen(join(directory, "github.sock"), resolve));
  cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())));
  const socket = join(directory, "github.sock");
  expect(await gitCredential("get", "protocol=https\nhost=github.com\npath=withso/web.git\n\n", socket)).toBe("username=x-access-token\npassword=synthetic-token\n\n");
  await gitCredential("get", "protocol=https\nhost=github.com\n\n", socket);
  await gitCredential("get", "protocol=https\nhost=github.com\npath=../../etc\n\n", socket);
  await gitCredential("get", "protocol=https\nhost=github.com\npath=../..\n\n", socket);
  expect(received).toEqual([{ kind: "token", repository: "withso/web" }, { kind: "token" }, { kind: "token" }, { kind: "token" }]);
});

it("refuses a request naming a repository that is not the workspace's own, with one repository as with several", async () => {
  const f = await fixture();
  const { root: _root, repositories: _repositories, ...one } = f.workspace;
  for (const scope of [new WorkspaceScope(one), new WorkspaceScope(f.workspace)]) {
    for (const repository of ["acme/other", "withso/docs", "withso/api/extra", 42])
      expect(() => scope.repositoryFor({ repository }), String(repository)).toThrow("another workspace");
    // GitHub compares names case-insensitively: the first's own name is the first.
    for (const repository of ["withso/api", "Withso/API"]) expect(scope.repositoryFor({ repository })).toBe(scope.several ? scope.repositories[0] : undefined);
  }
});

it("reports a later repository's setup under its own name, never as the workspace's", async () => {
  const f = await fixture({ setup: true });
  await vi.waitFor(() => expect(f.relay.reportRepositorySetup.mock.calls.map(([, status]) => (status as { state: string }).state)).toContain("succeeded"));
  expect(new Set(f.relay.reportRepositorySetup.mock.calls.map(([repository]) => repository))).toEqual(new Set(["withso/web"]));
  // The first repository has no setup here: nothing reports as the workspace's own.
  expect(f.relay.reportSetup.mock.calls.filter(([status]) => (status as { state?: string } | undefined)?.state === "succeeded")).toEqual([]);
});

it("resumes a later repository's deferred setup with its own application variables", async () => {
  const f = await fixture({ unborn: true, rerun: true });
  await expect.poll(() => f.relay.reportRepositorySetup.mock.calls).toContainEqual(["withso/web", expect.objectContaining({ state: "succeeded" })]);
  expect(f.setupRunner.mock.calls).toHaveLength(0);

  const web = join(f.root, "web");
  await writeFile(join(web, "readme.txt"), "first source\n");
  await exec("git", ["add", "readme.txt"], { cwd: web });
  await exec("git", ["commit", "-qm", "First commit"], { cwd: web });
  await exec("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: web });
  expect(await f.request("git.rebase", { repository: "withso/web", ontoBranch: "origin/main" })).toMatchObject({ result: { conflicts: [] } });

  await expect.poll(() => f.setupRunner.mock.calls.map(([, , { cwd, env }]) => [cwd, env.WEB_ONLY])).toEqual([[web, "yes"]]);
  await f.worker["repositories"].get("withso/web")!.setup!.done();
  await expect.poll(() => f.relay.reportRepositorySetup.mock.calls.at(-1)?.[1]).toMatchObject({ state: "succeeded" });
  const { startedAt } = f.relay.reportRepositorySetup.mock.calls.at(-1)![1] as { startedAt: number };
  const reply = await f.request("workspace.rerunSetup", { repository: "withso/web", expectedStartedAt: startedAt });
  expect(reply, reply.type === "WORKSPACE_ERROR" ? reply.code : undefined).toMatchObject({ type: "WORKSPACE_RESPONSE" });
  await expect.poll(() => f.setupRunner.mock.calls.length).toBe(2);
});

it("seeds a later repository's own environment into its own checkout, reported under its name", async () => {
  const f = await fixture({ environment: true });
  const report = f.relay.reportRepositoryEnvironment!;
  await vi.waitFor(() => expect(report).toHaveBeenCalled());
  expect(report.mock.calls.map(call => call.slice(0, 2))).toEqual([["withso/web", { versionId: "88888888-8888-4888-8888-888888888888", sequence: 1, state: "ready" }]]);
  expect(await readFile(join(f.root, "web", ".env.local"), "utf8")).toBe("WEB_VALUE=synthetic-web\n");
  await expect(readFile(join(f.root, "api", ".env.local"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("rereads every repository's GitHub state after a gh mutation, not only the first's", async () => {
  const { WorkspaceService } = await import("../workspace/service");
  const changed = vi.spyOn(WorkspaceService.prototype, "githubChanged");
  const f = await fixture();
  const socket = (f.prepareCheckout.mock.calls[0] as unknown as [unknown, NodeJS.ProcessEnv])[1].GH_ZEROS_BROKER_SOCKET!;
  const { brokerRequest } = await import("../credentials/broker");
  await brokerRequest(socket, "changed");
  await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(2));
  changed.mockRestore();
});

it("asks for a planned submodule's own token by name, and brings a new checkout's submodules before its setup, a restored one's only if missing", async () => {
  const directory = await mkdtemp(join(tmpdir(), "worker-submodules-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const checkout = join(directory, "app");
  await mkdir(checkout);
  const submodules = [{ position: 0, path: "vendor/lib", repository: "acme/lib", commit: "a".repeat(40), gitDir: `modules/${"b".repeat(64)}` }];
  const fetching = vi.mocked(fetchPlannedSubmodules);
  fetching.mockClear();
  const run = async (createdBranch: boolean) => {
    const relay = new FakeRelay(), log = vi.fn(), state = await mkdtemp(join(directory, "state-"));
    const prepareCheckout = vi.fn(async () => ({ createdBranch }));
    const worker = new CloudWorker({ directory: state, homeDirectory: directory, transport: relay, prepareCheckout, cloneCheckout: vi.fn(async () => false),
      setupRunner: vi.fn(async () => 0), drivers: {}, workspaceServices: { watch: false }, log,
      // GitHub answers /user with 403 for an installation token (only a 401 means a dead token).
      githubFetch: vi.fn(async () => new Response(null, { status: 403 })) });
    cleanups.push(() => worker.dispose());
    worker.start();
    await relay.receive({ ...config, agents: {}, githubUserTokens: 1, workspace: { ...config.workspace, checkoutPath: checkout, submodules } });
    return { relay, log, prepareCheckout };
  };
  // A new checkout: the planned submodule is attempted (here its folder is missing, so it is skipped, named by count only).
  const fresh = await run(true);
  await vi.waitFor(() => expect(fresh.log).toHaveBeenCalledWith("[submodules] repository 0: 0 fetched, 1 skipped"));
  const { brokerRequest } = await import("../credentials/broker");
  const socket = (fresh.prepareCheckout.mock.calls[0] as unknown as [unknown, NodeJS.ProcessEnv])[1].GH_ZEROS_BROKER_SOCKET!;
  const asked = (repository?: string) => {
    const pending = brokerRequest(socket, "token", undefined, repository);
    pending.catch(() => {});
    return pending;
  };
  const tokenRequests = () => fresh.relay.frames.filter(frame => frame.t === "request" && frame.kind === "github-token") as { id: string; repository?: string }[];
  const planned = asked("acme/lib");
  await vi.waitFor(() => expect(tokenRequests()).toHaveLength(1));
  expect(tokenRequests()[0]).toMatchObject({ purpose: "git", repository: "acme/lib" });
  await fresh.relay.receive({ t: "reply", id: tokenRequests()[0]!.id, token: "synthetic-read-only", expiresAt: Date.now() + 120_000 });
  expect(await planned).toMatchObject({ token: "synthetic-read-only" });
  // Any other repository Git names gets no token of its own: the workspace's, as before.
  void asked("acme/unplanned");
  await vi.waitFor(() => expect(tokenRequests()).toHaveLength(2));
  expect(tokenRequests()[1]).not.toHaveProperty("repository");
  expect(fetching.mock.calls[0]!.slice(0, 2)).toEqual([checkout, submodules]);
  expect(fetching.mock.calls[0]![3]).toBeUndefined();
  // Its branch already there (a restore, which leaves each gitlink's folder empty): only a submodule still missing is
  // fetched, any that exists is left as it is. Here its folder is absent, so it is kept, and no line is written.
  const resumed = await run(false);
  await vi.waitFor(() => expect(fetching).toHaveBeenCalledTimes(2));
  expect(fetching.mock.calls[1]!.slice(0, 2)).toEqual([checkout, submodules]);
  expect(fetching.mock.calls[1]![3]).toEqual({ onlyMissing: true });
  expect(await fetching.mock.results[1]!.value).toEqual([{ path: "vendor/lib", fetched: false, kept: true }]);
  expect(resumed.log.mock.calls.filter(([line]) => String(line).startsWith("[submodules]"))).toEqual([]);
});

it("reads and conditionally replaces only a registered frame in the exact repository without relaying its content", async () => {
  const { root, workspace, relay } = await fixture();
  const design = (request: Parameters<NonNullable<typeof relay.design>>[0], live: () => boolean) =>
    relay.design!(request, live, new AbortController().signal);
  const path = join(root, "web", "Design");
  await mkdir(join(path, "meta"), { recursive: true });
  await mkdir(join(path, "page"));
  await writeFile(join(path, "meta/design.toml"), 'format = "zeros-design"\nversion = 3\nid = "design_test"\ncanvas = "canvas.json"\n');
  await writeFile(join(path, "meta/canvas.json"), JSON.stringify({ version: 2,
    pages: [{ id: "page", folder: "page", title: "Page", frames: ["home"] }],
    frames: { home: { kind: "html", source: "page/home.html", title: "Home", x: 0, y: 0, width: 375, height: 812 } } }));
  await writeFile(join(path, "page/home.html"), "original");
  const params = { workspaceId: workspace.id, repository: "withso/web", directory: "Design", directoryId: "design_test", frameId: "home" };
  const read = { type: "WORKSPACE_REQUEST", op: "design.source.read", id: CLIENT_A, params } as const;
  const live = () => true;
  const original = await design(read, live);
  if (!("source" in original)) throw new Error("Wrong response.");
  expect(original.source).toBe("original");
  for (const invalid of [{ workspaceId: CLIENT_A }, { repository: "other/web" }, { repository: "withso/api" },
    { directoryId: "other" }, { frameId: "__proto__" }]) {
    await expect(design({ ...read, params: { ...params, ...invalid } }, live)).rejects.toThrow();
  }
  const write = { ...read, op: "design.source.write", params: { ...params, expectedRevision: original.revision, source: "private-content" } } as const;
  await expect(design(write, () => false)).rejects.toThrow();
  const results = await Promise.allSettled([design(write, live), design({ ...write, params: { ...write.params, source: "stale" } }, live)]);
  expect(results.map(result => result.status)).toEqual(["fulfilled", "rejected"]);
  expect(await readFile(join(path, "page/home.html"), "utf8")).toBe("private-content");
  expect(JSON.stringify(relay.frames)).not.toContain("private-content");
  await writeFile(join(path, "page/home.html"), '<main><p data-oid="heading">Original</p></main>');
  const catalog = await design({ ...read, op: "design.preview.catalog", params: {
    workspaceId: params.workspaceId, repository: params.repository, canvas: true, layers: true,
  } }, live);
  if (!("directories" in catalog && catalog.layers)) throw new Error("Missing layer capability.");
  const target = { ...params, revision: catalog.directories[0]!.revision };
  const doc = await design({ ...read, op: "design.layers.read", params: target }, live);
  if (!("layers" in doc && Array.isArray(doc.layers) && "revision" in doc)) throw new Error("Missing layers.");
  const edit = { ...read, op: "design.layers.apply", params: { ...target,
    expectedRevision: doc.revision, nodeId: "heading", patch: { text: "Direct edit" } } } as const;
  await design(edit, live);
  await expect(design(edit, live)).rejects.toThrow();
  expect(await readFile(join(path, "page/home.html"), "utf8")).toContain(">Direct edit</p>");
  expect(JSON.stringify(relay.frames)).not.toContain("Direct edit");
  await rename(join(path, "page/home.html"), join(root, "web", "private.html"));
  await symlink("../../private.html", join(path, "page/home.html"));
  await expect(design(read, live)).rejects.toThrow();
});

it.each([false, true])("routes a deliberate setup rerun only to the named repository (opted in=%s)", async rerun => {
  const f = await fixture({ setup: true, rerun });
  const reports = () => f.relay.reportRepositorySetup.mock.calls.map(([, status]) => status as { state: string; startedAt: number });
  await expect.poll(() => reports().at(-1)?.state).toBe("succeeded");
  const expectedStartedAt = reports().at(-1)!.startedAt;
  const send = (params: object) => f.request("workspace.rerunSetup", { ...params });
  expect(await send({ expectedStartedAt })).toMatchObject({ type: "WORKSPACE_ERROR" });
  expect(await send({ repository: "other/repo", expectedStartedAt })).toMatchObject({ type: "WORKSPACE_ERROR" });
  expect(await send({ repository: "withso/web" })).toMatchObject({ type: "WORKSPACE_ERROR" });
  const params = { repository: "withso/web", expectedStartedAt };
  const reply = await send(params);
  if (!rerun) {
    expect(reply.type).toBe("WORKSPACE_ERROR");
    expect(f.setupRunner).toHaveBeenCalledTimes(1);
    return;
  }
  expect(reply).toMatchObject({ type: "WORKSPACE_RESPONSE", result: { startedAt: expect.any(Number) } });
  const startedAt = (reply as { result: { startedAt: number } }).result.startedAt;
  expect(startedAt).toBeGreaterThan(expectedStartedAt);
  await expect.poll(() => reports().slice(-2)).toMatchObject([{ state: "running", startedAt }, { state: "succeeded", startedAt }]);
  expect(await send(params)).toMatchObject({ result: { startedAt } });
  expect(f.setupRunner.mock.calls.map(call => call[2].cwd)).toEqual([join(f.root, "web"), join(f.root, "web")]);
  expect(f.relay.reportSetup).not.toHaveBeenCalled();
});

it("refuses a setup rerun while that repository still has a Run action", async () => {
  const f = await fixture({ setup: true, rerun: true });
  const report = () => f.relay.reportRepositorySetup.mock.calls.at(-1)?.[1] as { state: string; startedAt: number } | undefined;
  await expect.poll(() => report()?.state).toBe("succeeded");
  await f.worker["repositories"].get("withso/web")!.setup!.done();
  await f.worker["terminals"]!.startRun(join(f.root, "web"), { id: "dev", name: "Dev", command: "exec sleep 60" });
  expect(f.worker.runtimeCensus.terminals).toBe(true);
  const params = { repository: "withso/web", expectedStartedAt: report()!.startedAt };
  expect(await f.request("workspace.rerunSetup", params)).toMatchObject({ type: "WORKSPACE_ERROR", code: "SETUP_BUSY",
    message: expect.stringContaining("Stop this repository's Run action") });
  expect(f.setupRunner).toHaveBeenCalledTimes(1);
});

function heldSetup() {
  let release!: () => void;
  const result = new Promise<number>(resolve => { release = () => resolve(0); });
  return { result, release };
}

it("continues startup at the third repository during a manual rerun of the second", async () => {
  const first = heldSetup(), manual = heldSetup();
  try {
    const f = await fixture({ savedWeb: "succeeded", rerun: true, startup: async (_, __, { cwd }) =>
      cwd.endsWith("/api") ? first.result : cwd.endsWith("/web") ? manual.result : 0 });
    const calls = () => f.setupRunner.mock.calls.map(([, , { cwd }]) => cwd);
    await expect.poll(calls).toEqual([join(f.root, "api")]);
    expect(await f.request("workspace.rerunSetup", { repository: "withso/web", expectedStartedAt: 1000 }))
      .toMatchObject({ type: "WORKSPACE_RESPONSE" });
    await expect.poll(calls).toHaveLength(2);
    first.release();
    await expect.poll(calls).toEqual(["api", "web", "docs"].map(name => join(f.root, name)));
  } finally { first.release(); manual.release(); }
});

it("blocks both runtime and recovery handoffs during a secondary setup rerun", async () => {
  let now = 0;
  const f = await fixture({ savedWeb: "succeeded", rerun: true, runtimeClock: () => now });
  const manual = heldSetup();
  try {
    f.setupRunner.mockImplementationOnce(() => manual.result);
    expect(await f.request("workspace.rerunSetup", { repository: "withso/web", expectedStartedAt: 1000 }))
      .toMatchObject({ type: "WORKSPACE_RESPONSE" });
    await expect.poll(() => f.setupRunner.mock.calls.length).toBe(1);
    await f.relay.receive({ t: "close", clientId: CLIENT_A });
    const tickets = () => (["runtime", "recovery"] as const).map(scope => f.worker["runtimeGate"].ticket(scope));
    await expect.poll(() => Object.entries(f.worker.runtimeCensus).filter(([key, busy]) => key !== "setup" && busy !== false)).toEqual([]);
    tickets();
    now += 31_000;
    expect(tickets()).toEqual([null, null]);
    expect(f.worker.runtimeCensus.setup).toBe(true);
    manual.release();
    await expect.poll(() => f.worker.runtimeCensus.setup).toBe(false);
    tickets();
    now += 31_000;
    expect(tickets()).toEqual([expect.any(Object), expect.any(Object)]);
  } finally { manual.release(); }
});

it("reports an interrupted secondary rerun on first configuration and retains its receipt", async () => {
  const f = await fixture({ savedWeb: "running", rerun: true });
  await expect.poll(() => f.relay.reportRepositorySetup.mock.calls)
    .toContainEqual(["withso/web", { state: "interrupted", startedAt: 1000 }]);
  expect(await f.request("workspace.rerunSetup", { repository: "withso/web", expectedStartedAt: 500 }))
    .toMatchObject({ result: { startedAt: 1000 } });
  expect(f.setupRunner).not.toHaveBeenCalled();
});

it("answers a direct read only from the repository it names, and leaves a file or Git read that names none to the relay", async () => {
  const f = await fixture();
  await writeFile(join(f.root, "api", "secret.txt"), "api only\n");
  await symlink(join(f.root, "api", "secret.txt"), join(f.root, "web", "link.txt"));
  await mkdir(join(f.root, ".context"));
  await writeFile(join(f.root, ".context", "note.md"), "note\n");
  await f.relay.receive({ t: "open", clientId: CLIENT_B, reader: true });
  const direct = async (op: string, params: Record<string, unknown>) => {
    const frame = browserFrame("WORKSPACE_REQUEST", { op, params });
    await f.relay.request(CLIENT_B, frame);
    return f.relay.response(frame.id) as Extract<BridgeMessage, { type: "WORKSPACE_RESPONSE" | "WORKSPACE_ERROR" }>;
  };
  // Every answer is the relay's own, refusals included.
  const both = async (op: string, params: Record<string, unknown>) => {
    const answer = ({ type, ...reply }: BridgeMessage) => ({ type, result: "result" in reply ? reply.result : undefined, code: "code" in reply ? reply.code : undefined });
    const own = answer(await direct(op, params));
    expect(own).toEqual(answer(await f.request(op, params)));
    return own;
  };
  for (const name of ["api", "web"]) {
    const repository = `withso/${name}`;
    expect(await both("file.read", { repository, path: "readme.txt" })).toMatchObject({ type: "WORKSPACE_RESPONSE", result: { content: `${name}\n` } });
    expect(await both("git.status", { repository })).toMatchObject({ type: "WORKSPACE_RESPONSE" });
    expect(await both("file.tree", { repository })).toMatchObject({ type: "WORKSPACE_RESPONSE" });
  }
  // By its folder, as a branch list names it; and the project folder's own notes.
  expect(await both("git.branches", { repoRoot: join(f.root, "web") })).toMatchObject({ type: "WORKSPACE_RESPONSE" });
  expect(await both("file.read", { project: true, path: ".context/note.md" })).toMatchObject({ type: "WORKSPACE_RESPONSE", result: { content: "note\n" } });
  for (const params of [{ path: "../api/secret.txt" }, { path: join(f.root, "api", "secret.txt") }, { path: "link.txt" }, { path: ".git/config" }]) {
    const reply = await both("file.read", { repository: "withso/web", ...params });
    expect(JSON.stringify(reply), params.path).not.toContain("api only");
    expect(reply.result, params.path).not.toMatchObject({ content: expect.any(String) });
  }
  // No repository of this workspace (a name it never had, or a newer one), and another workspace.
  for (const params of [{ repository: "elsewhere/web" }, { repository: "withso/web-renamed" }, { repository: 1 },
    { repository: "withso/web", workspaceId: "99999999-9999-4999-8999-999999999999" }])
    expect(await both("git.status", params)).toMatchObject({ type: "WORKSPACE_ERROR", code: "WORKSPACE_NOT_FOUND" });
  for (const [op, params] of [["file.read", { path: "readme.txt" }], ["file.search", { workspaceId: config.workspace.id, query: "api", searcher: "window" }], ["fs.listDir", { path: "." }],
    ["git.status", {}], ["git.status", { cwd: f.root }]] as const)
    expect(await direct(op, params), op).toMatchObject({ type: "WORKSPACE_ERROR", code: "DIRECT_READ_REFUSED", op });
});

it("answers a direct read that names no repository when the workspace has one", async () => {
  const f = await fixture({ single: true });
  await f.relay.receive({ t: "open", clientId: CLIENT_B, reader: true });
  const frame = browserFrame("WORKSPACE_REQUEST", { op: "file.read", params: { path: "readme.txt" } });
  await f.relay.request(CLIENT_B, frame);
  expect(f.relay.response(frame.id)).toMatchObject({ type: "WORKSPACE_RESPONSE", result: { content: "api\n" } });
});

it("checks both preview commits in the named repository only", async () => {
  const { request, root } = await fixture();
  const sha = (await exec("git", ["rev-parse", "HEAD"], { cwd: join(root, "web"), env: workerChildEnvironment() })).stdout.trim();
  const preview = (repository: string) => request("git.mergePreview", { repository, baseSha: sha, headSha: sha });
  expect(await preview("withso/web")).toMatchObject({ result: { state: "clean", files: [] } });
  expect(await preview("withso/api")).toMatchObject({ result: { state: "unknown" } });
  expect(await preview("elsewhere/web")).toMatchObject({ type: "WORKSPACE_ERROR" });
});

it.each([false, true])("offers file sizes only on a negotiated listing for the selected repository (sizes=%s)", async sizes => {
  const f = await fixture({ sizes });
  await writeFile(join(f.root, "web", "readme.txt"), "web content");
  for (const [repository, size] of [["withso/api", 4], ["withso/web", 11]] as const) {
    const response = await f.request("file.tree", { repository, query: "readme.txt", limit: 1, includeSizes: true });
    expect(response.type === "WORKSPACE_RESPONSE" && response.result).toEqual({ files: ["readme.txt"], ...(sizes ? { sizes: [size] } : {}) });
  }
});
