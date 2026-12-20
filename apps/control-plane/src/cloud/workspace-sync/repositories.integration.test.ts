import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { withSystemTx } from "../../db.js";
import { workerRepositories } from "../workspace-repositories.js";
import { syncFixture, type SyncFixture } from "./test-fixture.js";

// sync-repositories-v1: a workspace of several repositories syncs each one into its own subfolder, one grant per
// repository naming its (position, repository id, folder). Anything less is exactly today's grant, reply and refusal.
const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
suite("sync of a workspace of several repositories (sync-repositories-v1) through the production composition and PostgreSQL", () => {
  let pool: pg.Pool, f: SyncFixture | undefined;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 10, statement_timeout: 5000 }); });
  afterEach(async () => { await f?.close(); f = undefined; vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  afterAll(() => pool.end());

  // A workspace of several repositories opens only on a worker that holds them all (workspace-repositories-v1).
  const OLD_WORKER = "workspace-repositories-v1,sync-v1", FEATURES = `${OLD_WORKER},sync-repositories-v1`;
  const api = { position: 1, repositoryId: "43", folder: "api" }, project = { position: 0, repositoryId: "42", folder: "project" };
  const setup = async (syncRepositories: boolean, several = true) => {
    const fixture = f = await syncFixture(pool, { syncRepositories });
    if (several) {
      await pool.query("UPDATE cloud_v2_workspaces SET checkout_path='zeros-app/project', folder='zeros-app' WHERE id=$1", [fixture.workspaceId]);
      // Position 0's id is left to its source binding, as for a workspace whose sources were bound after creation.
      await pool.query("UPDATE cloud_v2_workspace_repositories SET folder='project' WHERE workspace_id=$1 AND position=0", [fixture.workspaceId]);
      await pool.query(`INSERT INTO cloud_v2_workspace_repositories (workspace_id, position, repository, repository_id, folder, branch, base_branch)
        VALUES ($1, 1, 'example/api', 43, 'api', 'main', 'main')`, [fixture.workspaceId]);
    }
    const mac = await fixture.register(randomUUID(), fixture.owner);
    expect((await fixture.call(`${fixture.path}/macs/${mac.device.deviceId}/connect`, "POST", undefined, mac.headers)).status).toBe(200);
    return { fixture, mac };
  };
  const claims = (grant: string) => JSON.parse(Buffer.from(grant.split(".")[1]!, "base64url").toString()) as Record<string, unknown>;
  const repositoryBoots = (fixture: SyncFixture) => pool.query("SELECT sync_repository_boot_ids FROM cloud_v2_workspaces WHERE id=$1", [fixture.workspaceId])
    .then(result => (result.rows[0] as { sync_repository_boot_ids: string[] }).sync_repository_boot_ids);
  const list = (fixture: SyncFixture, headers: Record<string, string>) => fixture.call(`${fixture.path}/sync/repositories`, "GET", undefined, headers);
  const refusal = async (response: Response) => ({ status: response.status, body: await response.json() });

  it("lists each repository and mints a grant per repository that names it, on a boot that advertised the feature", async () => {
    const { fixture, mac } = await setup(true);
    expect((await fixture.hello(FEATURES)).status).toBe(200);
    expect(await repositoryBoots(fixture)).toEqual([fixture.boot]);
    const listed = await list(fixture, mac.headers);
    expect(listed.status).toBe(200);
    expect(listed.headers.get("cache-control")).toBe("no-store");
    expect(await listed.json()).toEqual({ repositories: [{ ...project, repository: "example/project" }, { ...api, repository: "example/api" }] });
    for (const repository of [project, api]) {
      const response = await fixture.grant(mac.headers, { repository });
      expect(response.status).toBe(200);
      const value = await response.json() as { grant: string; repository: unknown };
      expect(Object.keys(value).sort()).toEqual(["expiresAt", "grant", "portAuth", "repository", "url"]);
      expect(value.repository).toEqual(repository);
      expect(claims(value.grant)).toEqual({ iss: "zeros-cp", aud: fixture.workspaceId, boot: fixture.boot, scope: "sync", sub: fixture.owner.id,
        dev: mac.device.deviceId, iat: expect.any(Number), exp: expect.any(Number), jti: expect.any(String),
        repo: { pos: repository.position, id: repository.repositoryId, folder: repository.folder } });
    }
    // The list needs no running workspace: a mirror waiting for it to start still learns its layout.
    await fixture.cp.store.requestLifecycle(fixture.workspaceId, fixture.owner.id, "stop");
    await fixture.cp.store.transition(fixture.workspaceId, ["stopping"], "stopped");
    expect((await list(fixture, mac.headers)).status).toBe(200);
    expect((await refusal(await fixture.grant(mac.headers, { repository: api }))).body.error.code).toBe("cloud_workspace_not_running");
  });

  it("names each repository by the same folder the worker's checkout for it ends in", async () => {
    // The worker matches a grant's folder against its checkout's last segment; the control plane's configuration builds
    // that checkout from the folder it lists (the first repository's from the workspace's own checkout folder).
    const { fixture, mac } = await setup(true);
    expect((await fixture.hello(FEATURES)).status).toBe(200);
    const listed = (await (await list(fixture, mac.headers)).json()) as { repositories: { folder: string }[] };
    const workspace = await fixture.cp.store.get(fixture.workspaceId, fixture.owner.id);
    const configured = await withSystemTx(pool, tx => workerRepositories(tx, workspace, { forked: false }));
    expect(configured.repositories!.map(entry => entry.checkoutPath.split("/").at(-1))).toEqual(listed.repositories.map(entry => entry.folder));
  });

  it("limits each repository's grants on its own, so ten repositories renewing do not starve each other", async () => {
    const { fixture, mac } = await setup(true);
    expect((await fixture.hello(FEATURES)).status).toBe(200);
    for (let index = 0; index < 12; index++) expect((await fixture.grant(mac.headers, { repository: api })).status).toBe(200);
    const limited = await fixture.grant(mac.headers, { repository: api });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("60");
    expect((await fixture.grant(mac.headers, { repository: project })).status).toBe(200);
  });

  it("refuses a repository whose identity no longer matches, and never signs another repository into its folder", async () => {
    const { fixture, mac } = await setup(true);
    expect((await fixture.hello(FEATURES)).status).toBe(200);
    for (const repository of [{ ...api, repositoryId: "44" }, { ...api, folder: "API" }, { ...api, position: 2 }, { ...project, folder: "api" }]) {
      const refused = await refusal(await fixture.grant(mac.headers, { repository }));
      expect(refused).toEqual({ status: 409, body: { error: { code: "sync_repository_changed", message: expect.any(String) } } });
    }
    // A folder that moves to another repository is that repository removed and a new one added.
    await pool.query("UPDATE cloud_v2_workspace_repositories SET repository_id=44 WHERE workspace_id=$1 AND position=1", [fixture.workspaceId]);
    expect((await refusal(await fixture.grant(mac.headers, { repository: api }))).body.error.code).toBe("sync_repository_changed");
    expect((await fixture.grant(mac.headers, { repository: { ...api, repositoryId: "44" } })).status).toBe(200);
    // A repository with no folder is listed, and never granted.
    await pool.query("UPDATE cloud_v2_workspace_repositories SET folder=NULL WHERE workspace_id=$1 AND position=1", [fixture.workspaceId]);
    expect((await (await list(fixture, mac.headers)).json()).repositories[1]).toEqual({ position: 1, repository: "example/api", repositoryId: "44", folder: null });
    expect((await refusal(await fixture.grant(mac.headers, { repository: { ...api, repositoryId: "44" } }))).body.error.code).toBe("sync_repository_changed");
  });

  it("asks a boot that did not advertise the feature to update, and never lists or grants another creator's workspace", async () => {
    const { fixture, mac } = await setup(true);
    expect((await fixture.hello(OLD_WORKER)).status).toBe(200);
    expect(await repositoryBoots(fixture)).toEqual([]);
    expect((await refusal(await fixture.grant(mac.headers, { repository: api }))).body.error.code).toBe("worker_update_required");
    expect((await list(fixture, mac.headers)).status).toBe(200);
    // A boot that stops advertising it loses it at its next hello.
    expect((await fixture.hello(FEATURES)).status).toBe(200);
    expect((await fixture.grant(mac.headers, { repository: api })).status).toBe(200);
    expect((await fixture.hello(OLD_WORKER)).status).toBe(200);
    expect(await repositoryBoots(fixture)).toEqual([]);
    const theirs = await fixture.register(randomUUID(), fixture.other);
    // Its own code: a client tells a workspace it cannot see from a control plane without the list (not_found).
    expect(await refusal(await list(fixture, theirs.headers))).toEqual({ status: 404,
      body: { error: { code: "sync_workspace_unavailable", message: "This workspace is not available to this device" } } });
    expect((await fixture.grant(theirs.headers, { repository: api })).status).toBe(404);
    expect((await list(fixture, {})).status).toBe(400);
    await fixture.call(`${fixture.path}/macs/${mac.device.deviceId}/disconnect`, "POST", {}, mac.headers);
    expect((await refusal(await list(fixture, mac.headers))).body.error.code).toBe("mac_not_connected");
  });

  it("tells the app it may sync a workspace of several repositories only with the flag on", async () => {
    const capabilities = async (fixture: SyncFixture, headers: Record<string, string>) =>
      ((await (await fixture.call(fixture.path, "GET", undefined, headers)).json()) as { workspace: { capabilities: Record<string, unknown> } }).workspace.capabilities;
    const on = await setup(true);
    expect((await capabilities(on.fixture, on.mac.headers)).syncRepositories).toBe(1);
    await on.fixture.close();
    const off = f = (await setup(false)).fixture;
    expect(await capabilities(off, {})).not.toHaveProperty("syncRepositories");
  });

  it("gives a client that does not ask today's refusal and reply byte for byte, and keeps one repository's sync whole", async () => {
    const off = await setup(false), today = await refusal(await off.fixture.grant(off.mac.headers));
    expect(today).toEqual({ status: 409, body: { error: { code: "sync_unsupported",
      message: "Syncing to this Mac isn't available yet for a workspace of several repositories." } } });
    // With the flag off: no list route, the hello leaves the boots alone, and a repository in the body is today's bad request.
    expect((await list(off.fixture, off.mac.headers)).status).toBe(404);
    expect((await off.fixture.hello(FEATURES)).status).toBe(200);
    expect(await repositoryBoots(off.fixture)).toEqual([]);
    expect((await refusal(await off.fixture.grant(off.mac.headers, { repository: api }))).body.error.code).toBe("invalid_request");
    await off.fixture.close();
    const on = await setup(true);
    expect((await on.fixture.hello(FEATURES)).status).toBe(200);
    expect(await refusal(await on.fixture.grant(on.mac.headers))).toEqual(today);
    expect(await refusal(await on.fixture.grant(on.mac.headers, {}))).toEqual(today);
    await on.fixture.close();
    // One repository, flag on and off: the same claims and reply as before, and no repository form.
    for (const enabled of [true, false]) {
      const single = await setup(enabled, false);
      expect((await single.fixture.hello(FEATURES)).status).toBe(200);
      const response = await single.fixture.grant(single.mac.headers);
      expect(response.status).toBe(200);
      const value = await response.json() as { grant: string };
      expect(Object.keys(value).sort()).toEqual(["expiresAt", "grant", "portAuth", "url"]);
      expect(Object.keys(claims(value.grant)).sort()).toEqual(["aud", "boot", "dev", "exp", "iat", "iss", "jti", "scope", "sub"]);
      if (enabled) {
        expect((await refusal(await single.fixture.grant(single.mac.headers, { repository: project }))).body.error.code).toBe("sync_repository_changed");
        expect((await refusal(await list(single.fixture, single.mac.headers))).body.error.code).toBe("sync_repositories_single");
      }
      await single.fixture.close();
    }
    f = undefined;
  });
});
