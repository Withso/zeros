// repository-names-v1: a repository renamed on GitHub while its workspace of several runs keeps answering, known by its
// number, and a name that is another repository's now opens nothing and gets no token.
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CloudV2ControlFrameSchema } from "@zeros/protocol/cloud-v2-relay";
import type { BridgeMessage } from "@zeros/protocol/messages";
import { brokerRequest } from "../credentials/client";
import { workerChildEnvironment } from "../drivers/shared/agent-environment";
import { CloudWorker } from "../worker";
import { commandRunner } from "../workspace/commands";
import { WorkspaceScope } from "../workspace/scope";
import { WorkspaceService } from "../workspace/service";
import { CLIENT_A, CLIENT_B, FakeDriver, FakeRelay, WORKSPACE_ID, WORKSPACE_KEY, browserFrame, config } from "./worker-fixtures";

const exec = promisify(execFile);
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

type Names = NonNullable<typeof config.workspace.repositoryNames>;
const workspaceIn = (root: string, repositoryNames?: Names): typeof config.workspace => {
  const repository = (name: string, repositoryId: string) => ({ repository: `withso/${name}`, checkoutPath: join(root, name), branch: "main", baseBranch: "main",
    github: { repositoryId, repository: `withso/${name}`, previousRepositories: [`withso/${name}`] } });
  const repositories = [repository("api", "42"), repository("web", "43")];
  return { ...config.workspace, ...repositories[0]!, root, repositories, ...(repositoryNames ? { repositoryNames } : {}) };
};
const WEB_RENAMED: Names = [{ repositoryId: "43", names: ["withso/site", "withso/web"] }];
const WEB_NAME_TAKEN: Names = [{ repositoryId: "43", names: ["withso/site"] }];

describe("the names of a workspace's repositories", () => {
  const named = (names: Names | undefined, name: string) => new WorkspaceScope(workspaceIn("/fixture/app", names)).named(name)?.repository;
  it("finds a repository by its name now, then by an earlier one it still has", () => {
    for (const name of ["withso/site", "Withso/Site", "withso/web"]) expect(named(WEB_RENAMED, name), name).toBe("withso/web");
    expect(named(WEB_RENAMED, "withso/api")).toBe("withso/api");
    expect(named(WEB_NAME_TAKEN, "withso/web")).toBeUndefined();
  });
  it("gives a name to the repository called so now, not to the one called so earlier, and to none when it could be two", () => {
    const traded: Names = [{ repositoryId: "42", names: ["withso/web", "withso/api"] }, { repositoryId: "43", names: ["withso/site", "withso/web"] }];
    expect(named(traded, "withso/web")).toBe("withso/api");
    expect(named([{ repositoryId: "42", names: ["withso/web"] }], "withso/web")).toBeUndefined();
    expect(named([{ repositoryId: "42", names: ["withso/a", "withso/old"] }, { repositoryId: "43", names: ["withso/b", "withso/old"] }], "withso/old")).toBeUndefined();
  });
  it("takes a name only for a number the workspace holds", () => {
    expect(named([{ repositoryId: "99", names: ["withso/other"] }], "withso/other")).toBeUndefined();
    expect(named([{ repositoryId: "99", names: ["withso/other"] }], "withso/web")).toBe("withso/web");
  });
  it("is as before for a control plane that sends none, also after one that did", () => {
    const scope = new WorkspaceScope(workspaceIn("/fixture/app", WEB_NAME_TAKEN));
    expect([scope.lostName("withso/web"), scope.lostName("withso/site"), scope.lostName("acme/other")]).toEqual([true, false, false]);
    scope.rename(undefined);
    expect(scope.named("withso/web")?.repository).toBe("withso/web");
    expect([scope.lostName("withso/web"), scope.lostName("withso/site")]).toEqual([false, false]);
  });
});

/** `again`: the directory of an earlier start, as the same machine finds it when it wakes. */
async function start(repositoryNames?: Names, whilePreparing?: (broker: string, repository: string, checkout: string) => unknown, again?: string) {
  const directory = again ?? await mkdtemp(join(tmpdir(), "worker-repository-names-")), root = join(directory, "app");
  if (!again) cleanups.push(() => rm(directory, { recursive: true, force: true }));
  if (!again) for (const name of ["api", "web"]) {
    await mkdir(join(root, name), { recursive: true });
    await writeFile(join(root, name, "readme.txt"), `${name}\n`);
    for (const args of [["init", "-q", "--initial-branch=main"], ["remote", "add", "origin", `https://github.com/withso/${name}.git`], ["add", "."], ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "initial"]])
      await exec("git", args, { cwd: join(root, name), env: workerChildEnvironment() });
  }
  const reportGithubPullRequest = vi.fn(async (_value: unknown) => "delivered" as const), reportGithubCheckout = vi.fn(async (_value: unknown) => {});
  const relay = Object.assign(new FakeRelay(), { reportGithubPullRequest, reportGithubCheckout }), drivers: FakeDriver[] = [];
  let broker = "";
  const cloneCheckout = vi.fn(async (_workspace: unknown, _repository: string) => false);
  const worker = new CloudWorker({ cloneCheckout, directory: join(directory, "state"), homeDirectory: directory, transport: relay, workspaceServices: { watch: false },
    githubFetch: async () => new Response(null, { status: 200 }),
    prepareCheckout: async (workspace, environment) => { broker = environment.GH_ZEROS_BROKER_SOCKET!; await whilePreparing?.(broker, workspace.repository, workspace.checkoutPath); },
    drivers: { codex: () => { const driver = new FakeDriver(); drivers.push(driver); return driver; } } });
  cleanups.push(() => worker.dispose());
  worker.start();
  const configure = async (names: Names | undefined, loginRevision: string) => {
    await relay.receive(CloudV2ControlFrameSchema.parse({ ...config, loginRevision, githubPullRequests: 1, workspace: workspaceIn(root, names) }));
  };
  await configure(repositoryNames, "0");
  await relay.receive({ t: "open", clientId: CLIENT_A });
  await relay.receive({ t: "open", clientId: CLIENT_B, reader: true });
  const tokenRequests = () => relay.frames.filter(frame => frame.t === "request" && frame.kind === "github-token") as { id: string; repository?: string }[];
  const git = async (name: string, ...args: string[]) => (await exec("git", args, { cwd: join(root, name), env: workerChildEnvironment() })).stdout.trim();
  return { directory, root, relay, worker, drivers, configure, cloneCheckout, git,
    addresses: () => Promise.all(["api", "web"].map(name => git(name, "remote", "get-url", "origin"))), reportGithubPullRequest, tokenRequests, broker: () => broker,
    ask: async (clientId: string, op: string, params: Record<string, unknown>) => {
      const frame = browserFrame("WORKSPACE_REQUEST", { op, params });
      await relay.request(clientId, frame);
      return relay.response(frame.id) as Extract<BridgeMessage, { type: "WORKSPACE_RESPONSE" | "WORKSPACE_ERROR" }>;
    } };
}
const reads = (content: string) => ({ type: "WORKSPACE_RESPONSE", result: { content } });

it("learns a new name while it runs, and answers the relay and a direct read the same", async () => {
  const f = await start();
  const both = async (repository: string) => Promise.all([CLIENT_A, CLIENT_B].map(client => f.ask(client, "file.read", { repository, path: "readme.txt" })));
  for (const reply of await both("withso/site")) expect(reply).toMatchObject({ type: "WORKSPACE_ERROR" });
  await f.configure(WEB_RENAMED, "1");
  for (const name of ["withso/site", "withso/web"]) for (const reply of await both(name)) expect(reply, name).toMatchObject(reads("web\n"));
  await f.configure(WEB_NAME_TAKEN, "2");
  for (const reply of await both("withso/site")) expect(reply).toMatchObject(reads("web\n"));
  for (const reply of await both("withso/web")) expect(reply).toMatchObject({ type: "WORKSPACE_ERROR" });
});

it("asks for the same repository's token under each of its names, and for none under a name that is another's now", async () => {
  const f = await start(WEB_RENAMED);
  const ask = async (repository: string, count: number) => {
    const token = brokerRequest(f.broker(), "token", undefined, repository);
    await vi.waitFor(() => expect(f.tokenRequests()).toHaveLength(count));
    const request = f.tokenRequests().at(-1)!;
    await f.relay.receive({ t: "reply", id: request.id, token: "synthetic-token", expiresAt: Date.now() + 120_000 });
    await token;
    return request.repository;
  };
  expect(await ask("withso/site", 1)).toBe("withso/web");
  // The same repository under its old name: the token it already has.
  expect(await brokerRequest(f.broker(), "token", undefined, "withso/web")).toMatchObject({ token: "synthetic-token" });
  await f.configure(WEB_NAME_TAKEN, "1");
  await expect(brokerRequest(f.broker(), "token", undefined, "withso/web")).rejects.toThrow("cannot access this repository");
  expect(f.tokenRequests()).toHaveLength(1);
  expect(await ask("withso/site", 2)).toBe("withso/web");
});

it("knows the names before the first checkout asks for a token", async () => {
  const asked: Promise<unknown>[] = [];
  const f = await start(WEB_NAME_TAKEN, (broker, repository) => {
    if (repository === "withso/web") for (const name of ["withso/web", "withso/site"]) asked.push(brokerRequest(broker, "token", undefined, name).catch((error: Error) => error.message));
  });
  expect(await asked[0]).toContain("cannot access this repository");
  await vi.waitFor(() => expect(f.tokenRequests()).toHaveLength(1));
  expect(f.tokenRequests()[0]).toMatchObject({ repository: "withso/web" });
});

it("reports a pull request created under the new name for the repository the control plane stored", async () => {
  const f = await start(WEB_RENAMED);
  await brokerRequest(f.broker(), "changed", undefined, undefined, { repository: "withso/site" });
  await vi.waitFor(() => expect(f.reportGithubPullRequest.mock.calls).toEqual([[{ repository: "withso/web" }]]));
});

it("leaves a running answer alone, and opens its session again only after a name has changed", async () => {
  const f = await start();
  await f.ask(CLIENT_A, "chats.upsert", { chat: { id: "chat", folder: WORKSPACE_KEY, agentId: "codex", title: "Fixture", createdAt: 100 } });
  const opened = browserFrame("AGENT_NEW_SESSION", { agentId: "codex", chatId: "chat", cwd: WORKSPACE_KEY, workspaceId: WORKSPACE_ID });
  await f.relay.request(CLIENT_A, opened);
  const { sessionId } = (f.relay.response(opened.id) as Extract<BridgeMessage, { type: "AGENT_SESSION_CREATED" }>).session;
  const prompt = async (text: string) => {
    const frame = browserFrame("AGENT_PROMPT", { agentId: "codex", sessionId, userMessageId: text, prompt: [{ type: "text", text }] });
    await f.relay.request(CLIENT_A, frame);
    await vi.waitFor(() => expect(f.drivers.at(-1)!.prompts.at(-1)).toMatchObject([{ text }]));
    return frame.id;
  };
  const running = await prompt("first");
  await f.configure(WEB_RENAMED, "1");
  expect([f.drivers.length, f.drivers[0]!.disposed, f.drivers[0]!.interrupts]).toEqual([1, false, 0]);
  f.drivers[0]!.complete(); await f.worker.flush();
  await vi.waitFor(() => expect(f.relay.response(running)).toMatchObject({ type: "AGENT_PROMPT_COMPLETE" }));
  await prompt("second");
  expect(f.drivers).toHaveLength(2);
  f.drivers[1]!.complete(); await f.worker.flush();
  // The same configuration again, as a reconnect or the regular refresh sends it.
  await f.configure(WEB_RENAMED, "1");
  await prompt("third");
  expect([f.drivers.length, f.drivers[1]!.disposed]).toEqual([2, false]);
  f.drivers[1]!.complete(); await f.worker.flush();
});

it.skipIf(process.platform !== "linux")("leaves a running command in a terminal alone", async () => {
  const f = await start();
  const output = () => f.relay.bridge("PTY_DATA").map(({ frame }) => frame.type === "PTY_DATA" ? frame.data : "").join("");
  const type = (data: string) => f.relay.request(CLIENT_A, browserFrame("PTY_WRITE", { sessionId: "web", data }));
  await f.relay.request(CLIENT_A, browserFrame("PTY_CREATE", { sessionId: "web", cwd: join(f.root, "web") }));
  await expect.poll(() => f.relay.bridge("PTY_CREATED").length, { timeout: 8000 }).toBe(1);
  await type("printf 'wait%s\\n' ing; read -r line; printf 'heard-%s\\n' \"$line\"\r");
  await expect.poll(output, { timeout: 8000 }).toContain("waiting");
  await f.configure(WEB_RENAMED, "1");
  await type("still-here\r");
  await expect.poll(output, { timeout: 8000 }).toContain("heard-still-here");
  expect(f.relay.bridge("PTY_EXIT")).toEqual([]);
}, 20_000);

describe("the Git address of a later repository renamed on GitHub", () => {
  const github = (name: string) => `https://github.com/withso/${name}.git`;
  const web = (...names: string[]): Names => [{ repositoryId: "43", names: names.map(name => `withso/${name}`) }];

  it("follows a rename while the machine runs, and the first repository's stays the control plane's", async () => {
    const f = await start();
    await f.configure(web("site", "web"), "1");
    expect(await f.addresses()).toEqual([github("api"), github("site")]);
  });
  it("follows one learned at a start, also when another repository has the stored name by now", async () => {
    expect(await (await start(WEB_RENAMED)).addresses()).toEqual([github("api"), github("site")]);
    expect(await (await start(WEB_NAME_TAKEN)).addresses()).toEqual([github("api"), github("site")]);
  });
  it("is right before a start prepares the checkout, which may fetch", async () => {
    const seen: string[] = [];
    await start(WEB_NAME_TAKEN, async (_broker, _repository, cwd) => { seen.push((await exec("git", ["remote", "get-url", "origin"], { cwd, env: workerChildEnvironment() })).stdout.trim()); });
    expect(seen).toEqual([github("api"), github("site")]);
  });
  it("follows a second rename from the name in between, while it runs and over a stop", async () => {
    const f = await start();
    await f.configure(web("site", "web"), "1");
    await f.configure(web("page", "web"), "2");
    expect((await f.addresses())[1]).toBe(github("page"));
    await f.worker.dispose();
    // The control plane knows only the newest name and the stored one.
    const woken = await start(web("shop", "web"), undefined, f.directory);
    expect((await woken.addresses())[1]).toBe(github("shop"));
  });
  /** The repository the control plane is asked a token for, by a request under that name; the first one's names none. */
  const tokenFor = async (f: Awaited<ReturnType<typeof start>>, repository: string) => {
    const before = f.tokenRequests().length, token = brokerRequest(f.broker(), "token", undefined, repository);
    await Promise.race([token, vi.waitFor(() => expect(f.tokenRequests()).toHaveLength(before + 1))]);
    const request = f.tokenRequests().at(-1)!;
    await f.relay.receive({ t: "reply", id: request.id, token: "synthetic-token", expiresAt: Date.now() + 120_000 });
    expect(await token).toMatchObject({ token: "synthetic-token" });
    return request.repository;
  };
  it("goes back with a repository renamed back while another has a new name, and its token is given", async () => {
    const f = await start(WEB_RENAMED), core: Names = [{ repositoryId: "42", names: ["withso/core", "withso/api"] }];
    expect((await f.addresses())[1]).toBe(github("site"));
    await f.configure(core, "1");
    const address = (await f.addresses())[1]!;
    expect(await tokenFor(f, address.slice("https://github.com/".length, -".git".length))).toBe("withso/web");
    expect(address).toBe(github("web"));
    await f.configure(WEB_RENAMED, "2");
    await f.worker.dispose();
    expect((await (await start(core, undefined, f.directory)).addresses())[1]).toBe(github("web"));
  });
  it("is left where it is by a control plane that sends no names", async () => {
    const f = await start(web("site", "web"));
    await f.configure(undefined, "1");
    expect((await f.addresses())[1]).toBe(github("site"));
    // Not refused: the sign-in the first repository's token carries is the person's, and opens this one too.
    expect(await tokenFor(f, "withso/site")).toBeUndefined();
  });
  it("is left where a person put it when no names are sent", async () => {
    const f = await start(web("site", "web"));
    await f.git("web", "remote", "set-url", "origin", github("web"));
    await f.configure(undefined, "1");
    expect((await f.addresses())[1]).toBe(github("web"));
  });
  it("is the one a branch is published to, also once no names are sent", async () => {
    const f = await start();
    await f.git("web", "switch", "-q", "-c", "work");
    const pushed: string[] = [], run = commandRunner(join(f.root, "web"));
    // GitHub's part of a push, answered here.
    const service = (names?: Names) => { const scope = new WorkspaceScope(workspaceIn(f.root, names)); return WorkspaceService.open(scope.forRepository(scope.repositories[1]!), join(f.directory, "publish"), { watch: false, run: async (program, args, options) => {
      if (args[0] === "ls-remote") return { stdout: `${"0".repeat(40)}\trefs/heads/main\n`, code: 0 };
      if (args[0] === "push") { pushed.push(args[3]!); return { stdout: "", code: 0 }; }
      return run(program, args, options);
    } }); };
    for (const names of [WEB_NAME_TAKEN, undefined]) {
      const opened = await service(names);
      await opened.handle("git.prepareGithub", { branch: "work", baseBranch: "main" });
      await opened.dispose();
    }
    expect(pushed).toEqual([github("site"), github("site")]);
  });
  it("leaves a person's own address and push address alone", async () => {
    const f = await start(), fork = "git@github.com:someone/web.git";
    await f.git("web", "remote", "set-url", "--push", "origin", fork);
    await f.configure(web("site", "web"), "1");
    expect([await f.git("web", "remote", "get-url", "origin"), await f.git("web", "remote", "get-url", "--push", "origin")]).toEqual([github("site"), fork]);
    await f.git("web", "remote", "set-url", "origin", "https://git.example.test/withso/site.git");
    await f.configure(web("page", "web"), "2");
    expect(await f.git("web", "remote", "get-url", "origin")).toBe("https://git.example.test/withso/site.git");
  });
  it("clones a folder that is missing at a start by the name now, never by one another repository may have", async () => {
    const f = await start(WEB_NAME_TAKEN);
    expect(f.cloneCheckout.mock.calls.map(([, repository]) => repository)).toEqual(["withso/site"]);
  });
});
