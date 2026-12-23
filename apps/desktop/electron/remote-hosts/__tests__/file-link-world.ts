// Two Cloud workspaces of one person for the rehearsals of file links: Zeros'
// own file link routes and passes over a test PostgreSQL, the workers' own file
// code on two real checkouts, and real shells. Imitated: the sign-in and the machines.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { spawn, type IPty } from "node-pty";
import { onTestFinished } from "vitest";
import { WebSocketServer } from "ws";
import { CliRequestRefused } from "../../../src/cli-account";
import type { Zeros } from "./file-link-night";

export const DATABASE = process.env.TEST_DATABASE_URL;
type Pool = { query<T>(text: string, values?: unknown[]): Promise<{ rows: T[] }>; end(): Promise<void> };
interface Fixture {
  owner: { id: string }; workspaceId: string; organizationId: string; signals: { close(): Promise<void> };
  store: { createWorkspace(input: object): Promise<{ id: string }>; transition(id: string, from: string[], to: string): Promise<unknown> };
  app: { request(path: string, init: object): Response | Promise<Response> };
}
interface Files { list(folder: string): Promise<unknown>; read(params: object, each: boolean): Promise<unknown>; started(paths: readonly string[]): Promise<unknown>; write(params: object): Promise<unknown> }
interface Passes { tick(): Promise<number>; drain(): Promise<void>; close(): Promise<void> }
const { Pool } = createRequire(resolve("apps/control-plane/package.json"))("pg") as { Pool: new (options: object) => Pool };
const from = <T>(file: string) => import(pathToFileURL(resolve("apps", file)).href) as Promise<T>;
/** The night's, and with them every wait of a pass. */
export const minute = 500, hour = 6_000;

export async function fileLinkWorld({ faulty = false, titles = { a: "Files night a", b: "Files night b" } } = {}) {
  const { localCommandsFixture } = await from<{ localCommandsFixture(pool: Pool, options?: object): Promise<Fixture> }>("control-plane/src/cloud/local-commands/test-fixture.ts");
  const { CloudFileLinks } = await from<{ CloudFileLinks: new (pool: Pool) => object }>("control-plane/src/cloud/file-links/store.ts");
  const { CloudFileLinkPasses } = await from<{ CloudFileLinkPasses: new (deps: object) => Passes }>("control-plane/src/cloud/file-links/passes.ts");
  const { FileLinkFiles } = await from<{ FileLinkFiles: new (root: string, run: unknown, began: () => Promise<string>) => Files }>("cloud-worker/src/workspace/file-links.ts");
  const { commandRunner } = await from<{ commandRunner(root: string): unknown }>("cloud-worker/src/workspace/commands.ts");
  const pool = new Pool({ connectionString: DATABASE, max: 8 });
  onTestFinished(() => pool.end());
  const links = new CloudFileLinks(pool), f = await localCommandsFixture(pool, { fileLinks: links, teamSharing: true }), root = mkdtempSync(join(realpathSync("/tmp"), "znight-"));
  onTestFinished(() => f.signals.close());
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const { repository } = (await pool.query<{ repository: string }>("SELECT repository FROM cloud_v2_workspaces WHERE id=$1", [f.workspaceId])).rows[0]!;
  const { id: second } = await f.store.createWorkspace({ id: randomUUID(), organizationId: f.organizationId, creatorUserId: f.owner.id, name: "Second", repository, sourceRepositoryId: "42", branch: "second", baseBranch: "main", computerBuildId: null });
  await f.store.transition(second, ["creating"], "running");
  const ids = { a: f.workspaceId, b: second }, machines = new Map<string, { folder: string; files: Files; used: number; starts: number; shells: Set<IPty> }>();
  for (const [side, id] of Object.entries(ids)) {
    const folder = join(root, side), git = (...args: string[]) => execFileSync("git", args, { cwd: folder, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
    mkdirSync(folder);
    git("init", "-q"); git("-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-q", "--allow-empty", "-m", "start");
    const began = git("rev-parse", "HEAD");
    machines.set(id, { folder, files: new FileLinkFiles(folder, commandRunner(folder), async () => began), used: Date.now(), starts: 0, shells: new Set() });
    await pool.query("UPDATE cloud_v2_workspaces SET title=$2 WHERE id=$1", [id, titles[side as keyof typeof titles]]);
  }
  const read = async (id: string) => (await pool.query<{ state: string; title: string; org_id: string; repository: string }>("SELECT state,title,org_id,repository FROM cloud_v2_workspaces WHERE id=$1", [id])).rows[0]!;
  const set = (id: string, state: string) => pool.query("UPDATE cloud_v2_workspaces SET state=$2,worker_boot_id=CASE WHEN $2='running' THEN gen_random_uuid() END,worker_route_url=CASE WHEN $2='running' THEN 'https://worker.example.test/' END WHERE id=$1", [id, state]);
  for (const id of machines.keys()) await set(id, "running");
  const claims = (grant: string) => JSON.parse(Buffer.from(grant, "base64url").toString()) as { linkId: string };
  const passes = new CloudFileLinkPasses({ store: links, pass: { intervalMs: minute, laterMs: 4 * minute },
    mintLink: (_id: string, _boot: string, value: object) => Buffer.from(JSON.stringify(value)).toString("base64url"),
    route: async (id: string) => {
      const row = (await pool.query<{ state: string; boot: string; epoch: string }>("SELECT state,worker_boot_id AS boot,access_epoch::text AS epoch FROM cloud_v2_workspaces WHERE id=$1", [id])).rows[0];
      return row && { workspace: { id, state: row.state }, accessEpoch: row.epoch, bootId: row.boot, url: "https://worker.example.test/", token: "t", workerTokenHash: "a".repeat(64) };
    },
    dial: async (target: { workspace: { id: string } }) => {
      const { files } = machines.get(target.workspace.id)!;
      return { supported: true, folders: true, close() {}, list: (grant: string, folders: string[]) => { claims(grant); return Promise.all(folders.map(folder => files.list(folder))); },
        open: async (grant: string) => { claims(grant); return { digests: (paths: string[]) => files.read({ paths, contents: false }, true), read: (paths: string[], maxBytes: number) => files.read({ paths, maxBytes }, true),
          started: (paths: string[]) => files.started(paths), write: (params: object) => files.write(params) }; } };
    } });

  /** A machine that was stopped comes back with the same files under other inodes. */
  const renew = (folder: string) => execFileSync("bash", ["-c", 'find . -path ./.git -prune -o -type f -print | while read -r f; do cp -p "$f" "$f.zz" && mv "$f.zz" "$f"; done'], { cwd: folder });
  /** What must not happen: a copy that is lost, one written again, and a workspace that a link wakes. */
  const faults = faulty ? [
    async () => { const file = join(root, "b/night-files/shared/deep/er/new-a-1.txt"); if ((await read(ids.b)).state !== "stopped") return false; rmSync(file); return true; },
    async () => { const file = join(root, "b/night-files/shared/new-b-0.txt"); if ((await read(ids.b)).state !== "stopped") return false; copyFileSync(file, `${file}.new`); renameSync(`${file}.new`, file); return true; },
    async () => { if (machines.get(ids.b)!.starts !== 1 || (await read(ids.b)).state !== "stopped" || (await read(ids.a)).state !== "running") return false; await set(ids.b, "starting"); return true; },
  ] : [];
  let over = false;
  const world = (async () => {
    while (!over) {
      await passes.tick();
      if (await faults[0]?.()) faults.shift();
      for (const [id, machine] of machines) {
        const { state } = await read(id);
        if (state === "running" && Date.now() - machine.used > 15 * minute) await set(id, "stopping");
        else if (state === "stopping") { for (const shell of machine.shells) shell.kill(); await set(id, "stopped"); renew(machine.folder); }
        else if (state === "starting") { machine.starts++; machine.used = Date.now(); await set(id, "running"); }
        else if (state === "deleting") await set(id, "deleted");
      }
      await new Promise(done => setTimeout(done, 100));
    }
    await passes.close();
  })();
  onTestFinished(async () => { over = true; await world; });

  const server = new WebSocketServer({ port: 0, host: "127.0.0.1", handleProtocols: offered => [...offered][0]! });
  await new Promise(done => server.once("listening", done));
  onTestFinished(() => new Promise<void>(done => { for (const client of server.clients) client.terminate(); server.close(() => done()); }));
  server.on("connection", (socket, request) => {
    const machine = machines.get(request.url!.slice(1))!, say = (frame: object) => { if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(frame)); };
    let shell: IPty | undefined;
    say({ type: "ENGINE_READY", protocolVersion: 1 });
    socket.on("message", raw => {
      const frame = JSON.parse(String(raw)) as { type: string; sessionId: string; data: string };
      if (frame.type === "PTY_CREATE") {
        shell = spawn("bash", ["--norc"], { cwd: machine.folder, cols: 200, rows: 50 });
        machine.shells.add(shell);
        shell.onData(data => say({ type: "PTY_DATA", sessionId: frame.sessionId, data }));
        shell.onExit(() => { machine.shells.delete(shell!); say({ type: "PTY_EXIT", sessionId: frame.sessionId }); });
        say({ type: "PTY_CREATED", sessionId: frame.sessionId });
      }
      if (frame.type === "PTY_WRITE") { machine.used = Date.now(); shell!.write(frame.data); }
      if (frame.type === "PTY_KILL") shell?.kill();
    });
    socket.on("close", () => shell?.kill());
  });

  const zeros: Zeros = {
    account: { accountId: f.owner.id,
      async editor(id, connect) {
        const row = await read(id);
        if (row.state === "deleted") throw new CliRequestRefused(404);
        if (!connect) return { workspace: { id, title: row.title, state: row.state, organizationId: row.org_id, repository: row.repository, creatorUserId: f.owner.id, archivedAt: null } };
        if (row.state !== "running") throw new CliRequestRefused(409, "cloud_workspace_not_running");
        return { url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/${id}`, protocols: ["zeros.cloud.v2", "ticket.t"] };
      },
      async fileLinkRequest(method, path, body) {
        const reply = await f.app.request(path, { method, headers: { "x-test-actor": f.owner.id, "content-type": "application/json", "x-zeros-client-features": "file-link-status-v1" }, ...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}) });
        const data = reply.status === 204 ? null : await reply.json() as { error?: { code: string } };
        return { status: reply.status, data, ...(data?.error && { code: data.error.code }) };
      } },
    async press(method, path) {
      const [, id, action] = /workspaces\/([^/]+)(?:\/(start|stop))?$/.exec(path)!;
      await set(id!, method === "DELETE" ? "deleting" : action === "start" ? "starting" : "stopping");
      return 202;
    },
  };
  const left = async () => ({ links: (await pool.query("SELECT 1 FROM cloud_v2_file_links WHERE source_workspace_id=ANY($1)", [Object.values(ids)])).rows.length, states: [(await read(ids.a)).state, (await read(ids.b)).state] });
  return { zeros, ids, machines, left, set, person: { user: f.owner.id, organization: f.organizationId }, request: f.app.request.bind(f.app) };
}
