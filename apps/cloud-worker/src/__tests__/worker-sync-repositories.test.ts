// sync-repositories-v1: a workspace of several repositories syncs each one through its own service, rooted at its own
// checkout, for exactly the repository a grant names, within one mirror's totals shared in position order.
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import type { BridgeMessage } from "@zeros/protocol/messages";
import { SyncSnapshotReplySchema, type SyncSnapshotReply } from "@zeros/protocol/workspace-sync";
import { CloudWorker } from "../worker";
import { CLIENT_A, CLIENT_B, FakeRelay, browserFrame, config } from "./worker-fixtures";
import { workerChildEnvironment } from "../drivers/shared/agent-environment";
import type { SyncLayout } from "../inbound-bridge";

// Totals small enough to cross with a few files; each repository's own limits are no larger than the totals.
vi.mock("@zeros/protocol/workspace-sync", async load => {
  const actual = await load<typeof import("@zeros/protocol/workspace-sync")>();
  return { ...actual, SYNC_LIMITS: { ...actual.SYNC_LIMITS, totalFiles: 5 } };
});

const exec = promisify(execFile);
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const CLIENT_C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc", CLIENT_D = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const ids: Record<string, string> = { api: "42", web: "43", docs: "44" };

async function fixture(names: string[], files: Record<string, string[]> = {}, failing?: string) {
  const directory = await mkdtemp(join(tmpdir(), "worker-sync-repositories-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, "zeros-app"), state = join(directory, "state");
  await mkdir(state);
  for (const name of names) {
    const checkout = join(root, name);
    await mkdir(checkout, { recursive: true });
    const git = (...args: string[]) => exec("git", args, { cwd: checkout, env: workerChildEnvironment(), timeout: 10_000 });
    await git("init", "--initial-branch=main");
    await git("config", "user.name", "Fixture"); await git("config", "user.email", "fixture@example.invalid");
    for (const file of files[name] ?? ["readme.txt"]) await writeFile(join(checkout, file), `${name} ${file}\n`);
    await git("add", "."); await git("commit", "-m", "initial");
    await git("switch", "-c", "zeros/app");
  }
  const repository = (name: string) => ({ repository: `withso/${name}`, checkoutPath: join(root, name), branch: "zeros/app", baseBranch: "main",
    github: { repositoryId: ids[name]!, repository: `withso/${name}`, previousRepositories: [] } });
  const first = repository(names[0]!);
  const workspace = { ...config.workspace, ...first, ...(names.length > 1 ? { root, repositories: names.map(repository) } : {}) };
  const layouts: SyncLayout[] = [];
  const relay = Object.assign(new FakeRelay(), { setSyncLayout: (layout: SyncLayout) => { layouts.push(layout); } });
  const worker = new CloudWorker({ directory: state, homeDirectory: directory, transport: relay, prepareCheckout: async (repo: { repository: string }) => {
    if (failing && repo.repository === `withso/${failing}`) throw new Error("fixture checkout failure");
    return { createdBranch: false, unborn: false };
  },
    cloneCheckout: async () => false, drivers: {}, workspaceServices: { watch: false } });
  cleanups.push(() => worker.dispose());
  worker.start();
  await relay.receive({ ...config, agents: {}, workspace });
  const open = (clientId: string, name?: string) => relay.receive({ t: "open", clientId, passive: true,
    ...(name ? { repository: { position: names.indexOf(name), repositoryId: ids[name]!, folder: name } } : {}) });
  const request = async (clientId: string, params: Record<string, unknown> = {}) => {
    const frame = browserFrame("WORKSPACE_REQUEST", { op: "sync.snapshot", params });
    await relay.request(clientId, frame);
    return relay.response(frame.id) as Extract<BridgeMessage, { type: "WORKSPACE_RESPONSE" | "WORKSPACE_ERROR" }>;
  };
  const snapshot = async (clientId: string) => {
    const reply = await request(clientId);
    expect(reply.type).toBe("WORKSPACE_RESPONSE");
    return SyncSnapshotReplySchema.parse((reply as { result: unknown }).result) as SyncSnapshotReply;
  };
  return { root, relay, layouts, open, request, snapshot };
}
const paths = (reply: SyncSnapshotReply) => (reply.full ?? []).map(entry => entry.path).sort();

it("serves each named repository from its own checkout, and publishes the repositories a grant may name", async () => {
  const f = await fixture(["api", "web"], { api: ["api.txt"], web: ["web.txt"] });
  expect(f.layouts.at(-1)).toEqual({ several: true, repositories: [
    { position: 0, repositoryId: "42", folder: "api" }, { position: 1, repositoryId: "43", folder: "web" }] });
  await f.open(CLIENT_A, "api"); await f.open(CLIENT_B, "web");
  expect(paths(await f.snapshot(CLIENT_A))).toEqual(["api.txt"]);
  expect(paths(await f.snapshot(CLIENT_B))).toEqual(["web.txt"]);
});

it("refuses a passive client that names no repository, or one not in this workspace, on a workspace of several", async () => {
  const f = await fixture(["api", "web"]);
  await f.open(CLIENT_A);
  expect(await f.request(CLIENT_A)).toMatchObject({ type: "WORKSPACE_ERROR", code: "SYNC_REPOSITORY_CHANGED" });
  // A claim whose folder, id or position no longer matches the checkout there is never served another repository.
  for (const [clientId, repository] of [[CLIENT_B, { position: 1, repositoryId: "43", folder: "web-app" }],
    [CLIENT_C, { position: 1, repositoryId: "42", folder: "web" }], [CLIENT_D, { position: 2, repositoryId: "43", folder: "web" }]] as const) {
    await f.relay.receive({ t: "open", clientId, passive: true, repository });
    expect(await f.request(clientId)).toMatchObject({ type: "WORKSPACE_ERROR", code: "SYNC_REPOSITORY_CHANGED" });
  }
});

it("answers a repository whose checkout could not be prepared as unavailable, while the others keep syncing", async () => {
  const f = await fixture(["api", "web"], { api: ["api.txt"], web: ["web.txt"] }, "web");
  await f.open(CLIENT_A, "api"); await f.open(CLIENT_B, "web");
  expect(await f.request(CLIENT_B)).toMatchObject({ type: "WORKSPACE_ERROR", code: "SYNC_REPOSITORY_UNAVAILABLE" });
  expect(paths(await f.snapshot(CLIENT_A))).toEqual(["api.txt"]);
});

it("stops only the repository that crosses the whole mirror's totals, while the ones before it keep syncing", async () => {
  // Totals of 5 files: api (2) and web (2) fit; docs (2) would make 6.
  const f = await fixture(["api", "web", "docs"], { api: ["a1.txt", "a2.txt"], web: ["w1.txt", "w2.txt"], docs: ["d1.txt", "d2.txt"] });
  await f.open(CLIENT_A, "api"); await f.open(CLIENT_B, "web"); await f.open(CLIENT_C, "docs");
  expect(paths(await f.snapshot(CLIENT_A))).toEqual(["a1.txt", "a2.txt"]);
  expect(paths(await f.snapshot(CLIENT_B))).toEqual(["w1.txt", "w2.txt"]);
  expect(await f.snapshot(CLIENT_C)).toMatchObject({ stopped: "too_many_files" });
  expect((await f.snapshot(CLIENT_A)).stopped).toBeUndefined();
  expect((await f.snapshot(CLIENT_B)).stopped).toBeUndefined();
});

it("keeps a single-repository workspace as it was: no repository to name, and a named one refused", async () => {
  const f = await fixture(["api"], { api: ["api.txt"] });
  expect(f.layouts.at(-1)).toEqual({ several: false, repositories: [] });
  await f.open(CLIENT_A);
  expect(paths(await f.snapshot(CLIENT_A))).toEqual(["api.txt"]);
  await f.open(CLIENT_B, "api");
  expect(await f.request(CLIENT_B)).toMatchObject({ type: "WORKSPACE_ERROR", code: "SYNC_REPOSITORY_CHANGED" });
});
