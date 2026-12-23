// file-link-v1 in the worker: a link client is served only its role's operations on exactly its grant's paths, from
// the checkout its grant names, and never counts as a client, activity or a mutation.
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import type { BridgeMessage } from "@zeros/protocol/messages";
import { CloudWorker } from "../worker";
import { CLIENT_A, CLIENT_B, FakeRelay, browserFrame, config } from "./worker-fixtures";
import { workerChildEnvironment } from "../drivers/shared/agent-environment";

const exec = promisify(execFile);
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const LINK = "55555555-5555-4555-8555-555555555555", USER = "44444444-4444-4444-8444-444444444444";
const CLIENT_C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const ids: Record<string, string> = { api: "42", web: "43" };

async function fixture(names: string[]) {
  const directory = await mkdtemp(join(tmpdir(), "worker-file-links-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, "zeros-app"), state = join(directory, "state");
  await mkdir(state);
  for (const name of names) {
    const checkout = join(root, name);
    await mkdir(checkout, { recursive: true });
    const git = (...args: string[]) => exec("git", args, { cwd: checkout, env: workerChildEnvironment(), timeout: 10_000 });
    await git("init", "--initial-branch=main");
    await git("config", "user.name", "Fixture"); await git("config", "user.email", "fixture@example.invalid");
    await writeFile(join(checkout, "notes.md"), `${name} notes\n`); await writeFile(join(checkout, "other.md"), `${name} other\n`);
    await git("add", "."); await git("commit", "-m", "initial");
  }
  const repository = (name: string) => ({ repository: `withso/${name}`, checkoutPath: join(root, name), branch: "main", baseBranch: "main",
    github: { repositoryId: ids[name]!, repository: `withso/${name}`, previousRepositories: [] } });
  const workspace = { ...config.workspace, ...repository(names[0]!), ...(names.length > 1 ? { root, repositories: names.map(repository) } : {}) };
  const relay = new FakeRelay(), lines: string[] = [];
  const worker = new CloudWorker({ directory: state, homeDirectory: directory, transport: relay, prepareCheckout: async () => ({ createdBranch: false, unborn: false }),
    cloneCheckout: async () => false, drivers: {}, workspaceServices: { watch: false }, log: line => { lines.push(line); } });
  cleanups.push(() => worker.dispose());
  worker.start();
  await relay.receive({ ...config, agents: {}, workspace });
  const open = (clientId: string, role: "source" | "destination", paths = ["notes.md"], name?: string) => relay.receive({ t: "open", clientId,
    link: { id: LINK, role, userId: USER, epoch: "1", paths, ...(name ? { repository: { position: names.indexOf(name), repositoryId: ids[name]!, folder: name } } : {}) } });
  const request = async (clientId: string, op: string, params: Record<string, unknown>) => {
    const frame = browserFrame("WORKSPACE_REQUEST", { op, params });
    await relay.request(clientId, frame);
    return relay.response(frame.id) as Extract<BridgeMessage, { type: "WORKSPACE_RESPONSE" | "WORKSPACE_ERROR" }>;
  };
  return { root, relay, worker, lines, open, request };
}

it("serves a source its reads and a destination its guarded writes, on its own paths only, and never as a client", async () => {
  const f = await fixture(["api"]);
  await f.open(CLIENT_A, "source"); await f.open(CLIENT_B, "destination");
  expect(f.relay.bridge("ENGINE_READY").map(entry => entry.clientId)).toEqual([CLIENT_A, CLIENT_B]);
  // Neither counts as a client: an idle workspace with only link clients may stop or update.
  expect(f.worker.runtimeCensus.clients).toBe(false);
  expect(await f.request(CLIENT_A, "sync.readPaths", { paths: ["notes.md"], contents: false })).toMatchObject({ type: "WORKSPACE_RESPONSE",
    result: { state: "ready", files: [{ path: "notes.md", kind: "text", bytes: 10, sha256: sha("api notes\n") }] } });
  expect(await f.request(CLIENT_A, "sync.readPaths", { paths: ["notes.md"], maxBytes: 100 })).toMatchObject({
    result: { files: [{ path: "notes.md", kind: "text", content: "api notes\n" }] } });
  const write = { path: "notes.md", mirrorText: "linked\n", expectedSha256: sha("api notes\n") };
  // The source never writes; the destination writes only with a guard.
  expect(await f.request(CLIENT_A, "file.write", write)).toMatchObject({ type: "WORKSPACE_ERROR", code: "FILE_LINK_REFUSED" });
  expect(await f.request(CLIENT_B, "file.write", { path: "notes.md", mirrorText: "x", expectedContent: "api notes\n" }))
    .toMatchObject({ type: "WORKSPACE_ERROR", code: "FILE_LINK_REFUSED" });
  expect(await f.request(CLIENT_B, "file.write", write)).toMatchObject({ type: "WORKSPACE_RESPONSE", result: { kind: "success", path: "notes.md", bytes: 7 } });
  expect(await readFile(join(f.root, "api", "notes.md"), "utf8")).toBe("linked\n");
  // Another path of the same checkout, or any other operation, is refused.
  for (const [op, params] of [["sync.readPaths", { paths: ["notes.md", "other.md"], contents: false }], ["sync.readPaths", { paths: ["other.md"], maxBytes: 10 }],
    ["file.write", { path: "other.md", mirrorText: "x", expectedMissing: true }], ["file.read", { path: "notes.md" }], ["sync.snapshot", {}],
    ["git.status", {}], ["workspace.get", {}], ["sync.readPaths", { paths: ["notes.md"] }]] as const)
    for (const clientId of [CLIENT_A, CLIENT_B])
      expect(await f.request(clientId, op, params), `${op} ${clientId}`).toMatchObject({ type: "WORKSPACE_ERROR", code: "FILE_LINK_REFUSED" });
  expect(await readFile(join(f.root, "api", "other.md"), "utf8")).toBe("api other\n");
  // Anything but a request is dropped unanswered.
  const before = f.relay.frames.length;
  await f.relay.request(CLIENT_B, browserFrame("PTY_LIST", {}));
  await f.relay.request(CLIENT_B, browserFrame("AGENT_LIST_AGENTS", {}));
  expect(f.relay.frames.length).toBe(before);
  // Its closed journal line counts what it did; no line names a path or content.
  await f.relay.receive({ t: "close", clientId: CLIENT_B });
  expect(f.lines).toContainEqual(expect.stringMatching(/^file link served client=bbbbbbbb role=destination reads=0 writes=1$/));
  expect(f.lines.join("\n")).not.toMatch(/notes|linked|api other/);
});

it("serves a workspace of several exactly the repository the grant names, and refuses one that no longer matches", async () => {
  const f = await fixture(["api", "web"]);
  await f.open(CLIENT_A, "source", ["notes.md"], "web");
  expect(await f.request(CLIENT_A, "sync.readPaths", { paths: ["notes.md"], maxBytes: 100 })).toMatchObject({
    result: { files: [{ path: "notes.md", kind: "text", content: "web notes\n" }] } });
  await f.relay.receive({ t: "open", clientId: CLIENT_B, link: { id: LINK, role: "source", userId: USER, epoch: "1", paths: ["notes.md"],
    repository: { position: 1, repositoryId: "42", folder: "web" } } });
  expect(await f.request(CLIENT_B, "sync.readPaths", { paths: ["notes.md"], contents: false })).toMatchObject({ type: "WORKSPACE_ERROR", code: "SYNC_REPOSITORY_CHANGED" });
  // With several, a grant must name one.
  await f.open(CLIENT_C, "source");
  expect(await f.request(CLIENT_C, "sync.readPaths", { paths: ["notes.md"], contents: false })).toMatchObject({ type: "WORKSPACE_ERROR", code: "SYNC_REPOSITORY_CHANGED" });
});

it("lists a folder for a source whose grant names it, and nothing else", async () => {
  const f = await fixture(["api"]);
  await mkdir(join(f.root, "api", "src")); await writeFile(join(f.root, "api", "src", "[id].tsx"), "page\n");
  const open = (clientId: string, role: "source" | "destination") => f.relay.receive({ t: "open", clientId, link: { id: LINK, role, userId: USER, epoch: "1", v: 2, folders: ["src"] } });
  await open(CLIENT_A, "source"); await open(CLIENT_B, "destination");
  expect(await f.request(CLIENT_A, "sync.listFolder", { folder: "src" })).toMatchObject({ type: "WORKSPACE_RESPONSE", result: { state: "ready", files: ["src/[id].tsx"], refused: [] } });
  // What its branch began with is the source's to say, for a grant of file-link-v2 that names the file.
  const files = (clientId: string, role: "source" | "destination", v?: 2) => f.relay.receive({ t: "open", clientId, link: { id: LINK, role, userId: USER, epoch: "1", ...(v ? { v } : {}), paths: ["notes.md"] } });
  await writeFile(join(f.root, "api", "notes.md"), "changed\n"); await files(CLIENT_C, "source", 2);
  expect(await f.request(CLIENT_C, "sync.readPaths", { paths: ["notes.md"], start: true })).toMatchObject({ type: "WORKSPACE_RESPONSE", result: { files: [{ path: "notes.md", kind: "text", sha256: sha("api notes\n") }] } });
  const refused = { type: "WORKSPACE_ERROR", code: "FILE_LINK_REFUSED" };
  expect(await f.request(CLIENT_C, "sync.readPaths", { paths: ["other.md"], start: true })).toMatchObject(refused);
  for (const [role, v] of [["destination", 2], ["source", undefined]] as const) {
    await f.relay.receive({ t: "close", clientId: CLIENT_C }); await files(CLIENT_C, role, v);
    expect(await f.request(CLIENT_C, "sync.readPaths", { paths: ["notes.md"], start: true }), role).toMatchObject(refused);
  }
  for (const [client, op, params] of [[CLIENT_A, "sync.listFolder", { folder: "docs" }], [CLIENT_A, "sync.listFolder", { folder: "src/deep" }], [CLIENT_B, "sync.listFolder", { folder: "src" }],
    [CLIENT_A, "sync.readPaths", { paths: ["src/[id].tsx"], contents: false }], [CLIENT_B, "file.write", { path: "src/new.ts", mirrorText: "x", expectedMissing: true }]] as const)
    expect(await f.request(client, op, params), `${op}`).toMatchObject({ type: "WORKSPACE_ERROR", code: "FILE_LINK_REFUSED" });
  expect(f.worker.runtimeCensus.clients).toBe(false);
});
