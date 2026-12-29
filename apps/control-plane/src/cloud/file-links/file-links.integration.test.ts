import { createHash, randomUUID } from "node:crypto";
import { Hono } from "hono";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AuthedUser } from "../../auth.js";
import { HttpError } from "../../authz.js";
import { generateKeyPairSync } from "node:crypto";
import type { Config } from "../../config.js";
import { purgeRemoved } from "../../remote-hosts/removed.js";
import { createCloudV2 } from "../composition.js";
import { createCloudV2Routes } from "../routes.js";
import { localCommandsFixture } from "../local-commands/test-fixture.js";
import { CloudV2Store } from "../store.js";
import type { WorkerRoute } from "../worker-connection.js";
import { FILE_LINK_LIMITS, FileLinkListSchema, fileLinkFoldersDigestInput, fileLinkPathOrder, fileLinkPathsDigestInput, type FileLinkListResult, type FileLinkReadEntry, type FileLinkReadResult, type FileLinkWriteParams, type FileLinkWriteResult } from "./contract.js";
import { executionFixture } from "../execution/test-fixture.js";
import type { CloudV2RelayDeps } from "../relay.js";
import { CloudFileLinkPasses, type FileLinkPassDeps } from "./passes.js";
import { createCloudFileLinkRoutes } from "./routes.js";
import { CloudFileLinks } from "./store.js";
import { FileLinkTransient, FileLinkWorkerError, type FileLinkConnection, type FileLinkDial } from "./worker-session.js";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;

/** One workspace's worker as a link client sees it: text files (null for binary), paths that are links or special
 * files, names a link cannot carry, git state, and hooks a test uses to act between a read and a write. `contentReads` counts reads that carried
 * content; digest reads carry none. */
type FakeWorker = { files: Map<string, string | null>; unsupported: Set<string>; symbolic: Set<string>; supported: boolean; folders: boolean; refused: string[]; listed: Array<{ claims: Record<string, unknown>; folders: string[] }>; gitBusy: boolean; changing: boolean;
  opened: Array<{ role: string; claims: Record<string, unknown>; paths: string[] }>; reads: number; contentReads: number; writes: FileLinkWriteParams[];
  beforeContent?: () => void; beforeWrite?: (params: FileLinkWriteParams) => Promise<void> | void;
  /** The texts its branch began with, and which files a pass asked that for. */
  began: Map<string, string>; startReads: string[][];
  /** This one file changes while it is read (file-link-v2). */
  unsettled?: string;
  /** The write lands, then its reply is lost. */
  loseReply?: boolean; error?: string };

suite("file links (CLOUD_V2_FILE_LINKS) through PostgreSQL", () => {
  let pool: pg.Pool;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 10, statement_timeout: 10_000 }); });
  afterEach(() => { vi.restoreAllMocks(); });
  afterAll(() => pool.end());

  async function setup() {
    const f = await localCommandsFixture(pool), store = new CloudV2Store(pool), links = new CloudFileLinks(pool);
    const second = await store.createWorkspace({ id: randomUUID(), organizationId: f.organizationId, creatorUserId: f.owner.id, name: "Second",
      repository: "example/second", branch: "work", baseBranch: "main", computerBuildId: null });
    await store.transition(second.id, ["creating"], "stopped");
    const source = f.workspaceId, destination = second.id;
    const boots = new Map<string, string>();
    const run = async (id: string) => {
      const boot = randomUUID(); boots.set(id, boot);
      await pool.query("UPDATE cloud_v2_workspaces SET state='running',worker_boot_id=$2,worker_route_url='https://worker.example.test/' WHERE id=$1", [id, boot]);
    };
    const halt = (id: string) => pool.query("UPDATE cloud_v2_workspaces SET state='stopped' WHERE id=$1", [id]);
    const workers = new Map<string, FakeWorker>();
    const fake = (id: string): FakeWorker => {
      let worker = workers.get(id);
      if (!worker) workers.set(id, worker = { files: new Map(), unsupported: new Set(), symbolic: new Set(), supported: true, folders: true, refused: [], listed: [], gitBusy: false, changing: false, opened: [], reads: 0,
        contentReads: 0, writes: [], began: new Map(), startReads: [] });
      return worker;
    };
    const routeCalls: string[] = [];
    const route = async (id: string): Promise<WorkerRoute | null> => {
      routeCalls.push(id);
      const row = (await pool.query<{ state: string; worker_boot_id: string | null; access_epoch: string }>(
        "SELECT state,worker_boot_id,access_epoch::text FROM cloud_v2_workspaces WHERE id=$1", [id])).rows[0];
      return row ? { workspace: { id, state: row.state } as WorkerRoute["workspace"], accessEpoch: row.access_epoch, bootId: row.worker_boot_id,
        url: "https://worker.example.test/", token: "synthetic-port-credential", workerTokenHash: "a".repeat(64) } : null;
    };
    const dials: string[] = [];
    const dial: FileLinkDial = async (target): Promise<FileLinkConnection> => {
      const worker = fake(target.workspace.id);
      dials.push(target.workspace.id);
      const claimsOf = (grant: string) => JSON.parse(Buffer.from(grant.split(".")[1]!, "base64url").toString()) as Record<string, unknown>;
      return { supported: worker.supported, folders: worker.folders, close() {}, async list(grant, folders) {
        worker.listed.push({ claims: claimsOf(grant), folders: [...folders] });
        if (worker.error) throw new FileLinkWorkerError(worker.error);
        return folders.map((folder): FileLinkListResult => {
          if (worker.gitBusy) return { state: "git-busy" };
          if (worker.symbolic.has(folder)) return { state: "unsupported", link: true };
          if (worker.unsupported.has(folder)) return { state: "unsupported" };
          const held = [...worker.files.keys()].filter(path => path.startsWith(`${folder}/`)), refused = worker.refused.filter(path => path.startsWith(`${folder}/`));
          if (held.length + refused.length > FILE_LINK_LIMITS.files) return { state: "too-many" };
          return held.length + refused.length ? { state: "ready", files: held, refused } : { state: "missing" };
        });
      }, async open(grant, paths) {
        const claims = claimsOf(grant);
        worker.opened.push({ role: String(claims.role), claims, paths: [...paths] });
        const read = async (requested: readonly string[], maxBytes: number | null): Promise<FileLinkReadResult> => {
          worker.reads++;
          if (maxBytes !== null) { worker.contentReads++; worker.beforeContent?.(); }
          if (worker.error) throw new FileLinkWorkerError(worker.error);
          if (worker.gitBusy) return { state: "git-busy" };
          if (worker.changing) return { state: "changing" };
          let used = 0;
          const files = requested.map((path, index): FileLinkReadEntry => {
            if (worker.symbolic.has(path)) return { path, kind: "unsupported", link: true };
            if (worker.unsupported.has(path)) return { path, kind: "unsupported" };
            if (worker.unsettled === path) return { path, kind: "changing" };
            const text = worker.files.get(path);
            if (text === undefined) return { path, kind: "missing" };
            if (text === null) return { path, kind: "binary", bytes: 10 };
            const bytes = Buffer.byteLength(text);
            if (bytes > FILE_LINK_LIMITS.fileBytes) return { path, kind: "too-large", bytes };
            if (maxBytes === null) return { path, kind: "text", bytes, sha256: sha(text) };
            if (index > 0 && used + bytes > maxBytes) return { path, kind: "deferred" };
            used += bytes;
            return { path, kind: "text", bytes, sha256: sha(text), content: text };
          });
          return { state: "ready", files };
        };
        return {
          digests: requested => read(requested, null),
          ...(worker.folders ? { started: async (requested: readonly string[]): Promise<FileLinkReadResult> => {
            worker.startReads.push([...requested]);
            return { state: "ready", files: requested.map((path): FileLinkReadEntry => {
              const text = worker.began.get(path);
              return text === undefined ? { path, kind: "missing" } : { path, kind: "text", bytes: Buffer.byteLength(text), sha256: sha(text) };
            }) };
          } } : {}),
          read,
          async write(params): Promise<FileLinkWriteResult> {
            await worker.beforeWrite?.(params);
            if (worker.unsupported.has(params.path)) return { kind: "unsupported", path: params.path };
            const current = worker.files.get(params.path);
            if ("expectedMissing" in params ? current !== undefined : typeof current !== "string" || sha(current) !== params.expectedSha256)
              return { kind: "changed", path: params.path };
            worker.writes.push(params);
            worker.files.set(params.path, params.mirrorText);
            if (worker.loseReply) throw new FileLinkTransient();
            return { kind: "success", path: params.path, bytes: Buffer.byteLength(params.mirrorText) };
          },
        };
      } };
    };
    const passes = (overrides: Partial<ConstructorParameters<typeof CloudFileLinkPasses>[0]> = {}) => new CloudFileLinkPasses({ store: links, route, dial,
      mintLink: (workspaceId, bootId, claims) => `v1.${Buffer.from(JSON.stringify({ aud: workspaceId, boot: bootId, ...claims })).toString("base64url")}.c2ln`,
      ...overrides });
    const app = new Hono();
    app.use("*", async (c, next) => {
      const user: AuthedUser = c.req.header("x-test-actor") === f.other.id ? f.other : f.owner;
      c.set("user", c.req.header("x-test-client") === "ios" ? { ...user, authentication: { ...user.authentication!, clientKind: "ios" } } : user);
      await next();
    });
    app.onError((error, c) => error instanceof HttpError ? c.json({ error: { code: error.code } }, error.status) : (() => { throw error; })());
    app.route("/", createCloudFileLinkRoutes(links));
    const call = async (path: string, method = "GET", body?: unknown, headers: Record<string, string> = {}) => {
      const response = await app.request(`/v1/cloud-v2/file-links${path}`, { method,
        headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: response.status, body: response.status === 204 ? null : await response.json() as any };
    };
    const create = (paths: string[], ends: { source?: object; destination?: object } = {}, folders: string[] = []) =>
      call("", "POST", { source: { workspaceId: source, ...ends.source }, destination: { workspaceId: destination, ...ends.destination },
        ...(paths.length ? { paths } : {}), ...(folders.length ? { folders } : {}) });
    /** The link as a client with file-link-status-v1 reads it. */
    const status = async (id: string) => (await call(`/${id}`, "GET", undefined, { "x-zeros-client-features": "file-link-status-v1" })).body;
    const another = async (name: string, creatorUserId = f.owner.id) => {
      const made = await store.createWorkspace({ id: randomUUID(), organizationId: f.organizationId, creatorUserId, name, repository: `example/${name}`,
        branch: "work", baseBranch: "main", computerBuildId: null });
      await store.transition(made.id, ["creating"], "stopped");
      return made.id;
    };
    /** One pass of every due link, as one tick does, then waits for them. */
    const tick = async (runner = passes()) => { const claimed = await runner.tick(); await runner.drain(); return claimed; };
    const due = (id: string) => pool.query("UPDATE cloud_v2_file_links SET next_pass_at=clock_timestamp() WHERE id=$1", [id]);
    const paths = async (id: string) => (await pool.query<{ path: string; confirmed: string | null; sending: string | null; writing: boolean }>(
      `SELECT path,encode(confirmed_sha256,'hex') AS confirmed,encode(sending_sha256,'hex') AS sending,writing FROM cloud_v2_file_link_paths
       WHERE link_id=$1 ORDER BY path COLLATE "C"`, [id])).rows;
    return { ...f, store, links, status, another, source, destination, run, halt, fake, workers, route, routeCalls, dial, dials, passes, call, create, tick, due, paths, boots, again: async (id: string) => { await due(id); await tick(); } };
  }

  it("copies more than 8 files with no CLI, confirms them, and then writes nothing more", async () => {
    const t = await setup();
    const names = Array.from({ length: 12 }, (_, i) => `docs/file-${i}.md`);
    for (const name of names) t.fake(t.source).files.set(name, `text of ${name}\n`);
    const created = await t.create(names);
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ state: "active", waiting: "waiting_source", stop: null,
      source: { workspaceId: t.source, repository: null }, destination: { workspaceId: t.destination, repository: null } });
    expect(created.body.paths.map((path: { path: string }) => path.path)).toEqual(fileLinkPathOrder(names));
    await t.run(t.source); await t.run(t.destination);
    expect(await t.tick()).toBe(1);
    const destination = t.fake(t.destination);
    expect(destination.writes.map(write => write.path)).toEqual(fileLinkPathOrder(names));
    expect(destination.writes.every(write => "expectedMissing" in write)).toBe(true);
    for (const name of names) expect(destination.files.get(name)).toBe(`text of ${name}\n`);
    expect((await t.paths(created.body.id)).every(path => path.confirmed && !path.sending)).toBe(true);
    // The grant binds the link, its role, the creator, the epoch and the digest of the ordered paths.
    const digest = sha(fileLinkPathsDigestInput(names));
    expect(t.fake(t.source).opened[0]).toMatchObject({ role: "source", paths: fileLinkPathOrder(names),
      claims: { linkId: created.body.id, userId: t.owner.id, role: "source", pathsSha256: digest, repository: null, boot: t.boots.get(t.source) } });
    expect(destination.opened[0]).toMatchObject({ role: "destination", claims: { role: "destination", pathsSha256: digest } });
    const view = await t.call(`/${created.body.id}`);
    expect(view.body).toMatchObject({ state: "active", waiting: null, lastPassAt: expect.any(String) });
    expect(view.body.paths.every((path: { status: string }) => path.status === "confirmed")).toBe(true);
    // Nothing stored in the database is content.
    const stored = JSON.stringify((await pool.query("SELECT * FROM cloud_v2_file_links")).rows) + JSON.stringify((await pool.query("SELECT * FROM cloud_v2_file_link_paths")).rows);
    expect(stored).not.toContain("text of");

    await t.due(created.body.id);
    const fetched = t.fake(t.source).contentReads;
    await t.tick();
    // Steady state moves digests only: no content read on either side, nothing written.
    expect(destination.writes).toHaveLength(12);
    expect(t.fake(t.source).contentReads).toBe(fetched);
    // A changed source is copied over the confirmed destination, guarded by the digest of the text the pass read.
    t.fake(t.source).files.set(names[3]!, "changed\n");
    await t.due(created.body.id);
    await t.tick();
    expect(destination.writes.at(-1)).toEqual({ path: names[3], mirrorText: "changed\n", expectedSha256: sha(`text of ${names[3]}\n`) });
    expect(t.fake(t.source).contentReads).toBe(fetched + 1);
    // The destination's content is never fetched.
    expect(destination.contentReads).toBe(0);
  });

  it("never wakes a stopped workspace: the link waits, then catches up in the first pass after it runs", async () => {
    const t = await setup();
    t.fake(t.source).files.set("a.md", "a");
    const { body } = await t.create(["a.md"]);
    await t.run(t.source);
    expect(await t.tick()).toBe(0);
    expect(t.dials).toEqual([]);
    expect((await t.call(`/${body.id}`)).body.waiting).toBe("waiting_destination");
    const state = (await pool.query("SELECT state FROM cloud_v2_workspaces WHERE id=$1", [t.destination])).rows[0].state;
    expect(state).toBe("stopped");
    // Not even its route was asked for: a waiting link costs only the claim statement.
    expect(t.routeCalls).toEqual([]);
    await t.run(t.destination);
    await t.tick();
    expect(t.fake(t.destination).files.get("a.md")).toBe("a");
  });

  it("leaves out a file the person has at the destination, copies the others, and goes on once both are equal", async () => {
    const t = await setup();
    await t.run(t.source); await t.run(t.destination);
    t.fake(t.source).files.set("a.md", "source a"); t.fake(t.source).files.set("b.md", "source b");
    t.fake(t.destination).files.set("b.md", "the person's own b");
    const { body } = await t.create(["a.md", "b.md"]);
    await t.tick();
    expect(t.fake(t.destination).writes).toEqual([{ path: "a.md", mirrorText: "source a", expectedMissing: true }]);
    expect(t.fake(t.destination).files.get("b.md")).toBe("the person's own b");
    expect(await t.status(body.id)).toMatchObject({ state: "active", waiting: null, stop: null,
      files: [{ path: "a.md", status: "confirmed", reason: null }, { path: "b.md", status: "skipped", reason: "conflict" }] });
    t.fake(t.destination).files.set("b.md", "source b");
    await t.again(body.id);
    expect(t.fake(t.destination).writes).toHaveLength(1);
    expect((await t.status(body.id)).files[1]).toEqual({ path: "b.md", status: "confirmed", reason: null });
    // Changed there again, then removed by the person: the link may write it once more.
    t.fake(t.destination).files.set("b.md", "mine again"); t.fake(t.source).files.set("b.md", "source b2");
    await t.again(body.id);
    expect((await t.status(body.id)).files[1]).toMatchObject({ status: "skipped", reason: "conflict" });
    t.fake(t.destination).files.delete("b.md");
    await t.again(body.id);
    expect(t.fake(t.destination).files.get("b.md")).toBe("source b2");
    expect((await t.status(body.id)).files[1]).toEqual({ path: "b.md", status: "confirmed", reason: null });
  });

  it.each([
    ["missing", (worker: FakeWorker) => { worker.files.delete("b.md"); }],
    ["not_text", (worker: FakeWorker) => { worker.files.set("b.md", null); }],
    ["too_large", (worker: FakeWorker) => { worker.files.set("b.md", "x".repeat(FILE_LINK_LIMITS.fileBytes + 1)); }],
    ["unsupported_file", (worker: FakeWorker) => { worker.unsupported.add("b.md"); }],
    ["symbolic_link", (worker: FakeWorker) => { worker.symbolic.add("b.md"); }],
  ] as const)("leaves out a source that is %s, copies the others, and never propagates a deletion", async (reason, spoil) => {
    const t = await setup();
    await t.run(t.source); await t.run(t.destination);
    for (const name of ["a.md", "b.md", "c.md"]) t.fake(t.source).files.set(name, name);
    const { body } = await t.create(["a.md", "b.md", "c.md"]);
    await t.tick();
    for (const name of ["a.md", "c.md"]) t.fake(t.source).files.set(name, `${name} changed`);
    spoil(t.fake(t.source));
    await t.again(body.id);
    expect(Object.fromEntries(t.fake(t.destination).files)).toEqual({ "a.md": "a.md changed", "b.md": "b.md", "c.md": "c.md changed" });
    expect(await t.status(body.id)).toMatchObject({ state: "active", stop: null, files: [{ status: "confirmed" }, { path: "b.md", status: "skipped", reason }, { status: "confirmed" }] });
    // A released reader has no word for it, and still reads the link.
    expect((await t.call(`/${body.id}`)).body.paths[1]).toEqual({ path: "b.md", status: "pending" });
    t.fake(t.source).unsupported.clear(); t.fake(t.source).symbolic.clear(); t.fake(t.source).files.set("b.md", "b.md back");
    await t.again(body.id);
    expect(t.fake(t.destination).files.get("b.md")).toBe("b.md back");
    expect((await t.status(body.id)).files[1]).toEqual({ path: "b.md", status: "confirmed", reason: null });
  });

  it("deletes the link's rows with the link, never a file", async () => {
    const t = await setup();
    await t.run(t.source); await t.run(t.destination);
    t.fake(t.source).files.set("a.md", "a"); t.fake(t.source).files.set("docs/b.md", "b");
    const { body } = await t.create(["a.md"], {}, ["docs"]);
    await t.tick();
    expect((await t.call(`/${body.id}`, "DELETE")).status).toBe(204);
    expect((await t.call(`/${body.id}`)).status).toBe(404);
    expect([...t.fake(t.destination).files.keys()]).toEqual(["a.md", "docs/b.md"]);
    expect((await pool.query("SELECT (SELECT count(*) FROM cloud_v2_file_link_paths)::int + (SELECT count(*) FROM cloud_v2_file_link_folders)::int AS n")).rows[0].n).toBe(0);
  });

  it("confirms a write whose reply was lost from its sending digest, without writing again", async () => {
    const t = await setup();
    await t.run(t.source); await t.run(t.destination);
    t.fake(t.source).files.set("a.md", "a");
    const { body } = await t.create(["a.md"]);
    t.fake(t.destination).loseReply = true;
    await t.tick();
    expect(await t.paths(body.id)).toEqual([{ path: "a.md", confirmed: null, sending: sha("a"), writing: true }]);
    expect((await t.call(`/${body.id}`)).body).toMatchObject({ state: "active", paths: [{ path: "a.md", status: "sending" }] });
    // The source moved on meanwhile: the destination holds our lost write, so the link may replace it.
    t.fake(t.destination).loseReply = false;
    t.fake(t.source).files.set("a.md", "a2");
    await t.due(body.id); await t.tick();
    expect(t.fake(t.destination).writes.at(-1)).toEqual({ path: "a.md", mirrorText: "a2", expectedSha256: sha("a") });
    expect(await t.paths(body.id)).toEqual([{ path: "a.md", confirmed: sha("a2"), sending: null, writing: true }]);
  });

  it("writes nothing once access changes between the dial and the write", async () => {
    const t = await setup();
    await t.run(t.source); await t.run(t.destination);
    t.fake(t.source).files.set("a.md", "a");
    const { body } = await t.create(["a.md"]);
    // After both reads and before the write: the source workspace becomes a shared one.
    t.fake(t.destination).beforeWrite = () => { throw new Error("written"); };
    const original = t.links.sending.bind(t.links);
    vi.spyOn(t.links, "sending").mockImplementationOnce(async (...args) => {
      await pool.query("UPDATE cloud_v2_workspaces SET execution_mode='active' WHERE id=$1", [t.source]);
      return original(...args);
    });
    await t.tick();
    expect(t.fake(t.destination).writes).toEqual([]);
    expect((await t.call(`/${body.id}`)).body.stop).toEqual({ code: "access_changed", path: null });
  });

  it("treats a destination that changed between the read and the guarded write as a conflict", async () => {
    const t = await setup();
    await t.run(t.source); await t.run(t.destination);
    t.fake(t.source).files.set("a.md", "a");
    const { body } = await t.create(["a.md"]);
    t.fake(t.destination).beforeWrite = () => { t.fake(t.destination).files.set("a.md", "the person typed this"); };
    await t.tick();
    expect(t.fake(t.destination).writes).toEqual([]);
    expect(t.fake(t.destination).files.get("a.md")).toBe("the person typed this");
    expect(await t.status(body.id)).toMatchObject({ state: "active", files: [{ path: "a.md", status: "skipped", reason: "conflict" }] });
  });

  it("leaves out a link or special file at either end, also when the destination's write finds one", async () => {
    const t = await setup();
    await t.run(t.source); await t.run(t.destination);
    t.fake(t.source).files.set("a.md", "a"); t.fake(t.source).files.set("b.md", "b");
    t.fake(t.destination).unsupported.add("a.md");
    const { body } = await t.create(["a.md", "b.md"]);
    await t.tick();
    expect(t.fake(t.destination).writes.map(write => write.path)).toEqual(["b.md"]);
    expect((await t.status(body.id)).files[0]).toEqual({ path: "a.md", status: "skipped", reason: "unsupported_file" });
    // A folder of the target became a link between the digest read and the write: the worker refuses it.
    t.fake(t.destination).unsupported.clear();
    t.fake(t.source).files.set("b.md", "b2");
    t.fake(t.destination).beforeWrite = params => { if (params.path === "a.md") t.fake(t.destination).unsupported.add("a.md"); };
    await t.again(body.id);
    expect(t.fake(t.destination).files.has("a.md")).toBe(false);
    expect(t.fake(t.destination).files.get("b.md")).toBe("b2");
    expect((await t.status(body.id)).files[0]).toEqual({ path: "a.md", status: "skipped", reason: "unsupported_file" });
  });

  it("skips a source that changed after its digest was read, writes the rest, and rereads it at the next pass", async () => {
    const t = await setup();
    await t.run(t.source); await t.run(t.destination);
    t.fake(t.source).files.set("a.md", "a"); t.fake(t.source).files.set("b.md", "b");
    const { body } = await t.create(["a.md", "b.md"]);
    t.fake(t.source).beforeContent = () => { t.fake(t.source).files.set("a.md", "a, edited"); t.fake(t.source).beforeContent = undefined; };
    await t.tick();
    expect(t.fake(t.destination).writes).toEqual([{ path: "b.md", mirrorText: "b", expectedMissing: true }]);
    expect(await t.paths(body.id)).toEqual([{ path: "a.md", confirmed: null, sending: null, writing: true },
      { path: "b.md", confirmed: sha("b"), sending: null, writing: true }]);
    // The pass finished normally: no cursor, the usual interval, nothing stopped or waiting.
    expect((await t.call(`/${body.id}`)).body).toMatchObject({ state: "active", stop: null, waiting: null, lastPassAt: expect.any(String) });
    const row = (await pool.query("SELECT pass_cursor, next_pass_at > clock_timestamp() + interval '50 seconds' AS later FROM cloud_v2_file_links WHERE id=$1", [body.id])).rows[0];
    expect(row).toEqual({ pass_cursor: null, later: true });
    await t.due(body.id); await t.tick();
    expect(t.fake(t.destination).files.get("a.md")).toBe("a, edited");
  });

  it("waits for a worker without file-link-v1 and for a checkout with Git in progress", async () => {
    const t = await setup();
    await t.run(t.source); await t.run(t.destination);
    t.fake(t.source).files.set("a.md", "a");
    const { body } = await t.create(["a.md"]);
    t.fake(t.destination).supported = false;
    await t.tick();
    expect(t.fake(t.source).opened).toEqual([]);
    expect((await t.call(`/${body.id}`)).body).toMatchObject({ state: "active", waiting: "worker_unsupported" });
    expect(await t.status(body.id)).toMatchObject({ waiting: "worker_unsupported", waitingEnd: "destination" });
    const next = (await pool.query("SELECT next_pass_at - clock_timestamp() > interval '9 minutes' AS later FROM cloud_v2_file_links WHERE id=$1", [body.id])).rows[0];
    expect(next.later).toBe(true);
    t.fake(t.destination).supported = true;
    for (const side of [t.source, t.destination]) {
      t.fake(side).gitBusy = true;
      await t.due(body.id); await t.tick();
      expect((await t.call(`/${body.id}`)).body).toMatchObject({ state: "active", waiting: "git_busy" });
      expect(await t.status(body.id)).toMatchObject({ waiting: "git_busy", waitingEnd: side === t.source ? "source" : "destination" });
      expect(t.fake(t.destination).writes).toEqual([]);
      t.fake(side).gitBusy = false;
    }
    // A source that changes while it is read is read again at the next pass; nothing stops.
    t.fake(t.source).changing = true;
    await t.due(body.id); await t.tick();
    expect((await t.call(`/${body.id}`)).body).toMatchObject({ state: "active", stop: null });
    t.fake(t.source).changing = false;
    await t.due(body.id); await t.tick();
    expect((await t.call(`/${body.id}`)).body).toMatchObject({ state: "active", waiting: null });
    expect(t.fake(t.destination).files.get("a.md")).toBe("a");
  });

  it("waits for a workspace that refuses, after three times for ten minutes, and goes on by itself", async () => {
    const t = await setup();
    await t.run(t.source); await t.run(t.destination);
    t.fake(t.source).files.set("a.md", "a");
    const { body } = await t.create(["a.md"]);
    t.fake(t.source).error = "FILE_LINK_REFUSED";
    const wait = async () => (await pool.query("SELECT round(extract(epoch FROM next_pass_at-clock_timestamp())/60)::int AS minutes FROM cloud_v2_file_links WHERE id=$1", [body.id])).rows[0].minutes;
    for (let pass = 0; pass < 2; pass++) { await t.again(body.id); expect(await wait()).toBe(1); expect((await t.status(body.id)).waiting).toBeNull(); }
    for (let pass = 0; pass < 2; pass++) { await t.again(body.id); expect(await wait()).toBe(10); }
    expect(await t.status(body.id)).toMatchObject({ state: "active", stop: null, waiting: "worker_error", waitingEnd: "source" });
    expect((await t.call(`/${body.id}`)).body).toMatchObject({ state: "active", stop: null, waiting: null });
    t.fake(t.source).error = undefined;
    await t.again(body.id);
    expect(t.fake(t.destination).files.get("a.md")).toBe("a");
    expect(await t.status(body.id)).toMatchObject({ waiting: null, waitingEnd: null });
    await t.halt(t.destination);
    expect(await t.status(body.id)).toMatchObject({ waiting: "waiting_destination", waitingEnd: "destination" });
    expect(await wait()).toBe(1);
  });

  it("copies all of a person's ten links after one tick, one at a time, and holds nobody else up", async () => {
    const t = await setup(), order: string[] = [];
    await t.run(t.source);
    const another = async (creatorUserId: string, name: string) => {
      const made = await t.store.createWorkspace({ id: randomUUID(), organizationId: t.organizationId, creatorUserId, name, repository: `example/${name}`, branch: "work", baseBranch: "main", computerBuildId: null });
      await t.store.transition(made.id, ["creating"], "stopped"); await t.run(made.id);
      t.fake(made.id).beforeWrite = () => { order.push(name); };
      return made.id;
    };
    t.fake(t.source).files.set("a.md", "a");
    for (let i = 0; i < 10; i++) {
      const destination = await another(t.owner.id, `mine-${i}`);
      expect((await t.create(["a.md"], { destination: { workspaceId: destination } })).status).toBe(201);
    }
    const [from, to] = [await another(t.other.id, "theirs-a"), await another(t.other.id, "theirs-b")];
    t.fake(from).files.set("a.md", "a");
    expect((await t.call("", "POST", { source: { workspaceId: from }, destination: { workspaceId: to }, paths: ["a.md"] }, { "x-test-actor": t.other.id })).status).toBe(201);
    let open = 0, most = 0;
    const dial: FileLinkDial = async (target, signal) => {
      const connection = await t.dial(target, signal), mine = target.workspace.id === t.source;
      if (mine) most = Math.max(most, ++open);
      return { ...connection, close() { if (mine) open--; connection.close(); } };
    };
    expect(await t.tick(t.passes({ dial }))).toBe(2);
    expect(order).toHaveLength(11);
    expect(order.indexOf("theirs-b")).toBeLessThan(3);
    expect(most).toBe(1);
  });

  it("copies within the pass's byte bound and goes on at once", async () => {
    const t = await setup();
    await t.run(t.source); await t.run(t.destination);
    for (const name of ["a.md", "b.md", "c.md"]) t.fake(t.source).files.set(name, name.repeat(10));
    const { body } = await t.create(["a.md", "b.md", "c.md"]);
    // Only source content counts against the bound (40 bytes a file here); the first file of a read is never deferred.
    await t.tick(t.passes({ limits: { passBytes: 40, readBytes: 25 } }));
    const opened = t.fake(t.source).opened.map(client => client.claims.linkId);
    expect(opened).toEqual([body.id, body.id, body.id]);
    expect(t.fake(t.destination).writes.map(write => write.path)).toEqual(["a.md", "b.md", "c.md"]);
    // The confirmed paths cost digests only: one content read per written file.
    expect(t.fake(t.source).contentReads).toBe(3);
  });

  // With nobody in the app, no relay asks for a dead address again: the pass does (CLOUD_V2_FAST_WAKE_ENABLED).
  describe("an address that refuses the dial", () => {
    const refusedAt = async (...ends: Array<"source" | "destination">) => {
      const t = await setup();
      await t.run(t.source); await t.run(t.destination);
      t.fake(t.source).files.set("a.md", "a");
      const { body } = await t.create(["a.md"]), refused = new Set(ends.map(end => t[end]));
      const dial: FileLinkDial = async (target, signal) => { if (refused.has(target.workspace.id)) throw new FileLinkTransient(true); return t.dial(target, signal); };
      // The provider names another address: the next dial goes through.
      const confirm = vi.fn(async (target: WorkerRoute) => { refused.delete(target.workspace.id); return "changed" as const; });
      const waits = async () => (await pool.query("SELECT extract(epoch FROM next_pass_at-clock_timestamp())::float AS seconds,failures FROM cloud_v2_file_links WHERE id=$1", [body.id])).rows[0];
      return { t, id: body.id as string, dial, confirm, waits };
    };
    it.each([[["destination"]], [["source"]], [["source", "destination"]]] as const)("is asked for again by the pass, and the next pass copies (%j)", async ends => {
      const { t, id, dial, confirm, waits } = await refusedAt(...ends);
      await t.tick(t.passes({ dial, confirm }));
      expect(confirm.mock.calls.map(([target]) => target.workspace.id)).toEqual(ends.map(end => t[end]));
      expect(confirm.mock.calls[0]![0]).toMatchObject({ url: "https://worker.example.test/", token: "synthetic-port-credential" });
      expect(t.fake(t.destination).writes).toEqual([]);
      const { seconds, failures } = await waits();
      expect(seconds).toBeGreaterThan(50); expect(seconds).toBeLessThanOrEqual(60); expect(failures).toBe(0);
      await t.due(id); await t.tick(t.passes({ dial, confirm }));
      expect(t.fake(t.destination).writes.map(write => write.path)).toEqual(["a.md"]);
      expect(confirm).toHaveBeenCalledTimes(ends.length);
    });
    it("is dialed again as before without the switch", async () => {
      const { t, dial, waits } = await refusedAt("destination");
      await t.tick(t.passes({ dial }));
      expect((await waits()).seconds).toBeGreaterThan(50);
      expect(t.fake(t.destination).writes).toEqual([]);
    });
    it("is not asked for when a connection broke instead", async () => {
      const { t, id, confirm } = await refusedAt("destination");
      t.fake(t.destination).beforeWrite = () => { throw new FileLinkTransient(); };
      await t.tick(t.passes({ confirm }));
      await t.due(id);
      await t.tick(t.passes({ dial: async () => { throw new FileLinkTransient(); }, confirm }));
      expect(confirm).not.toHaveBeenCalled();
    });
  });

  it("gives a link to one of two racing runners, and frees a crashed runner's link at its lease's end", async () => {
    const t = await setup();
    await t.run(t.source); await t.run(t.destination);
    t.fake(t.source).files.set("a.md", "a");
    const { body } = await t.create(["a.md"]);
    const [first, second] = await Promise.all([t.links.claim(4, 300_000), t.links.claim(4, 300_000)]);
    expect([...first, ...second].map(claim => claim.id)).toEqual([body.id]);
    const crashed = [...first, ...second][0]!;
    expect(await t.links.claim(4, 300_000)).toEqual([]);
    await pool.query("UPDATE cloud_v2_file_links SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [body.id]);
    const [taken] = await t.links.claim(4, 300_000);
    expect(taken?.id).toBe(body.id);
    // The crashed pass's writes are fenced by its pass id.
    expect(await t.links.settle(body.id, crashed.passId, [{ path: "a.md", confirmed: sha("a") }])).toBe(false);
    expect(await t.links.settleFolders(body.id, crashed.passId, [])).toBe(false);
    await t.links.finish(body.id, crashed.passId, { waiting: "git_busy", waitingEnd: "source", failures: 0, nextMs: 0, passed: true });
    expect((await pool.query("SELECT pass_id,waiting FROM cloud_v2_file_links WHERE id=$1", [body.id])).rows[0]).toEqual({ pass_id: taken!.passId, waiting: null });
    await t.passes().pass(body.id, taken!.passId);
    expect(t.fake(t.destination).files.get("a.md")).toBe("a");
    // Two passes of one person never run together.
    const third = await t.store.createWorkspace({ id: randomUUID(), organizationId: t.organizationId, creatorUserId: t.owner.id, name: "Third",
      repository: "example/third", branch: "work", baseBranch: "main", computerBuildId: null });
    await t.store.transition(third.id, ["creating"], "stopped"); await t.run(third.id);
    t.fake(t.source).files.set("b.md", "b");
    await t.call("", "POST", { source: { workspaceId: t.source }, destination: { workspaceId: third.id }, paths: ["b.md"] });
    await t.due(body.id);
    expect(await t.links.claim(4, 300_000)).toHaveLength(1);
  });

  it("refuses self links, duplicates, a destination another link writes, other people, other clients and the 21st link", async () => {
    const t = await setup();
    const { body } = await t.create(["a.md"]);
    expect((await t.call("", "POST", { source: { workspaceId: t.source }, destination: { workspaceId: t.source }, paths: ["a.md"] })).body.error.code)
      .toBe("file_link_self");
    expect((await t.create(["b.md"])).body.error.code).toBe("file_link_exists");
    expect((await t.call("", "POST", { source: { workspaceId: t.destination }, destination: { workspaceId: t.source }, paths: ["a.md"] })).status).toBe(201);
    // b.md of the destination becomes this link's; a reverse link may not write it in turn... nor may a third workspace's link.
    const third = await t.store.createWorkspace({ id: randomUUID(), organizationId: t.organizationId, creatorUserId: t.owner.id, name: "Third",
      repository: "example/third", branch: "work", baseBranch: "main", computerBuildId: null });
    await t.store.transition(third.id, ["creating"], "stopped");
    const intoDestination = await t.call("", "POST", { source: { workspaceId: third.id }, destination: { workspaceId: t.destination }, paths: ["a.md"] });
    expect(intoDestination).toMatchObject({ status: 409, body: { error: { code: "file_link_destination_in_use" } } });
    expect((await t.call(`/${body.id}/paths`, "POST", { add: ["c.md"] })).body.paths.map((path: { path: string }) => path.path)).toEqual(["a.md", "c.md"]);
    const other = await t.call("", "POST", { source: { workspaceId: third.id }, destination: { workspaceId: t.destination }, paths: ["d.md"] });
    expect(other.status).toBe(201);
    // A stopped link holds nothing; resuming it takes its files back only if nobody else writes them.
    await pool.query("UPDATE cloud_v2_file_links SET state='stopped',stop_code='conflict' WHERE id=$1", [other.body.id]);
    await pool.query("UPDATE cloud_v2_file_link_paths SET writing=false WHERE link_id=$1", [other.body.id]);
    expect((await t.call(`/${body.id}/paths`, "POST", { add: ["d.md"] })).status).toBe(200);
    expect((await t.call(`/${other.body.id}/resume`, "POST")).body.error.code).toBe("file_link_destination_in_use");
    expect((await t.call(`/${body.id}`, "GET", undefined, { "x-test-actor": t.other.id })).status).toBe(404);
    expect((await t.call("", "GET", undefined, { "x-test-client": "ios" })).status).toBe(401);
    expect((await t.call("", "POST", { source: { workspaceId: t.source }, destination: { workspaceId: t.destination }, paths: ["../x"] })).status).toBe(400);
    // The other member cannot link the owner's workspaces.
    expect((await t.call("", "POST", { source: { workspaceId: t.source }, destination: { workspaceId: third.id }, paths: ["e.md"] },
      { "x-test-actor": t.other.id })).status).toBe(404);
    await pool.query("UPDATE cloud_v2_file_links SET state='active',stop_code=NULL WHERE id=$1", [other.body.id]);
    const ids: string[] = [];
    for (let i = 0; i < 18; i++) {
      const extra = await t.store.createWorkspace({ id: randomUUID(), organizationId: t.organizationId, creatorUserId: t.owner.id, name: `Extra ${i}`,
        repository: `example/extra-${i}`, branch: "work", baseBranch: "main", computerBuildId: null });
      // Past the route's creation rate (10 in 10 minutes): straight to the store, which holds the cap.
      const made = t.links.create(t.owner, { source: { workspaceId: t.source }, destination: { workspaceId: extra.id }, paths: ["a.md"] });
      if (i < 17) ids.push((await made).id);
      else await expect(made).rejects.toMatchObject({ code: "file_link_limit" });
    }
    expect((await t.call("")).body.links).toHaveLength(20);
  });

  it("copies a folder as it grows and shrinks, and says what of it isn't copied", async () => {
    const t = await setup();
    await t.run(t.source); await t.run(t.destination);
    const from = t.fake(t.source), to = t.fake(t.destination);
    for (const name of ["docs/a.md", "docs/deep/b.md", "docs/[id].tsx", "docs-other/c.md", "docs/image.png"]) from.files.set(name, name.endsWith("png") ? null : name);
    from.refused = ["docs/end."];
    const { body } = await t.create([], {}, ["docs"]);
    expect(body.paths).toEqual([]);
    await t.tick();
    expect([...to.files.keys()].sort()).toEqual(["docs/[id].tsx", "docs/a.md", "docs/deep/b.md"]);
    // The listing's grant names the folder; the reads' and writes' name each file.
    expect(from.listed[0]).toMatchObject({ folders: ["docs"], claims: { role: "source", linkId: body.id, pathsSha256: sha(fileLinkFoldersDigestInput(["docs"])) } });
    expect(from.opened[0]!.claims.pathsSha256).toBe(sha(fileLinkPathsDigestInput(["docs/a.md", "docs/deep/b.md", "docs/[id].tsx", "docs/image.png"])));
    expect(to.listed).toEqual([]);
    expect(await t.status(body.id)).toMatchObject({ files: [], folders: [{ path: "docs", files: 3, pending: 0, reason: null }],
      skipped: [{ path: "docs/image.png", reason: "not_text" }, { path: "docs/end.", reason: "name" }] });

    from.files.set("docs/new.md", "new"); from.files.delete("docs/a.md");
    await t.again(body.id);
    // Deleted in the source: it leaves the link, stays at the destination and isn't listed as missing.
    expect(to.files.get("docs/new.md")).toBe("new");
    expect(to.files.get("docs/a.md")).toBe("docs/a.md");
    const after = await t.status(body.id);
    expect(after.folders).toEqual([{ path: "docs", files: 3, pending: 0, reason: null }]);
    expect(after.skipped.map((skip: { path: string }) => skip.path)).not.toContain("docs/a.md");
    // Back with another text, as after a branch switched there and back: the link's own copy is still its to replace.
    from.files.set("docs/a.md", "a, back");
    await t.again(body.id);
    expect(to.files.get("docs/a.md")).toBe("a, back");
    // Edited at the destination while it was away: that text stays.
    from.files.delete("docs/a.md"); await t.again(body.id);
    to.files.set("docs/a.md", "the person's"); from.files.set("docs/a.md", "a, once more");
    await t.again(body.id);
    expect(to.files.get("docs/a.md")).toBe("the person's");
    expect((await t.status(body.id)).skipped).toContainEqual({ path: "docs/a.md", reason: "conflict" });
  });

  it("leaves out a folder that is a link, is gone or holds too many files, copies the rest, and goes on by itself", async () => {
    const t = await setup();
    await t.run(t.source); await t.run(t.destination);
    const from = t.fake(t.source), to = t.fake(t.destination), fill = (folder: string, files: number) => { for (let i = 0; i < files; i++) from.files.set(`${folder}/${i}.md`, "x"); };
    from.files.set("named.md", "n"); from.files.set("linked/a.md", "a"); from.symbolic.add("linked");
    fill("large", 499); fill("small", 2); from.refused = ["small/end."];
    const { body } = await t.create(["named.md"], {}, ["gone", "large", "linked", "small"]);
    await t.tick();
    // 1 named file and 499 of the first folder are the link's 500: "small" waits, whole, for room.
    expect(to.files.size).toBe(500);
    expect((await t.status(body.id)).folders).toEqual([{ path: "gone", files: 0, pending: 0, reason: "missing" }, { path: "large", files: 499, pending: 0, reason: null },
      { path: "linked", files: 0, pending: 0, reason: "symbolic_link" }, { path: "small", files: 0, pending: 0, reason: "too_many_files" }]);
    fill("large", 501); from.files.set("large/0.md", "changed");
    await t.again(body.id);
    expect(to.files.get("large/0.md")).toBe("x");
    expect((await t.status(body.id)).folders).toMatchObject([{ reason: "missing" }, { path: "large", files: 0, reason: "too_many_files" }, {}, { path: "small", files: 2, reason: null }]);
    for (let i = 100; i < 501; i++) from.files.delete(`large/${i}.md`);
    from.symbolic.clear(); from.files.set("gone/b.md", "b");
    await t.again(body.id);
    expect(to.files.get("large/0.md")).toBe("changed");
    expect(await t.status(body.id)).toMatchObject({ folders: [{ files: 1, reason: null }, { files: 100, reason: null }, { files: 1, reason: null }, { files: 2, reason: null }],
      skipped: [{ path: "small/end.", reason: "name" }] });
    // Rows of files long gone don't add up.
    expect((await t.paths(body.id)).length).toBeLessThanOrEqual(1000);
  }, 30_000);

  it("refuses a second link into the same place, one folder inside the other included, also for two requests at once", async () => {
    const t = await setup(), third = await t.another("third");
    const into = (paths: string[], folders: string[] = []) => t.create(paths, { source: { workspaceId: third } }, folders);
    const refused = { status: 409, body: { error: { code: "file_link_destination_in_use" } } };
    const { body } = await t.create(["readme.md"], {}, ["src/app"]);
    for (const [paths, folders] of [[[], ["src/app"]], [[], ["src"]], [[], ["src/app/pages"]], [["src/app/a.ts"], []], [["src/app"], []], [["readme.md"], []]])
      expect(await into(paths!, folders)).toMatchObject(refused);
    const other = await into(["src/apps.md"], ["src/app2"]);
    expect(other.status).toBe(201);
    const add = (id: string, change: object) => t.call(`/${id}/paths`, "POST", change);
    expect(await add(other.body.id, { addFolders: ["src"] })).toMatchObject(refused);
    const raced = await Promise.all([add(body.id, { addFolders: ["lib"] }), add(other.body.id, { addFolders: ["lib/inner"] })]);
    expect(raced.map(reply => reply.status).sort()).toEqual([200, 409]);
    // A stopped link holds no place, and takes none back that another link writes now.
    const claim = (await t.links.claim(4, 300_000)).length;
    expect(claim).toBe(0);
    await pool.query("UPDATE cloud_v2_file_links SET pass_id=gen_random_uuid(),lease_until=clock_timestamp()+interval '1 minute' WHERE id=$1", [other.body.id]);
    const passId = (await pool.query("SELECT pass_id FROM cloud_v2_file_links WHERE id=$1", [other.body.id])).rows[0].pass_id;
    await t.links.stop(other.body.id, passId, "access_changed", "source");
    expect((await t.status(other.body.id)).stop).toEqual({ code: "access_changed", path: null, end: "source" });
    expect((await add(body.id, { addFolders: ["src/app2/deep"] })).status).toBe(200);
    expect(await t.call(`/${other.body.id}/resume`, "POST")).toMatchObject(refused);
  });

  it("keeps each file once in a link: a folder takes over what lies in it", async () => {
    const t = await setup();
    await t.run(t.source); await t.run(t.destination);
    t.fake(t.source).files.set("docs/a.md", "a"); t.fake(t.source).files.set("docs/deep/b.md", "b");
    const { body } = await t.create(["docs/a.md"], {}, ["docs/deep"]);
    await t.tick();
    const change = (value: object) => t.call(`/${body.id}/paths`, "POST", value, { "x-zeros-client-features": "file-link-status-v1" });
    expect((await change({ addFolders: ["docs", "docs/deep"], add: ["docs/a.md"] })).body).toMatchObject({ files: [], folders: [{ path: "docs", files: 2, pending: 0 }] });
    expect((await change({ add: ["docs/a.md"], addFolders: ["docs/deep"] })).body).toMatchObject({ files: [], folders: [{ path: "docs" }] });
    // The digests came along: nothing is written again, and an edit is the link's to copy.
    t.fake(t.source).files.set("docs/a.md", "a2");
    await t.again(body.id);
    expect(t.fake(t.destination).writes.map(write => write.path)).toEqual(["docs/a.md", "docs/deep/b.md", "docs/a.md"]);
    expect((await change({ remove: ["docs/a.md"] })).body.error.code).toBe("file_link_in_folder");
    expect((await change({ removeFolders: ["docs"] })).body.error.code).toBe("file_link_paths_empty");
    expect((await change({ removeFolders: ["docs"], add: ["docs/a.md"] })).body).toMatchObject({ folders: [], files: [{ path: "docs/a.md", status: "pending" }] });
  });

  it("keeps both texts when two folders are linked in both directions and both sides changed", async () => {
    const t = await setup();
    await t.run(t.source); await t.run(t.destination);
    t.fake(t.source).files.set("docs/a.md", "a"); t.fake(t.source).files.set("docs/b.md", "b");
    const there = (await t.create([], {}, ["docs"])).body.id;
    const back = await t.call("", "POST", { source: { workspaceId: t.destination }, destination: { workspaceId: t.source }, folders: ["docs"] });
    expect(back.status).toBe(201);
    const both = async () => { for (const id of [there, back.body.id, there, back.body.id]) await t.again(id); };
    await both();
    t.fake(t.source).files.set("docs/a.md", "changed in the source");
    t.fake(t.destination).files.set("docs/b.md", "changed at the destination");
    await both();
    for (const worker of [t.fake(t.source), t.fake(t.destination)]) expect(Object.fromEntries(worker.files)).toEqual({ "docs/a.md": "changed in the source", "docs/b.md": "changed at the destination" });
    for (const id of [there, back.body.id]) expect((await t.status(id)).skipped).toEqual([]);
    t.fake(t.source).files.set("docs/a.md", "mine"); t.fake(t.destination).files.set("docs/a.md", "yours");
    await both();
    expect([t.fake(t.source).files.get("docs/a.md"), t.fake(t.destination).files.get("docs/a.md")]).toEqual(["mine", "yours"]);
    for (const id of [there, back.body.id]) expect((await t.status(id)).skipped).toEqual([{ path: "docs/a.md", reason: "conflict" }]);
  });

  it("brings a file changed before it was linked, only where the other workspace still has what the source's branch began with", async () => {
    const t = await setup();
    await t.run(t.source); await t.run(t.destination);
    const here = t.fake(t.source), there = t.fake(t.destination);
    for (const [name, now, began, other] of [["changed", "new", "begin", "begin"], ["both", "new", "begin", "mine"], ["newer-main", "new", "begin", "begin, then main"],
      ["added-in-both", "new", undefined, "mine"], ["equal", "same", "begin", "same"], ["added", "new", undefined, undefined]] as const) {
      here.files.set(`src/${name}.ts`, now);
      if (began !== undefined) here.began.set(`src/${name}.ts`, began);
      if (other !== undefined) there.files.set(`src/${name}.ts`, other);
    }
    const id = (await t.create([], {}, ["src"])).body.id;
    await t.tick();
    expect(there.writes).toEqual([{ path: "src/added.ts", mirrorText: "new", expectedMissing: true }, { path: "src/changed.ts", mirrorText: "new", expectedSha256: sha("begin") }]);
    const kept = ["src/added-in-both.ts", "src/both.ts", "src/newer-main.ts"];
    expect((await t.status(id)).skipped).toEqual(kept.map(path => ({ path, reason: "conflict" })));
    // Asked once for each file that differs, of the source only.
    expect(here.startReads).toEqual([["src/added-in-both.ts", "src/both.ts", "src/changed.ts", "src/newer-main.ts"]]);
    here.files.set("src/changed.ts", "newer"); here.files.set("src/both.ts", "newer");
    await t.again(id);
    expect(there.files.get("src/changed.ts")).toBe("newer"); expect(there.files.get("src/both.ts")).toBe("mine");
    // Once copied it is the link's no longer than nobody changes it there, the text it began with included.
    there.files.set("src/changed.ts", "begin");
    await t.again(id);
    expect(there.files.get("src/changed.ts")).toBe("begin");
    expect((await t.status(id)).skipped.map((file: { path: string }) => file.path)).toEqual(["src/added-in-both.ts", "src/both.ts", "src/changed.ts", "src/newer-main.ts"]);
    expect(here.startReads).toHaveLength(1); expect(there.startReads).toEqual([]);
  });

  it("brings such a file after a first write that never arrived, and leaves it with a source that can't say what it began with", async () => {
    const t = await setup();
    await t.run(t.source); await t.run(t.destination);
    const here = t.fake(t.source), there = t.fake(t.destination);
    here.files.set("a.md", "new"); here.began.set("a.md", "begin"); there.files.set("a.md", "begin");
    const id = (await t.create(["a.md"])).body.id;
    there.beforeWrite = () => { throw new FileLinkTransient(); };
    await t.tick();
    expect(there.files.get("a.md")).toBe("begin");
    there.beforeWrite = undefined;
    await t.again(id);
    expect(there.files.get("a.md")).toBe("new");
    expect(await t.paths(id)).toEqual([{ path: "a.md", confirmed: sha("new"), sending: null, writing: true }]);

    here.folders = false; here.files.set("b.md", "new"); here.began.set("b.md", "begin"); there.files.set("b.md", "begin");
    await t.call(`/${id}/paths`, "POST", { add: ["b.md"] });
    await t.again(id);
    expect((await t.status(id)).files).toEqual([{ path: "a.md", status: "confirmed", reason: null }, { path: "b.md", status: "skipped", reason: "conflict" }]);
  });

  it("leaves a file deleted or renamed in one of two folders linked in both directions where the person put it", async () => {
    const t = await setup();
    await t.run(t.source); await t.run(t.destination);
    const here = t.fake(t.source).files, there = t.fake(t.destination).files;
    here.set("docs/a.md", "a"); here.set("docs/old.md", "text"); here.set("one-way.md", "o");
    const to = (await t.create(["one-way.md"], {}, ["docs"])).body.id;
    const back = (await t.call("", "POST", { source: { workspaceId: t.destination }, destination: { workspaceId: t.source }, folders: ["docs"] })).body.id;
    const both = async () => { for (const id of [to, back, to, back]) await t.again(id); };
    await both();
    here.delete("docs/a.md"); here.delete("docs/old.md"); here.set("docs/new.md", "text");
    await both();
    expect([...here.keys()].sort()).toEqual(["docs/new.md", "one-way.md"]);
    expect([...there.keys()].sort()).toEqual(["docs/a.md", "docs/new.md", "docs/old.md", "one-way.md"]);
    for (const id of [to, back]) expect((await t.status(id)).skipped).toEqual([]);
    // Changed there since: it comes back. And a file linked in one direction only is copied again, as before.
    there.set("docs/a.md", "changed there"); there.delete("one-way.md");
    await both();
    expect(here.get("docs/a.md")).toBe("changed there");
    expect(there.get("one-way.md")).toBe("o");
  });

  it("needs both workspaces on file-link-v2 for a folder, a new name or more than 100 files, and nothing more for the rest", async () => {
    const t = await setup();
    await t.run(t.source); await t.run(t.destination);
    t.fake(t.source).files.set("a.md", "a"); t.fake(t.source).files.set("[id].tsx", "id"); t.fake(t.source).files.set("docs/b.md", "b");
    const { body } = await t.create(["a.md"]);
    for (const older of [t.source, t.destination]) {
      t.fake(older).folders = false;
      const change = (value: object) => t.call(`/${body.id}/paths`, "POST", value);
      t.fake(t.source).files.set("a.md", `a for ${older}`);
      await t.again(body.id);
      expect(t.fake(t.destination).files.get("a.md")).toBe(`a for ${older}`);
      const many = Array.from({ length: 100 }, (_, index) => `${index}.md`);
      for (const [add, remove] of [[{ addFolders: ["docs"] }, { removeFolders: ["docs"] }], [{ add: ["[id].tsx"] }, { remove: ["[id].tsx"] }], [{ add: many }, { remove: many }]]) {
        const writes = t.fake(t.destination).writes.length;
        await change(add!); await t.again(body.id);
        expect(await t.status(body.id)).toMatchObject({ waiting: "worker_unsupported", waitingEnd: older === t.source ? "source" : "destination" });
        expect(t.fake(t.destination).writes).toHaveLength(writes);
        await change(remove!); await t.again(body.id);
        expect((await t.status(body.id)).waiting).toBeNull();
      }
      t.fake(older).folders = true;
    }
  });

  it("leaves one changing file for the next pass and copies the others", async () => {
    const t = await setup();
    await t.run(t.source); await t.run(t.destination);
    for (const name of ["a.md", "b.md", "c.md"]) t.fake(t.source).files.set(name, name);
    const { body } = await t.create(["a.md", "b.md", "c.md"]);
    t.fake(t.source).unsettled = "a.md"; t.fake(t.destination).unsettled = "b.md";
    await t.tick();
    expect([...t.fake(t.destination).files.keys()]).toEqual(["c.md"]);
    expect((await t.status(body.id)).files.map((file: { status: string }) => file.status)).toEqual(["pending", "pending", "confirmed"]);
    t.fake(t.source).unsettled = undefined; t.fake(t.destination).unsettled = undefined;
    await t.again(body.id);
    expect(t.fake(t.destination).files.size).toBe(3);
  });

  it("waits for an archived workspace and ends with a deleted one", async () => {
    const t = await setup();
    await t.run(t.source); await t.run(t.destination);
    t.fake(t.source).files.set("a.md", "a");
    const { body } = await t.create(["a.md"]);
    await pool.query("UPDATE cloud_v2_workspaces SET archived_at=clock_timestamp() WHERE id=$1", [t.destination]);
    await t.again(body.id);
    expect(t.dials).toEqual([]);
    expect(await t.status(body.id)).toMatchObject({ state: "active", waiting: "waiting_destination" });
    await t.call(`/${body.id}/pause`, "POST");
    expect((await t.call(`/${body.id}/resume`, "POST")).body).toMatchObject({ state: "active", waiting: "waiting_destination" });
    await pool.query("UPDATE cloud_v2_workspaces SET archived_at=NULL WHERE id=$1", [t.destination]);
    await t.again(body.id);
    expect(t.fake(t.destination).files.get("a.md")).toBe("a");
    await t.halt(t.source);
    await pool.query("UPDATE cloud_v2_workspaces SET state='deleting' WHERE id=$1", [t.source]);
    await t.again(body.id);
    expect((await t.call(`/${body.id}`)).body).toMatchObject({ state: "stopped", stop: { code: "access_changed", path: null } });
  });

  it("stops when the person's staff role ends, and can still be removed then", async () => {
    const t = await setup();
    await t.run(t.source); await t.run(t.destination);
    t.fake(t.source).files.set("a.md", "a");
    const { body } = await t.create(["a.md"]);
    await t.again(body.id);
    expect(t.fake(t.destination).files.get("a.md")).toBe("a");
    t.fake(t.source).files.set("a.md", "b");
    // Another role moves the account's revision, so the person's next request signs in with it.
    t.owner.accountRevision = Number((await pool.query("UPDATE users SET staff_role=NULL WHERE id=$1 RETURNING auth_revision", [t.owner.id])).rows[0].auth_revision);
    await t.again(body.id);
    expect(t.fake(t.destination).files.get("a.md")).toBe("a");
    expect((await pool.query("SELECT state,stop_code FROM cloud_v2_file_links WHERE id=$1", [body.id])).rows).toEqual([{ state: "stopped", stop_code: "access_changed" }]);
    expect((await t.call(`/${body.id}/resume`, "POST")).status).toBe(403);
    expect((await t.call(`/${body.id}`, "DELETE")).status).toBe(204);
    expect(t.fake(t.destination).files.get("a.md")).toBe("a");
  });

  it("stands still while connections are paused, and goes on by itself afterwards", async () => {
    const t = await setup(), pause = (paused: boolean) => pool.query("INSERT INTO remote_access_pause(paused) VALUES($1) ON CONFLICT (singleton) DO UPDATE SET paused=excluded.paused", [paused]);
    await t.run(t.source); await t.run(t.destination);
    t.fake(t.source).files.set("a.md", "a");
    const { body } = await t.create(["a.md"]);
    await t.again(body.id);
    t.fake(t.source).files.set("a.md", "b");
    await pause(true);
    await t.again(body.id);
    expect(t.fake(t.destination).files.get("a.md")).toBe("a");
    expect((await t.call(`/${body.id}`)).body).toMatchObject({ state: "active" });
    expect((await t.call(`/${body.id}/paths`, "POST", { add: ["b.md"] })).status).toBe(503);
    await pause(false);
    await t.again(body.id);
    expect(t.fake(t.destination).files.get("a.md")).toBe("b");
  });

  it("a link never wakes a workspace, and its passes don't count as activity", async () => {
    const t = await setup();
    await t.run(t.source); await t.run(t.destination);
    t.fake(t.source).files.set("docs/a.md", "a");
    const rows = async () => (await pool.query("SELECT * FROM cloud_v2_workspaces WHERE id=ANY($1::uuid[]) ORDER BY id", [[t.source, t.destination]])).rows;
    const { body } = await t.create([], {}, ["docs"]), before = await rows();
    await t.tick();
    expect(t.fake(t.destination).files.get("docs/a.md")).toBe("a");
    expect(await rows()).toEqual(before);
    await t.halt(t.destination);
    const stopped = await rows();
    await t.again(body.id);
    expect(await rows()).toEqual(stopped);
  });

  it("writes nothing of a folder taken out of the link, or after access is lost, while its files are copied", async () => {
    const t = await setup();
    await t.run(t.source); await t.run(t.destination);
    for (const name of ["docs/a.md", "docs/b.md", "keep/c.md"]) t.fake(t.source).files.set(name, name);
    const { body } = await t.create([], {}, ["docs", "keep"]);
    const original = t.links.settleFolders.bind(t.links);
    vi.spyOn(t.links, "settleFolders").mockImplementationOnce(async (...args) => {
      await t.links.changePaths(t.owner, body.id, { removeFolders: ["docs"] });
      return original(...args);
    });
    await t.again(body.id);
    expect([...t.fake(t.destination).files.keys()]).toEqual(["keep/c.md"]);
    await t.links.changePaths(t.owner, body.id, { addFolders: ["docs"] });
    t.fake(t.destination).beforeWrite = async params => {
      if (params.path === "docs/a.md") await pool.query("UPDATE cloud_v2_workspaces SET execution_mode='active' WHERE id=$1", [t.source]);
    };
    await t.again(body.id);
    expect(t.fake(t.destination).files.has("docs/b.md")).toBe(false);
    expect((await t.call(`/${body.id}`)).body.stop).toEqual({ code: "access_changed", path: null });
  });

  it("takes a folder up again after a pass that ended halfway", async () => {
    const t = await setup();
    await t.run(t.source); await t.run(t.destination);
    for (const name of ["docs/a.md", "docs/b.md", "docs/c.md"]) t.fake(t.source).files.set(name, name);
    const { body } = await t.create([], {}, ["docs"]);
    t.fake(t.destination).beforeWrite = params => { if (params.path === "docs/b.md") throw new FileLinkTransient(); };
    await t.tick();
    expect((await t.status(body.id)).folders).toEqual([{ path: "docs", files: 3, pending: 2, reason: null }]);
    t.fake(t.destination).beforeWrite = undefined;
    await t.again(body.id);
    expect(t.fake(t.destination).writes.map(write => write.path)).toEqual(["docs/a.md", "docs/b.md", "docs/c.md"]);
    expect((await t.status(body.id)).folders).toEqual([{ path: "docs", files: 3, pending: 0, reason: null }]);
  });

  it("lists a link with a folder, new names and more than 100 files for a released reader", async () => {
    const t = await setup();
    await t.run(t.source); await t.run(t.destination);
    for (let i = 0; i < 120; i++) t.fake(t.source).files.set(`docs/${i}.md`, "x");
    t.fake(t.source).files.set("[id].tsx", "x");
    const { body } = await t.create(["[id].tsx"], {}, ["docs"]);
    await t.tick();
    const { links } = FileLinkListSchema.parse((await t.call("")).body);
    expect(links).toMatchObject([{ id: body.id, state: "active", waiting: null, stop: null }]);
    expect(links[0]!.paths).toHaveLength(100);
    expect(links[0]!.paths.every(path => path.path.startsWith("docs/") && path.status === "confirmed")).toBe(true);
    expect((await t.call("", "GET", undefined, { "x-zeros-client-features": "other, file-link-status-v1" })).body.links[0].folders).toMatchObject([{ path: "docs", files: 120 }]);
  });

  it("names a repository exactly for a workspace of several, and stops when it leaves that folder or the workspace is shared", async () => {
    const t = await setup();
    await pool.query("UPDATE cloud_v2_workspaces SET checkout_path='zeros-app/project', folder='zeros-app' WHERE id=$1", [t.source]);
    await pool.query("UPDATE cloud_v2_workspace_repositories SET folder='project',repository_id=42 WHERE workspace_id=$1 AND position=0", [t.source]);
    await pool.query(`INSERT INTO cloud_v2_workspace_repositories (workspace_id, position, repository, repository_id, folder, branch, base_branch)
      VALUES ($1, 1, 'example/api', 43, 'api', 'main', 'main')`, [t.source]);
    expect((await t.create(["a.md"])).body.error.code).toBe("file_link_repository_required");
    expect((await t.create(["a.md"], { source: { repository: { position: 1, repositoryId: "43", folder: "api" } },
      destination: { repository: { position: 0, repositoryId: "42", folder: "project" } } })).body.error.code)
      .toBe("file_link_repository_invalid");
    const api = { position: 1, repositoryId: "43", folder: "api" };
    const { body } = await t.create(["a.md"], { source: { repository: api } });
    expect(body.source).toEqual({ workspaceId: t.source, repository: api });
    // A link within one workspace between its own repositories is allowed.
    expect((await t.call("", "POST", { source: { workspaceId: t.source, repository: api },
      destination: { workspaceId: t.source, repository: { position: 0, repositoryId: "42", folder: "project" } }, paths: ["a.md"] })).status).toBe(201);
    await t.run(t.source); await t.run(t.destination);
    t.fake(t.source).files.set("a.md", "a");
    await pool.query("UPDATE cloud_v2_workspace_repositories SET folder='api-renamed' WHERE workspace_id=$1 AND position=1", [t.source]);
    await t.tick();
    expect((await t.call(`/${body.id}`)).body.stop).toEqual({ code: "repository_changed", path: null });
    expect((await t.status(body.id)).stop.end).toBe("source");
    await pool.query("UPDATE cloud_v2_workspace_repositories SET folder='api' WHERE workspace_id=$1 AND position=1", [t.source]);
    expect((await t.call(`/${body.id}/resume`, "POST")).status).toBe(200);
    await pool.query("UPDATE cloud_v2_workspaces SET execution_mode='active' WHERE id=$1", [t.destination]);
    // One pass per person per tick: the link between the source's own repositories goes first.
    await t.tick(); await t.tick();
    expect((await t.call(`/${body.id}`)).body.stop).toEqual({ code: "access_changed", path: null });
    expect((await t.status(body.id)).stop.end).toBe("destination");
  });

  it("leaves no rows behind when a workspace, the person or the organization is deleted", async () => {
    const t = await setup();
    await t.create(["a.md"]);
    await t.call("", "POST", { source: { workspaceId: t.destination }, destination: { workspaceId: t.source }, paths: ["b.md"] });
    const count = async () => (await pool.query("SELECT (SELECT count(*) FROM cloud_v2_file_links)::int AS links, (SELECT count(*) FROM cloud_v2_file_link_paths)::int AS paths")).rows[0];
    expect(await count()).toEqual({ links: 2, paths: 2 });
    await pool.query("DELETE FROM cloud_v2_workspaces WHERE id=$1", [t.destination]);
    expect(await count()).toEqual({ links: 0, paths: 0 });
    const third = await t.store.createWorkspace({ id: randomUUID(), organizationId: t.organizationId, creatorUserId: t.owner.id, name: "Third",
      repository: "example/third", branch: "work", baseBranch: "main", computerBuildId: null });
    await t.call("", "POST", { source: { workspaceId: t.source }, destination: { workspaceId: third.id }, paths: ["a.md"] });
    expect((await count()).links).toBe(1);
    await pool.query("DELETE FROM organizations WHERE id=$1", [t.organizationId]).catch(() => pool.query("DELETE FROM users WHERE id=$1", [t.owner.id]));
    expect(await count()).toEqual({ links: 0, paths: 0 });
  });
  it("forgets a link 30 days after one of its workspaces was deleted, also a paused one, and no other", async () => {
    const t = await setup();
    const third = await t.store.createWorkspace({ id: randomUUID(), organizationId: t.organizationId, creatorUserId: t.owner.id, name: "Third",
      repository: "example/third", branch: "work", baseBranch: "main", computerBuildId: null });
    const { body } = await t.create(["a.md"]);
    await t.call(`/${body.id}/pause`, "POST");
    const other = (await t.call("", "POST", { source: { workspaceId: t.source }, destination: { workspaceId: third.id }, paths: ["a.md"] })).body.id;
    const left = async () => (await pool.query("SELECT DISTINCT link_id AS id FROM cloud_v2_file_link_paths")).rows.map(row => row.id).sort();
    const deleted = (days: number) => pool.query("UPDATE cloud_v2_workspaces SET state='deleted',updated_at=now()-make_interval(days => $2) WHERE id=$1", [t.destination, days]);
    for (const days of [0, 29]) { await deleted(days); await purgeRemoved(pool); expect(await left()).toEqual([body.id, other].sort()); }
    await deleted(31);
    await purgeRemoved(pool);
    expect(await left()).toEqual([other]);
    expect((await pool.query("SELECT id FROM cloud_v2_file_links")).rows).toEqual([{ id: other }]);
  });

  it.each([true, false])("asks the provider under a key of its own for a refused address, in a pass and in the relay, only with CLOUD_V2_FAST_WAKE_ENABLED (%s)", async fastWake => {
    const f = await executionFixture(pool, { lifecycle: true, relay: true, fileLinks: true, fastWake });
    try {
      const { confirm } = (f.cp.fileLinkPasses as unknown as { deps: FileLinkPassDeps }).deps, { reroute } = (f.cp.connections as unknown as { deps: CloudV2RelayDeps }).deps;
      const target = { workspace: { id: f.workspace.id, state: "running", boatSandboxId: "bx_fixture1234" }, url: "https://stored-41783.on.boat.dev", token: "synthetic-port-token",
        bootId: f.boot, accessEpoch: "1", workerTokenHash: "a".repeat(64) } as unknown as WorkerRoute;
      const asked = vi.spyOn(f.cp.compute, "hostPort").mockResolvedValue({ url: target.url!, token: target.token! });
      expect(typeof confirm === "function").toBe(fastWake);
      if (confirm) expect(await confirm(target)).toBe("same");
      expect(await reroute!(target)).toBe(true); expect(await reroute!(target)).toBe(true);
      const keys = asked.mock.calls.map(([, input]) => input.key);
      if (fastWake) { expect(new Set(keys).size).toBe(3); for (const key of keys) expect(key).toMatch(/^bx_fixture1234:host:41783:.{36}$/); }
      else expect(keys).toEqual([undefined, undefined]);
      // No answer leaves the relay with the address it has.
      asked.mockRejectedValue(new Error("synthetic provider outage"));
      expect(await reroute!(target).catch(() => false)).toBe(false);
    } finally { await f.close(); }
  });

  it("builds nothing of connected computers with the flags off, nor in Alpha without their switch: no route answers", async () => {
    const f = await localCommandsFixture(pool);
    const signing = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "der" }).toString("base64");
    const config = (flags: boolean, preview: boolean, connected: boolean) => ({ github: null, deploymentChannel: "alpha", inviteLinkBase: "https://app.example.test/invite",
      cloudAgentCredentials: { settingsSecretKeyV1: Buffer.alloc(32, 7).toString("base64url") },
      ...(preview ? { previewWorkOS: { id: "preview", proof: "synthetic-proof", appOrigin: "https://app.example.test" } } : {}),
      ...(connected ? { remoteMachines: { secrets: [] } } : {}),
      cloudV2: { boat: { apiKey: "synthetic-boat-credential" }, apiUrl: "https://api.example.test", realtimeUrl: "https://rt.example.test",
        workerSigningKey: signing, promptOutbox: true, ...(flags ? { fileLinks: true, devicePairing: true, deviceCommands: true, workspaceCommands: true } : {}),
        runtime: { sha256: "b".repeat(64), store: { endpoint: "https://store.example.test", bucket: "fixture", accessKeyId: "fixture", secretAccessKey: "fixture" } } },
    } as unknown as Config);
    for (const [flags, preview, connected, built] of [[false, true, false, false], [false, false, true, false], [true, false, false, false], [true, true, false, true], [true, false, true, true]] as const) {
      const cp = createCloudV2(config(flags, preview, connected), pool, { relay: false, lifecycle: false })!;
      try {
        const { fileLinks, deviceMachines, devicePairings, machinePasses, deviceApprovals } = cp.routes;
        expect([fileLinks, deviceMachines, devicePairings, machinePasses, deviceApprovals].map(Boolean)).toEqual(Array(5).fill(built));
        const app = new Hono();
        app.use("*", async (c, next) => { c.set("user", f.owner); await next(); });
        app.route("/", createCloudV2Routes(cp.routes));
        for (const path of ["file-links", "machines"]) expect((await app.request(`/v1/cloud-v2/${path}`)).status).toBe(built ? 200 : 404);
      } finally {
        cp.runtimeUpdates.close(); await cp.api.credentials.close(); await cp.loginChanges?.stop(); await cp.promptChanges?.stop(); await cp.receiptChanges?.stop();
        await cp.localCommandSignals.close(); await cp.stopLiveRecovery();
      }
    }
    await f.signals.close();
  });
});
