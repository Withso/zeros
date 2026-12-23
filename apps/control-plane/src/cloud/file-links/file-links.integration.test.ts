import { createHash, randomUUID } from "node:crypto";
import { Hono } from "hono";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AuthedUser } from "../../auth.js";
import { HttpError } from "../../authz.js";
import { generateKeyPairSync } from "node:crypto";
import type { Config } from "../../config.js";
import { createCloudV2 } from "../composition.js";
import { createCloudV2Routes } from "../routes.js";
import { localCommandsFixture } from "../local-commands/test-fixture.js";
import { CloudV2Store } from "../store.js";
import type { WorkerRoute } from "../worker-connection.js";
import { fileLinkPathOrder, fileLinkPathsDigestInput, type FileLinkReadEntry, type FileLinkReadResult, type FileLinkWriteParams, type FileLinkWriteResult } from "./contract.js";
import { CloudFileLinkPasses } from "./passes.js";
import { createCloudFileLinkRoutes } from "./routes.js";
import { CloudFileLinks } from "./store.js";
import { FileLinkTransient, FileLinkWorkerError, type FileLinkConnection, type FileLinkDial } from "./worker-session.js";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;

/** One workspace's worker as a link client sees it: text files (null for binary), paths that are links or special
 * files, git state, and hooks a test uses to act between a read and a write. `contentReads` counts reads that carried
 * content; digest reads carry none. */
type FakeWorker = { files: Map<string, string | null>; unsupported: Set<string>; supported: boolean; gitBusy: boolean; changing: boolean;
  opened: Array<{ role: string; claims: Record<string, unknown>; paths: string[] }>; reads: number; contentReads: number; writes: FileLinkWriteParams[];
  beforeContent?: () => void; beforeWrite?: (params: FileLinkWriteParams) => Promise<void> | void;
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
      if (!worker) workers.set(id, worker = { files: new Map(), unsupported: new Set(), supported: true, gitBusy: false, changing: false, opened: [], reads: 0,
        contentReads: 0, writes: [] });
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
      return { supported: worker.supported, close() {}, async open(grant, paths) {
        const claims = JSON.parse(Buffer.from(grant.split(".")[1]!, "base64url").toString()) as Record<string, unknown>;
        worker.opened.push({ role: String(claims.role), claims, paths: [...paths] });
        const read = async (requested: readonly string[], maxBytes: number | null): Promise<FileLinkReadResult> => {
          worker.reads++;
          if (maxBytes !== null) { worker.contentReads++; worker.beforeContent?.(); }
          if (worker.error) throw new FileLinkWorkerError(worker.error);
          if (worker.gitBusy) return { state: "git-busy" };
          if (worker.changing) return { state: "changing" };
          let used = 0;
          const files = requested.map((path, index): FileLinkReadEntry => {
            if (worker.unsupported.has(path)) return { path, kind: "unsupported" };
            const text = worker.files.get(path);
            if (text === undefined) return { path, kind: "missing" };
            if (text === null) return { path, kind: "binary", bytes: 10 };
            const bytes = Buffer.byteLength(text);
            if (maxBytes === null) return { path, kind: "text", bytes, sha256: sha(text) };
            if (index > 0 && used + bytes > maxBytes) return { path, kind: "deferred" };
            used += bytes;
            return { path, kind: "text", bytes, sha256: sha(text), content: text };
          });
          return { state: "ready", files };
        };
        return {
          digests: requested => read(requested, null),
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
    const create = (paths: string[], ends: { source?: object; destination?: object } = {}) =>
      call("", "POST", { source: { workspaceId: source, ...ends.source }, destination: { workspaceId: destination, ...ends.destination }, paths });
    /** One pass of every due link, as one tick does, then waits for them. */
    const tick = async (runner = passes()) => { const claimed = await runner.tick(); await runner.drain(); return claimed; };
    const due = (id: string) => pool.query("UPDATE cloud_v2_file_links SET next_pass_at=clock_timestamp() WHERE id=$1", [id]);
    const paths = async (id: string) => (await pool.query<{ path: string; confirmed: string | null; sending: string | null; writing: boolean }>(
      `SELECT path,encode(confirmed_sha256,'hex') AS confirmed,encode(sending_sha256,'hex') AS sending,writing FROM cloud_v2_file_link_paths
       WHERE link_id=$1 ORDER BY path COLLATE "C"`, [id])).rows;
    return { ...f, store, links, source, destination, run, halt, fake, workers, route, routeCalls, dial, dials, passes, call, create, tick, due, paths, boots };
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

  it("stops on a first pass whose destination differs, and creates a missing one", async () => {
    const t = await setup();
    await t.run(t.source); await t.run(t.destination);
    t.fake(t.source).files.set("a.md", "source a"); t.fake(t.source).files.set("b.md", "source b");
    t.fake(t.destination).files.set("b.md", "the person's own b");
    const { body } = await t.create(["a.md", "b.md"]);
    await t.tick();
    // The whole read is checked before anything of it is written.
    expect(t.fake(t.destination).writes).toEqual([]);
    expect(t.fake(t.destination).files.get("b.md")).toBe("the person's own b");
    const view = (await t.call(`/${body.id}`)).body;
    expect(view).toMatchObject({ state: "stopped", waiting: null, stop: { code: "conflict", path: "b.md" } });
    expect((await t.paths(body.id)).every(path => !path.writing)).toBe(true);
    // The person makes them equal and resumes: confirmed with no write, and a.md is created.
    t.fake(t.destination).files.set("b.md", "source b");
    expect((await t.call(`/${body.id}/resume`, "POST")).body).toMatchObject({ state: "active", stop: null });
    await t.tick();
    expect(t.fake(t.destination).writes).toEqual([{ path: "a.md", mirrorText: "source a", expectedMissing: true }]);
    expect((await t.call(`/${body.id}`)).body.paths.map((path: { status: string }) => path.status)).toEqual(["confirmed", "confirmed"]);
  });

  it("stops for a missing, binary or oversized source, and never propagates a deletion", async () => {
    const t = await setup();
    await t.run(t.source); await t.run(t.destination);
    t.fake(t.source).files.set("a.md", "a");
    const { body } = await t.create(["a.md"]);
    await t.tick();
    t.fake(t.source).files.delete("a.md");
    await t.due(body.id); await t.tick();
    expect((await t.call(`/${body.id}`)).body.stop).toEqual({ code: "missing_file", path: "a.md" });
    expect(t.fake(t.destination).files.get("a.md")).toBe("a");
    t.fake(t.source).files.set("a.md", null);
    await t.call(`/${body.id}/resume`, "POST"); await t.tick();
    expect((await t.call(`/${body.id}`)).body.stop).toEqual({ code: "not_text", path: "a.md" });
    // Deleting the link deletes its rows, never a file.
    expect((await t.call(`/${body.id}`, "DELETE")).status).toBe(204);
    expect((await t.call(`/${body.id}`)).status).toBe(404);
    expect(t.fake(t.destination).files.get("a.md")).toBe("a");
    expect((await pool.query("SELECT count(*)::int AS n FROM cloud_v2_file_link_paths")).rows[0].n).toBe(0);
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
    // After both reads and before the write: the source workspace is archived.
    t.fake(t.destination).beforeWrite = () => { throw new Error("written"); };
    const original = t.links.sending.bind(t.links);
    vi.spyOn(t.links, "sending").mockImplementationOnce(async (...args) => {
      await pool.query("UPDATE cloud_v2_workspaces SET archived_at=now() WHERE id=$1", [t.source]);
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
    expect((await t.call(`/${body.id}`)).body.stop).toEqual({ code: "conflict", path: "a.md" });
  });

  it("stops on a link or special file at either end, and when the destination's write finds one, writing nothing", async () => {
    const t = await setup();
    await t.run(t.source); await t.run(t.destination);
    t.fake(t.source).files.set("a.md", "a"); t.fake(t.source).files.set("b.md", "b");
    t.fake(t.source).unsupported.add("b.md");
    const { body } = await t.create(["a.md", "b.md"]);
    await t.tick();
    expect((await t.call(`/${body.id}`)).body).toMatchObject({ state: "stopped", stop: { code: "unsupported_file", path: "b.md" } });
    // Decided from both sides' digests before any content is read or anything written.
    expect(t.fake(t.source).contentReads).toBe(0);
    expect(t.fake(t.destination).writes).toEqual([]);
    t.fake(t.source).unsupported.clear();
    t.fake(t.destination).unsupported.add("a.md");
    await t.call(`/${body.id}/resume`, "POST"); await t.tick();
    expect((await t.call(`/${body.id}`)).body.stop).toEqual({ code: "unsupported_file", path: "a.md" });
    expect(t.fake(t.destination).writes).toEqual([]);
    // A folder of the target became a link between the digest read and the write: the worker refuses it.
    t.fake(t.destination).unsupported.clear();
    t.fake(t.destination).beforeWrite = params => { if (params.path === "a.md") t.fake(t.destination).unsupported.add("a.md"); };
    await t.call(`/${body.id}/resume`, "POST"); await t.tick();
    expect((await t.call(`/${body.id}`)).body.stop).toEqual({ code: "unsupported_file", path: "a.md" });
    expect(t.fake(t.destination).files.has("a.md")).toBe(false);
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
    const next = (await pool.query("SELECT next_pass_at - clock_timestamp() > interval '9 minutes' AS later FROM cloud_v2_file_links WHERE id=$1", [body.id])).rows[0];
    expect(next.later).toBe(true);
    t.fake(t.destination).supported = true;
    for (const side of [t.source, t.destination]) {
      t.fake(side).gitBusy = true;
      await t.due(body.id); await t.tick();
      expect((await t.call(`/${body.id}`)).body).toMatchObject({ state: "active", waiting: "git_busy" });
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

  it("stops after three passes in a row that the worker answered with an error", async () => {
    const t = await setup();
    await t.run(t.source); await t.run(t.destination);
    t.fake(t.source).files.set("a.md", "a");
    const { body } = await t.create(["a.md"]);
    t.fake(t.source).error = "FILE_LINK_REFUSED";
    for (let pass = 0; pass < 3; pass++) { await t.due(body.id); await t.tick(); }
    expect((await t.call(`/${body.id}`)).body.stop).toEqual({ code: "worker_error", path: null });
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
    expect(await t.links.confirm(body.id, crashed.passId, "a.md", sha("a"))).toBe(false);
    await t.links.finish(body.id, crashed.passId, { waiting: "git_busy", failures: 0, nextMs: 0, passed: true });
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
    await pool.query("UPDATE cloud_v2_workspace_repositories SET folder='api' WHERE workspace_id=$1 AND position=1", [t.source]);
    expect((await t.call(`/${body.id}/resume`, "POST")).status).toBe(200);
    await pool.query("UPDATE cloud_v2_workspaces SET execution_mode='active' WHERE id=$1", [t.destination]);
    // One pass per person per tick: the link between the source's own repositories goes first.
    await t.tick(); await t.tick();
    expect((await t.call(`/${body.id}`)).body.stop).toEqual({ code: "access_changed", path: null });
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
  it("builds nothing with the flag off or outside a Dev preview: no route answers", async () => {
    const f = await localCommandsFixture(pool);
    const signing = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "der" }).toString("base64");
    const config = (fileLinks: boolean, preview: boolean) => ({ github: null, deploymentChannel: "alpha", inviteLinkBase: "https://app.example.test/invite",
      cloudAgentCredentials: { settingsSecretKeyV1: Buffer.alloc(32, 7).toString("base64url") },
      ...(preview ? { previewWorkOS: { id: "preview", proof: "synthetic-proof", appOrigin: "https://app.example.test" } } : {}),
      cloudV2: { boat: { apiKey: "synthetic-boat-credential" }, apiUrl: "https://api.example.test", realtimeUrl: "https://rt.example.test",
        workerSigningKey: signing, ...(fileLinks ? { fileLinks: true } : {}),
        runtime: { sha256: "b".repeat(64), store: { endpoint: "https://store.example.test", bucket: "fixture", accessKeyId: "fixture", secretAccessKey: "fixture" } } },
    } as unknown as Config);
    for (const [fileLinks, preview, built] of [[false, true, false], [true, false, false], [true, true, true]] as const) {
      const cp = createCloudV2(config(fileLinks, preview), pool, { relay: false, lifecycle: false })!;
      try {
        expect(!!cp.routes.fileLinks).toBe(built);
        const app = new Hono();
        app.use("*", async (c, next) => { c.set("user", f.owner); await next(); });
        app.route("/", createCloudV2Routes(cp.routes));
        expect((await app.request("/v1/cloud-v2/file-links")).status).toBe(built ? 200 : 404);
      } finally {
        cp.runtimeUpdates.close(); await cp.api.credentials.close(); await cp.loginChanges?.stop(); await cp.promptChanges?.stop(); await cp.receiptChanges?.stop();
        await cp.localCommandSignals.close(); await cp.stopLiveRecovery();
      }
    }
    await f.signals.close();
  });
});
