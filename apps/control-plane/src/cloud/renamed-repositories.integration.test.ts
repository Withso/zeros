// A repository renamed on GitHub while its workspace runs: the control plane sees the new name, the app asks with the
// name it is shown, and the machine answers for the same repository, known by its number.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { withSystemTx } from "../db.js";
import type { CloudWorker as Worker } from "../../../cloud-worker/src/worker.js";
import { brokerRequest } from "../../../cloud-worker/src/credentials/client.js";
import { FakeRelay, browserFrame } from "../../../cloud-worker/src/__tests__/worker-fixtures.js";
import { CloudGithubPrStore } from "./github-pr-store.js";
import { PostgresGithubVerificationStore } from "./github-verification-store.js";
import { workspaceTokenSource } from "./workspace-repositories.js";
import { syncFixture, type SyncFixture } from "./workspace-sync/test-fixture.js";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const KNOWS_NAMES = "workspace-repositories-v1,github-pr-v1,direct-reads-v1,repository-names-v1";
const KNOWS_NO_NAMES = "workspace-repositories-v1,github-pr-v1,direct-reads-v1";
/** Loaded when the test runs, as bot-conversations does: the worker reuses desktop modules, which no control plane source may import. */
const WORKER = new URL("../../../cloud-worker/src/worker.ts", import.meta.url).href;
/** An app socket over the relay, and a direct read socket. */
const RELAY = randomUUID(), DIRECT = randomUUID();

suite("a repository renamed on GitHub in a running workspace of several", () => {
  let pool: pg.Pool;
  const cleanups: (() => Promise<unknown>)[] = [];
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 10, statement_timeout: 5000 }); });
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  afterAll(() => pool.end());

  async function start(features = KNOWS_NAMES) {
    const server: SyncFixture = await syncFixture(pool, { directReads: true });
    cleanups.push(() => server.close());
    const id = server.workspaceId;
    await pool.query("UPDATE cloud_v2_workspaces SET checkout_path='zeros-app/project', folder='zeros-app' WHERE id=$1", [id]);
    await pool.query("UPDATE cloud_v2_workspace_repositories SET folder='project' WHERE workspace_id=$1 AND position=0", [id]);
    await pool.query(`INSERT INTO cloud_v2_workspace_repositories (workspace_id, position, repository, repository_id, folder, branch, base_branch)
      VALUES ($1, 1, 'example/api', 43, 'api', 'main', 'main')`, [id]);
    await pool.query("INSERT INTO cloud_v2_github_sources(workspace_id,source_repository,repository_id) VALUES($1,'example/api',43)", [id]);

    const home = await mkdtemp(join(tmpdir(), "renamed-repositories-"));
    cleanups.push(() => rm(home, { recursive: true, force: true }));
    const root = join(home, "zeros-app");
    for (const folder of ["project", "api"]) {
      await mkdir(join(root, folder), { recursive: true });
      await writeFile(join(root, folder, "readme.txt"), `${folder}\n`);
      for (const args of [["init", "-q", "--initial-branch=main"], ["remote", "add", "origin", `https://github.com/example/${folder}.git`], ["add", "."],
        ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "initial"]])
        execFileSync("git", args, { cwd: join(root, folder) });
    }
    const { CloudWorker } = await import(WORKER) as { CloudWorker: typeof Worker };
    const relay = new FakeRelay();
    let broker = "";
    const worker = new CloudWorker({ directory: join(home, "state"), homeDirectory: home, transport: relay, drivers: {},
      githubFetch: async () => new Response(null, { status: 200 }), workspaceServices: { watch: false },
      prepareCheckout: async (_workspace, environment) => { broker = environment.GH_ZEROS_BROKER_SOCKET!; } });
    cleanups.push(() => worker.dispose());
    worker.start();
    /** The configuration the control plane has for this machine now, as its next one. */
    const configure = async () => {
      const response = await server.hello(features);
      expect(response.status).toBe(200);
      const { config } = JSON.parse((await response.text()).replaceAll("/home/user/", `${home}/`)) as { config: { workspace: { repositoryNames?: unknown } } };
      await relay.receive(config);
      return config;
    };
    await configure();
    await relay.receive({ t: "open", clientId: RELAY });
    await relay.receive({ t: "open", clientId: DIRECT, reader: true });

    const store = new CloudGithubPrStore(pool), scope = { organizationId: server.organizationId, userId: server.owner.id };
    const verifications = new PostgresGithubVerificationStore(pool);
    return {
      root, configure, id, colleague: server.other.id,
      /** The name the app has for each repository: what the control plane's document says. */
      names: async () => ((await (await server.call(server.path)).json()) as { workspace: { repositories: { repository: string }[] } })
        .workspace.repositories.map(entry => entry.repository),
      revision: async () => (await pool.query("SELECT login_revision::text FROM cloud_v2_workspaces WHERE id=$1", [id])).rows[0].login_revision as string,
      /** A GitHub read of the repository with this number, answered with its name now. */
      observe: async (repositoryId: "42" | "43", stored: string, repository: string) =>
        store.repository(await store.context(id, server.owner.id, undefined, stored), { repositoryId, repository }),
      /** A member's GitHub check of any other repository, answered with its name now. */
      sees: async (repositoryId: string, repository: string, userId = server.owner.id) => {
        const check = { ...scope, userId, repositoryId, fingerprint: createHash("sha256").update(userId).digest("hex") };
        const claim = await verifications.claim(check, 0);
        await verifications.finish(check, claim!.claimId!, { allowed: true, canonicalRepository: repository });
      },
      ask: async (clientId: string, op: string, params: Record<string, unknown>) => {
        const frame = browserFrame("WORKSPACE_REQUEST", { op, params });
        await relay.request(clientId, frame);
        return relay.response(frame.id) as { type: string; message?: string; result?: Record<string, unknown> };
      },
      /** What the machine asks the control plane for when Git names this repository, or its refusal. */
      token: async (repository: string) => {
        const requests = () => relay.frames.filter(frame => frame.t === "request" && frame.kind === "github-token") as { id: string; repository?: string }[];
        const before = requests().length, asked = brokerRequest(broker, "token", undefined, repository).then(() => null, error => error as Error);
        const outcome = await Promise.race([asked, vi.waitFor(() => { expect(requests().length).toBe(before + 1); })]);
        if (outcome) return { refused: outcome.message };
        const request = requests().at(-1)!;
        await relay.receive({ t: "reply", id: request.id, token: `synthetic-${before}`, expiresAt: Date.now() + 120_000 });
        await asked;
        const source = await withSystemTx(pool, tx => workspaceTokenSource(tx, id, request.repository ?? null));
        return { repositoryId: source?.repositoryId };
      },
    };
  }
  /** GitHub's repositories 42 and 43 as folders, reached only by the test's own Git: what a push from a checkout really lands in. */
  async function github(root: string) {
    const remotes = join(root, "..", "github", "example");
    await mkdir(remotes, { recursive: true });
    for (const folder of ["project", "api"]) execFileSync("git", ["clone", "-q", "--bare", join(root, folder), join(remotes, `${folder}.git`)]);
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return {
      rename: (from: string, to: string) => rename(join(remotes, `${from}.git`), join(remotes, `${to}.git`)),
      branches: (name: string) => git(join(remotes, `${name}.git`), "branch", "--format=%(refname:short)").split("\n").sort(),
      address: (folder: string) => git(join(root, folder), "remote", "get-url", "origin"),
      push: (folder: string, branch: string) =>
        git(join(root, folder), "-c", `url.${remotes.replace(/example$/, "")}.insteadOf=https://github.com/`, "push", "-q", "origin", `HEAD:refs/heads/${branch}`),
    };
  }
  const answers = (content: string) => ({ type: "WORKSPACE_RESPONSE", result: { content } });

  it("answers the app under the new name as under the old one, over the relay and directly, and changes only the Git address", async () => {
    const f = await start();
    // Line by line in any order: Git puts an entry it writes at the end of its section.
    const kept = async () => Promise.all([readdir(f.root), readFile(join(f.root, "api", ".git", "config"), "utf8").then(text => text.split("\n").sort()), readFile(join(f.root, "api", ".git", "HEAD"), "utf8")]);
    const before = await kept();
    await f.observe("43", "example/api", "example/api-renamed");
    await f.configure();
    expect(await f.names()).toEqual(["example/project", "example/api-renamed"]);
    for (const repository of [(await f.names())[1]!, "example/api"]) for (const client of [RELAY, DIRECT]) {
      expect(await f.ask(client, "file.read", { repository, path: "readme.txt" }), repository).toMatchObject(answers("api\n"));
      expect(await f.ask(client, "git.status", { repository }), repository).toMatchObject({ type: "WORKSPACE_RESPONSE" });
    }
    const [folders, config, head] = before;
    expect(await kept()).toEqual([folders, config.map(line => line.replace("https://github.com/example/api.git", "https://github.com/example/api-renamed.git")), head]);
    const repository = (await f.names())[1]!;
    expect(await f.ask(RELAY, "file.write", { repository, path: "readme.txt", content: "saved\n" })).toMatchObject({ result: { kind: "success" } });
    expect(await readFile(join(f.root, "api", "readme.txt"), "utf8")).toBe("saved\n");
    expect(await readFile(join(f.root, "project", "readme.txt"), "utf8")).toBe("project\n");
  }, 30_000);

  it("gives Git that asks under either name the token of the same repository only", async () => {
    const f = await start();
    await f.observe("43", "example/api", "example/api-renamed");
    await f.configure();
    expect(await f.token("example/api")).toEqual({ repositoryId: "43" });
    expect(await f.token("example/api-renamed")).toEqual({ repositoryId: "43" });
  }, 30_000);

  it("opens nothing and hands out no token under the old name once another repository was seen with it", async () => {
    const f = await start();
    await f.observe("43", "example/api", "example/api-renamed");
    await f.configure();
    const revision = await f.revision();
    await f.sees("99", "Example/API");
    // The machine is told at once, not at its next start.
    expect(await f.revision()).not.toBe(revision);
    await f.configure();
    for (const client of [RELAY, DIRECT]) {
      expect(await f.ask(client, "file.read", { repository: "example/api", path: "readme.txt" })).toMatchObject({ type: "WORKSPACE_ERROR" });
      expect(await f.ask(client, "file.read", { repository: "example/api-renamed", path: "readme.txt" })).toMatchObject(answers("api\n"));
    }
    expect(await f.ask(RELAY, "file.write", { repository: "example/api", path: "readme.txt", content: "lost" })).not.toMatchObject({ result: { kind: "success" } });
    expect(await f.token("example/api")).toEqual({ refused: expect.any(String) });
    expect(await f.token("example/api-renamed")).toEqual({ repositoryId: "43" });
    // A colleague's check of that same repository says nothing new.
    const told = await f.revision();
    await f.sees("99", "example/api", f.colleague);
    expect(await f.revision()).toBe(told);
  }, 30_000);

  it("follows two repositories that trade names by their numbers", async () => {
    const f = await start();
    await f.observe("43", "example/api", "example/api-renamed");
    await f.observe("42", "example/project", "example/api");
    await f.configure();
    for (const client of [RELAY, DIRECT]) {
      expect(await f.ask(client, "file.read", { repository: "example/api", path: "readme.txt" })).toMatchObject(answers("project\n"));
      expect(await f.ask(client, "file.read", { repository: "example/api-renamed", path: "readme.txt" })).toMatchObject(answers("api\n"));
      expect(await f.ask(client, "file.read", { repository: "example/project", path: "readme.txt" })).toMatchObject(answers("project\n"));
    }
    expect(await f.token("example/api")).toEqual({ repositoryId: "42" });
    expect(await f.token("example/api-renamed")).toEqual({ repositoryId: "43" });
  }, 30_000);

  it.each(["one after the other", "at once"])("sends each folder's push to its own repository after two renames learned %s", async learned => {
    const f = await start(), hub = await github(f.root);
    await hub.rename("api", "api-renamed");
    await f.observe("43", "example/api", "example/api-renamed");
    if (learned === "one after the other") await f.configure();
    await hub.rename("project", "api");
    await f.observe("42", "example/project", "example/api");
    await f.sees("42", "example/api");
    await f.configure();
    expect([hub.address("project"), hub.address("api")]).toEqual(["https://github.com/example/api.git", "https://github.com/example/api-renamed.git"]);
    hub.push("api", "from-43"); hub.push("project", "from-42");
    expect([hub.branches("api-renamed"), hub.branches("api")]).toEqual([["from-43", "main"], ["from-42", "main"]]);
  }, 30_000);

  it("tells the machine once per new name, and sends names only for a renamed repository to a machine that knows them", async () => {
    const f = await start(), revision = await f.revision();
    expect((await f.configure()).workspace).not.toHaveProperty("repositoryNames");
    await f.observe("43", "example/api", "example/api");
    expect(await f.revision()).toBe(revision);
    await f.observe("43", "example/api", "example/api-renamed");
    const renamed = await f.revision();
    expect(BigInt(renamed)).toBe(BigInt(revision) + 1n);
    await f.observe("43", "example/api", "example/api-renamed");
    expect(await f.revision()).toBe(renamed);
    expect((await f.configure()).workspace.repositoryNames).toEqual([{ repositoryId: "43", names: ["example/api-renamed", "example/api"] }]);
  }, 30_000);

  it("leaves a machine without repository-names-v1 as it was", async () => {
    const f = await start(KNOWS_NO_NAMES);
    await f.observe("43", "example/api", "example/api-renamed");
    expect((await f.configure()).workspace).not.toHaveProperty("repositoryNames");
    expect(await f.ask(RELAY, "file.read", { repository: "example/api", path: "readme.txt" })).toMatchObject(answers("api\n"));
    expect(await readFile(join(f.root, "api", ".git", "config"), "utf8")).toContain("url = https://github.com/example/api.git");
  }, 30_000);
});
