// The app's own direct reads (main's socket and the renderer's choice) against the real worker, in a workspace of two
// repositories: a read that names its repository goes direct, one that names none is answered over the relay.
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

const runtime = vi.hoisted(() => ({ invoke: vi.fn<(command: string, args: never) => Promise<unknown>>() }));
vi.mock("../../runtime", () => ({
  isElectron: () => true, nativeInvoke: (command: string, args: never) => runtime.invoke(command, args), nativeListen: async () => () => {},
}));

import type { BridgeMessage } from "@zeros/protocol/messages";
import { resetDirectReadsForTests, routeCloudRead } from "../direct-reads";
import { CloudWorker } from "../../../../../../cloud-worker/src/worker";
import { CLIENT_A, CLIENT_B, FakeRelay, browserFrame, config } from "../../../../../../cloud-worker/src/__tests__/worker-fixtures";
import { DirectReads, type ReadSocket } from "../../../../../electron/cloud-reads/direct";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { resetDirectReadsForTests(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** The worker's side of a read socket: one reader client, its frames as the socket carries them. */
class WorkerSocket implements ReadSocket {
  readyState = 1;
  private readonly listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  constructor(private readonly relay: FakeRelay) { queueMicrotask(() => void this.open()); }
  on(event: string, listener: (...args: never[]) => void) { this.listeners.set(event, [...this.listeners.get(event) ?? [], listener as never]); return this; }
  private emit(event: string, ...args: unknown[]) { for (const listener of this.listeners.get(event) ?? []) listener(...args); }
  private async open() {
    this.emit("open");
    await this.relay.receive({ t: "open", clientId: CLIENT_B, reader: true });
    this.deliver(frame => frame.type === "ENGINE_READY");
  }
  private deliver(wanted: (frame: BridgeMessage) => boolean) {
    for (const { clientId, frame } of this.relay.bridge()) if (clientId === CLIENT_B && wanted(frame)) this.emit("message", JSON.stringify(frame), false);
  }
  send(data: string) {
    const frame = JSON.parse(data) as BridgeMessage & { id: string };
    void this.relay.request(CLIENT_B, frame).then(() => this.deliver(reply => "requestId" in reply && reply.requestId === frame.id));
  }
  close() { this.readyState = 3; }
  terminate() { this.readyState = 3; }
  ping() {}
}

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "cloud-reads-several-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, "app");
  for (const name of ["api", "web"]) {
    const checkout = join(root, name);
    await mkdir(checkout, { recursive: true });
    await writeFile(join(checkout, "readme.txt"), `${name}\n`);
    for (const args of [["init", "-q", "--initial-branch=main"], ["add", "."], ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "initial"]])
      execFileSync("git", args, { cwd: checkout });
  }
  const relay = new FakeRelay();
  const worker = new CloudWorker({ directory: join(directory, "state"), homeDirectory: directory, transport: relay, prepareCheckout: async () => {}, drivers: {}, workspaceServices: { watch: false } });
  cleanups.push(() => worker.dispose());
  worker.start();
  const repositories = [["api", "42"], ["web", "43"]].map(([name, repositoryId]) => ({ repository: `example/${name}`, checkoutPath: join(root, name!), branch: "main", baseBranch: "main",
    github: { repositoryId: repositoryId!, repository: `example/${name}`, previousRepositories: [] } }));
  const configure = (loginRevision: string, names = {}) => relay.receive({ ...config, loginRevision, agents: {}, workspace: { ...config.workspace, ...repositories[0]!, root, repositories, ...names } });
  await configure("0");
  await relay.receive({ t: "open", clientId: CLIENT_A });
  const ready = relay.bridge("ENGINE_READY").find(({ clientId }) => clientId === CLIENT_A)!.frame as { instanceId: string };
  const reads = new DirectReads({
    grant: async () => ({ url: "https://worker.example.test/", portAuth: "synthetic-port-auth-0123456789", grant: "synthetic.grant", expiresAt: new Date(Date.now() + 60_000).toISOString() }),
    dial: () => new WorkerSocket(relay), closed: () => {}, log: () => {},
  });
  runtime.invoke.mockImplementation(async (command, args) => command === "cloud_read_dial" ? reads.dial(args)
    : command === "cloud_read_request" ? reads.request(args) : undefined);
  const relayed = vi.fn(async (native: Record<string, unknown>) => {
    const frame = browserFrame("WORKSPACE_REQUEST", native);
    await relay.request(CLIENT_A, frame);
    return relay.response(frame.id)!;
  });
  const read = async (op: string, params: Record<string, unknown>) => {
    relayed.mockClear();
    const reply = await routeCloudRead({ workspaceId: config.workspace.id, native: { type: "WORKSPACE_REQUEST", op, params }, options: 5000,
      relayInstanceId: ready.instanceId, dialRevision: "1", relay: () => relayed({ op, params }) });
    return { reply, by: relayed.mock.calls.length ? "relay" : "direct" };
  };
  return { read, configure };
}

it("reads each named repository directly, and falls back to the relay without an error when none is named", async () => {
  const f = await fixture();
  // The first read opens the socket and goes over the relay.
  await expect.poll(async () => (await f.read("git.status", { repository: "example/web" })).by).toBe("direct");
  for (const name of ["api", "web"])
    expect(await f.read("file.read", { repository: `example/${name}`, path: "readme.txt" }))
      .toMatchObject({ by: "direct", reply: { type: "WORKSPACE_RESPONSE", result: { content: `${name}\n` } } });
  for (const [op, params] of [["file.read", { path: "readme.txt" }], ["file.search", { workspaceId: config.workspace.id, query: "api", searcher: "window" }], ["git.status", {}]] as const)
    expect(await f.read(op, params), op).toMatchObject({ by: "relay", reply: { type: "WORKSPACE_RESPONSE" } });
  // A refusal ends nothing: the socket still answers.
  expect((await f.read("file.read", { repository: "example/web", path: "readme.txt" })).by).toBe("direct");
});

it("reads a repository renamed on GitHub under the name the app now shows, directly and over the relay", async () => {
  const f = await fixture(), renamed = { repository: "example/site", path: "readme.txt" };
  await expect.poll(async () => (await f.read("git.status", { repository: "example/web" })).by).toBe("direct");
  await f.configure("1", { repositoryNames: [{ repositoryId: "43", names: ["example/site", "example/web"] }] });
  const answer = { type: "WORKSPACE_RESPONSE", result: { content: "web\n" } };
  expect(await f.read("file.read", renamed)).toMatchObject({ by: "direct", reply: answer });
  resetDirectReadsForTests();
  expect(await f.read("file.read", renamed)).toMatchObject({ by: "relay", reply: answer });
});
