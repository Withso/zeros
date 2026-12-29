import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resetMigratedTestDatabase } from "../test-database.js";
import { grantTestPro } from "../test-pro.js";
import { FakeBoat } from "./__fixtures__/boat-fake.js";
import { timedCommand } from "./command-time.js";
import { forkFirstCommand } from "./fork-start.js";
import { CloudV2Lifecycle, checkoutWarmupCommand, type CloudV2LifecycleDeps } from "./lifecycle.js";
import { CloudV2ReadyCopies, CloudV2ReadyCopyForks } from "./ready-copies.js";
import { installRuntimeCommand, switchOnLater } from "./runtime.js";
import { CloudV2Store } from "./store.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const COPIED = "c".repeat(40), NEWEST = "d".repeat(40);
const repositoryId = (repository: string) => BigInt(`0x${createHash("sha256").update(repository).digest("hex").slice(0, 12)}`).toString();
const ONE = ["withso/app"], THREE = ["withso/app", "withso/web", "acme/docs"];

/** What a create does between "the provider copies" and the worker's sign-in, call by call, with the real store and copies. */
database("a new workspace on a fork with CLOUD_V2_FAST_WAKE_ENABLED", () => {
  let pool: pg.Pool, store: CloudV2Store, boat: FakeBoat, copy: string, id: string, log: string[], warnings: string[];
  let refuse: Set<string>, lose: string | null, hold: Promise<void> | null;
  const org = randomUUID(), user = randomUUID(), project = randomUUID();
  const publicKeys = [generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString()];
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 6 }); });
  afterAll(async () => { await pool.end(); });

  const name = (repository: string) => repository.split("/")[1]!, folder = (repository: string) => `app/${name(repository)}`;
  async function made(repositories: string[], bases: Record<string, string> = {}, recorded = true) {
    await resetMigratedTestDatabase(pool);
    await pool.query("INSERT INTO users(id,email,display_name) VALUES ($1,$2,'Fixture')", [user, `${user}@example.test`]);
    await grantTestPro(pool, user);
    await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed) VALUES ($1,$2,'Fixture',$3,false,true)", [org, `org-${org}`, user]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES ($1,$2,'owner')", [org, user]);
    await pool.query("INSERT INTO cloud_projects (id, org_id, name, level, created_by) VALUES ($1,$2,'app','organization',$3)", [project, org, user]);
    boat = new FakeBoat();
    const machine = boat.stopped("copy", Object.fromEntries(repositories.map(repository => [`/home/user/${folder(repository)}/.git/HEAD`, COPIED])));
    copy = randomUUID(); id = randomUUID();
    await pool.query(`INSERT INTO cloud_v2_ready_copies (id, org_id, project_id, generation, state, idempotency_key, machine_id, stopped_at, result)
      VALUES ($1,$2,$3,1,'ready','fixture',$4,now(),$5)`, [copy, org, project, machine, JSON.stringify(repositories.map(repository => ({ repository, repositoryId: repositoryId(repository),
      branch: "main", commit: COPIED, checkoutFolder: folder(repository) })))]);
    await pool.query(`INSERT INTO cloud_v2_workspaces (id, org_id, creator_user_id, name, repository, branch, base_branch, state, project_id, checkout_path, folder)
      VALUES ($1,$2,$3,'w',$4,'zeros/w',$5,'creating',$6,$7,'app')`, [id, org, user, repositories[0], bases[repositories[0]!] ?? "main", project, folder(repositories[0]!)]);
    for (const [position, repository] of repositories.entries())
      await pool.query(`INSERT INTO cloud_v2_workspace_repositories (workspace_id, position, repository, repository_id, folder, branch, base_branch) VALUES ($1,$2,$3,$4,$5,'zeros/w',$6)
        ON CONFLICT (workspace_id, position) DO UPDATE SET repository_id=excluded.repository_id, folder=excluded.folder`,
        [id, position, repository, repositoryId(repository), name(repository), bases[repository] ?? "main"]);
    if (!recorded) await pool.query("UPDATE cloud_v2_ready_copies SET result=(SELECT jsonb_agg(e - 'checkoutFolder') FROM jsonb_array_elements(result) e)");
    log = []; warnings = []; refuse = new Set(); lose = null; hold = null;
    store = new CloudV2Store(pool);
    vi.spyOn(store, "workspaceImage").mockResolvedValue({ from: "base", prune: [], checkout: false });
    const rotate = store.rotateWorkerToken.bind(store), route = store.setWorkerRoute.bind(store);
    vi.spyOn(store, "rotateWorkerToken").mockImplementation(async (...args) => { log.push("new sign-in"); return rotate(...args); });
    vi.spyOn(store, "setWorkerRoute").mockImplementation(async (...args) => { const kept = await route(...args); log.push("address stored"); return kept; });
  }
  beforeEach(() => vi.restoreAllMocks());

  const kind = (command: string) => command.includes("echo zeros-fork-folder-ready") ? "first" : command.includes("zeros_fetch() {") || command.includes("zeros-checkouts-read") && command.includes("set +e") ? "fetch"
    : command.includes("restart zeros-worker.service") ? "sign-in" : command.includes("worker-auth.json") ? "install" : command.includes("diff-files") ? "warm-up"
      : command.includes(" fetch ") ? `fetch ${/home\/user\/app\/(\w+)/.exec(command)![1]}` : command.includes("zeros-checkouts-read") ? "look" : command.startsWith("rm -rf -- /tmp/zeros-command-input-") ? "clean" : "other";
  /** One look at the workspace. The log holds the provider's calls and the questions about rights in their order. */
  async function create(options: { fast?: boolean; deps?: Partial<CloudV2LifecycleDeps> } = {}) {
    const compute = new Proxy(boat, { get(target, key) {
      const value = Reflect.get(target, key) as unknown;
      if (typeof value !== "function") return value;
      return async (...args: unknown[]) => {
        const call = key === "fork" ? "fork" : key === "writeFile" ? "file" : key === "hostPort" ? "address" : key === "exec" || key === "execLong" ? kind(args[1] as string) : null;
        if (call) log.push(call);
        if (call === "address" && hold) await hold;
        if (call && call === lose) { if (call === "file") await (value as (...args: unknown[]) => Promise<unknown>).apply(target, args); throw new Error("the answer got lost"); }
        return (value as (...args: unknown[]) => Promise<unknown>).apply(target, args);
      };
    } }) as FakeBoat;
    const forks = new CloudV2ReadyCopyForks({ copies: new CloudV2ReadyCopies(pool), compute, logger: { warn: line => warnings.push(line) },
      githubToken: async (_workspace, repository) => {
        const asked = repository ?? "first"; log.push(`token ${asked}`);
        if (refuse.has(asked)) throw new Error("refused");
        return { token: `synthetic-${asked.replace("/", "-")}-${log.filter(entry => entry === `token ${asked}`).length}` };
      } });
    await new CloudV2Lifecycle({ store, compute, readyCopies: forks, publicKeys, runtime: { sha256: "b".repeat(64), url: async () => "https://r2.example.test/runtime.tar.gz?sig=1" },
      fastWake: options.fast !== false, sleep: async () => {}, logger: { warn: line => warnings.push(line) }, authorizeWorkspace: async () => { log.push("right"); },
      prepareRepository: async () => { log.push("clone"); }, remoteHead: async () => NEWEST,
      sealPortToken: () => ({ version: 1, keyVersion: 1, ciphertext: "fixture" }), stopWorker: async () => true, bootEnv: () => ({ ZEROS_WORKSPACE_ID: id }), sandboxName: () => "fixture", ...options.deps }).tick();
  }
  const CALLS = ["fork", "first", "install", "file", "fetch", "look", "sign-in", "warm-up", "clean"];
  const inARow = () => log.filter(entry => CALLS.includes(entry) || entry.startsWith("fetch "));
  const workspace = async () => (await pool.query("SELECT state, base_commit, worker_route_url, worker_token_hash FROM cloud_v2_workspaces WHERE id=$1", [id])).rows[0];
  const filesWithTokens = () => [...boat.machines.values()].flatMap(machine => [...machine.files].filter(([, content]) => content.includes("Authorization")).map(([path]) => path));

  it.each([["one repository", ONE], ["three", THREE]] as const)("needs four calls in a row after the copying, for %s", async (_name, repositories) => {
    await made([...repositories]);
    await create();
    expect(inARow()).toEqual(["fork", "first", "file", "fetch", "sign-in"]);
    // Beside them only the address.
    expect(log.filter(entry => entry === "address")).toHaveLength(1);
    expect(log.filter(entry => entry === "right")).toHaveLength(2);
    expect(log.filter(entry => entry.startsWith("token "))).toEqual(["token first", ...repositories.slice(1).map(repository => `token ${repository}`)]);
    expect(await workspace()).toMatchObject({ state: "creating", base_commit: NEWEST, worker_route_url: expect.stringContaining("on.boat.dev"), worker_token_hash: expect.anything() });
    expect(warnings).toEqual([]); expect(filesWithTokens()).toEqual([]);
  });

  it("asks for every token before the provider's copy is there, and for the sign-in only behind the last right and the address", async () => {
    await made(THREE);
    let copied!: () => void;
    const fork = boat.fork.bind(boat), copying = new Promise<void>(resolve => { copied = resolve; });
    boat.fork = async (...args) => { await copying; const forked = await fork(...args); log.push("copied"); return forked; };
    let answer!: () => void; hold = new Promise(resolve => { answer = resolve; });
    const creating = create();
    await vi.waitFor(() => expect(log.filter(entry => entry.startsWith("token "))).toHaveLength(3));
    expect(log).not.toContain("first"); copied();
    await vi.waitFor(() => expect(log).toContain("fetch"));
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(log).not.toContain("new sign-in"); answer();
    await creating;
    expect(log.slice(log.indexOf("address stored"))).toEqual(["address stored", "right", "new sign-in", "sign-in"]);
    expect(log.indexOf("address")).toBeGreaterThan(log.indexOf("first"));
  });

  it("sends today's commands, unchanged, with the switch off", async () => {
    await made(THREE);
    await create({ fast: false });
    expect(inARow()).toEqual(["fork", "install", "warm-up", "fetch app", "fetch web", "fetch docs", "look", "sign-in"]);
    const commands = boat.commands.map(entry => entry.command).join("\n");
    for (const only of ["zeros-fork-folder-ready", "zeros_fetch", "zeros-services", "zeros-worker-started"]) expect(commands).not.toContain(only);
    expect(boat.calls.some(call => call.op === "writeFile")).toBe(false);
  });

  it("takes today's way without a ready copy", async () => {
    await made(ONE);
    await pool.query("UPDATE cloud_v2_ready_copies SET stale=true");
    boat.snapshots.set("base", new Map());
    await create();
    expect(boat.calls.filter(call => call.op === "create")).toHaveLength(1);
    expect(log).toContain("install"); expect(log).toContain("clone"); expect(log).not.toContain("first"); expect(log.some(entry => entry.startsWith("token "))).toBe(false);
  });

  it("gives each fetch the token of its own repository and its own base", async () => {
    await made(THREE, { "withso/web": "next", "acme/docs": "release/1" });
    const seen: string[][] = [];
    boat.forkFetch = (...args) => { seen.push(args); return 0; };
    await create();
    expect(seen).toEqual([["/home/user/app/app", "main", "synthetic-first-1"], ["/home/user/app/web", "next", "synthetic-withso-web-1"], ["/home/user/app/docs", "release/1", "synthetic-acme-docs-1"]]);
  });

  it("puts no token into a command, a log line or an answer", async () => {
    await made(THREE);
    boat.forkFetch = dir => dir.endsWith("web") ? 128 : 0;
    await create();
    const text = [...boat.commands.map(entry => entry.command), ...warnings].join("\n");
    for (const token of ["first", "withso-web", "acme-docs"]) for (const form of [`synthetic-${token}`, Buffer.from(`x-access-token:synthetic-${token}`).toString("base64").slice(0, 36)])
      expect(text).not.toContain(form);
    expect(filesWithTokens()).toEqual([]);
  });

  it("fetches one repository again on its own with a new token when its fetch failed, and still opens", async () => {
    await made(THREE);
    boat.forkFetch = dir => dir.endsWith("web") ? 128 : 0;
    await create();
    expect(inARow()).toEqual(["fork", "first", "file", "fetch", "fetch web", "sign-in"]);
    expect(boat.commands.find(entry => entry.input)!.input).toBe(`Authorization: Basic ${Buffer.from("x-access-token:synthetic-withso-web-2").toString("base64")}\n`);
    expect(warnings).toEqual([]);
  });

  it("does not wait a second time for a fetch that took its whole time", async () => {
    await made(THREE);
    boat.forkFetch = dir => dir.endsWith("web") ? 124 : 0;
    await create();
    expect(inARow()).toEqual(["fork", "first", "file", "fetch", "sign-in"]);
    expect(warnings).toEqual([expect.stringContaining("opens on the copy's commit")]);
  });

  it("fetches the others when one token is refused, and asks for no file when all are", async () => {
    await made(THREE); refuse.add("withso/web");
    const seen: string[] = []; boat.forkFetch = dir => { seen.push(dir); return 0; };
    await create();
    expect(seen).toEqual(["/home/user/app/app", "/home/user/app/docs"]);
    expect(warnings).toEqual([expect.stringContaining("opens on the copy's commit")]);
    await made(ONE); refuse.add("first");
    await create();
    expect(inARow()).toEqual(["fork", "first", "fetch", "sign-in"]);
    expect(log.filter(entry => entry === "token first")).toHaveLength(1);
  });

  it.each([["file", ["fork", "first", "file", "clean"]], ["fetch", ["fork", "first", "file", "fetch", "clean"]]] as const)(
    "goes on one by one when the answer to the %s is lost, and leaves no token behind", async (lost, before) => {
      await made(THREE); lose = lost;
      await create();
      expect(inARow()).toEqual([...before, "fetch app", "fetch web", "fetch docs", "look", "sign-in"]);
      expect(filesWithTokens()).toEqual([]);
    });

  it.each([["ran out of time", { exitCode: 0, timedOut: true }], ["ended with an error", { exitCode: 1, timedOut: false }]])("goes on one by one when the fetches %s, whatever they printed", async (_name, end) => {
    await made(ONE);
    boat.script = (_machine, command) => command.includes("zeros_fetch() {") ? { ...end, stdout: `zeros-base 0 0\nzeros-checkout 0 ${COPIED}\nzeros-checkouts-read\n` } : undefined;
    await create();
    expect(inARow()).toEqual(["fork", "first", "file", "fetch", "clean", "fetch app", "look", "sign-in"]);
    expect(filesWithTokens()).toEqual([]);
  });

  it.each([true, false])("switches the services on behind the start, as a short wake does (watchdog %s)", async workerWatchdog => {
    await made(ONE);
    await create({ deps: { workerWatchdog } });
    const [first, signIn] = ["first", "sign-in"].map(which => boat.commands.find(entry => kind(entry.command) === which)!.command) as [string, string];
    const folder = /\/tmp\/zeros-command-input-[0-9a-f-]+/.exec(first)![0];
    expect(first).toBe(timedCommand(forkFirstCommand(installRuntimeCommand({ sha256: "b".repeat(64), url: "https://r2.example.test/runtime.tar.gz?sig=1", publicKeys }, { restart: false, watchdog: "later" }),
      folder, checkoutWarmupCommand("/home/user/app/app"))));
    expect(signIn).toContain(switchOnLater("/home/user/.config/zeros/services-pending", workerWatchdog));
    expect(signIn.indexOf("restart zeros-worker.service")).toBeLessThan(signIn.indexOf("enable zeros-worker.service"));
  });

  it("goes on one by one when the machine could not make the folder", async () => {
    await made(ONE);
    boat.script = (_machine, command) => command.includes("echo zeros-fork-folder-ready") ? { exitCode: 0, stdout: "", timedOut: false } : undefined;
    await create();
    expect(inARow()).toEqual(["fork", "first", "fetch app", "look", "sign-in"]);
  });

  it("fails the step, as today, when the program could not be installed", async () => {
    await made(ONE);
    boat.script = (_machine, command) => command.includes("echo zeros-fork-folder-ready") ? { exitCode: 1, stdout: "", timedOut: false } : undefined;
    await create();
    expect(inARow()).toEqual(["fork", "first"]);
    expect(warnings).toContainEqual(expect.stringContaining("worker_runtime_install_failed"));
    // The next look finishes on the same fork.
    boat.script = null; log.length = 0;
    await pool.query("UPDATE cloud_v2_workspaces SET next_attempt_at=now()");
    await create();
    expect(inARow()).toEqual(["first", "file", "fetch", "sign-in"]);
  });

  it.each(["missing", "e".repeat(40)])("clones and never trusts the copy again when a checkout is not whole (%s)", async head => {
    await made(THREE);
    boat.script = (machine, command) => { if (command.includes("echo zeros-fork-folder-ready")) machine.files.set("/home/user/app/web/.git/HEAD", head); return undefined; };
    boat.forkFetch = dir => dir.endsWith("web") ? 128 : 0;
    await create();
    expect(log.filter(entry => entry === "clone" || CALLS.includes(entry) || entry.startsWith("fetch "))).toEqual(["fork", "first", "file", "fetch", "clone", "sign-in"]);
    expect((await pool.query("SELECT stale FROM cloud_v2_ready_copies WHERE id=$1", [copy])).rows[0].stale).toBe(true);
  });

  it("takes a copy that recorded no folders as it is, as today", async () => {
    await made(ONE, {}, false);
    await pool.query("UPDATE cloud_v2_workspaces SET checkout_path=NULL, folder=NULL");
    await create();
    expect(inARow().slice(-2)).toEqual(["fetch", "sign-in"]);
    expect(log).not.toContain("clone");
  });

  it("starts nothing when the workspace was stopped while the machine fetched", async () => {
    await made(ONE);
    boat.script = (_machine, command) => command.includes("zeros_fetch() {") ? pool.query("UPDATE cloud_v2_workspaces SET state='deleting'").then(() => ({ exitCode: 0, stdout: "zeros-base 0 0\nzeros-checkout 0 " + COPIED + "\nzeros-checkouts-read\n", timedOut: false })) : undefined;
    await create();
    expect(log).not.toContain("sign-in");
  });
});
