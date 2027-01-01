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
import { WorkspaceScope } from "../workspace/scope";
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

async function start(repositoryNames?: Names, whilePreparing?: (broker: string, repository: string) => void) {
  const directory = await mkdtemp(join(tmpdir(), "worker-repository-names-")), root = join(directory, "app");
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  for (const name of ["api", "web"]) {
    await mkdir(join(root, name), { recursive: true });
    await writeFile(join(root, name, "readme.txt"), `${name}\n`);
    for (const args of [["init", "-q", "--initial-branch=main"], ["add", "."], ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "initial"]])
      await exec("git", args, { cwd: join(root, name), env: workerChildEnvironment() });
  }
  const reportGithubPullRequest = vi.fn(async (_value: unknown) => "delivered" as const), reportGithubCheckout = vi.fn(async (_value: unknown) => {});
  const relay = Object.assign(new FakeRelay(), { reportGithubPullRequest, reportGithubCheckout }), drivers: FakeDriver[] = [];
  let broker = "";
  const worker = new CloudWorker({ directory: join(directory, "state"), homeDirectory: directory, transport: relay, workspaceServices: { watch: false },
    githubFetch: async () => new Response(null, { status: 200 }),
    prepareCheckout: async (workspace, environment) => { broker = environment.GH_ZEROS_BROKER_SOCKET!; whilePreparing?.(broker, workspace.repository); },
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
  return { root, relay, worker, drivers, configure, reportGithubPullRequest, tokenRequests, broker: () => broker,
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
