import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { executionFixture, type ExecutionFixture } from "./test-fixture.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("workspace sharing across the release", () => {
  let pool: pg.Pool, f: ExecutionFixture;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8, statement_timeout: 5_000 }); });
  afterEach(async () => { await f?.close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  afterAll(() => pool.end());
  const path = () => `/v1/cloud-v2/workspaces/${f.workspace.id}`;
  const headers = { "X-Zeros-Team-Sharing": "1" };
  const sleep = () => pool.query("UPDATE cloud_v2_workspaces SET state='stopped' WHERE id=$1", [f.workspace.id]);
  const identity = async () => (await pool.query("SELECT execution_mode, creator_user_id FROM cloud_v2_workspaces WHERE id=$1", [f.workspace.id])).rows[0];

  it("keeps existing shared Alpha workspaces open for member writes and wakes", async () => {
    f = await executionFixture(pool, { releaseDefaults: true, deploymentChannel: "alpha" });
    await f.login();
    await f.activate();
    await f.login(f.viewer);
    expect((await f.hello()).status).toBe(200);
    const open = await f.call(path(), "GET", undefined, f.viewer, headers);
    expect(await open.json()).toMatchObject({ workspace: { teamWriting: 1, canExecute: true } });
    const sent = await f.send(f.prompt(), f.viewer);
    expect(sent.status, (await sent.json()).error?.code).toBe(201);
    await sleep();
    expect((await f.call(path()+"/start", "POST", {}, f.viewer, headers)).status).toBe(202);
    expect(await identity()).toEqual({ execution_mode: "active", creator_user_id: f.creator.id });
  });

  it.each([false, true])("ownership support alone leaves creator execution intact (ownership %s)", async teamOwnership => {
    f = await executionFixture(pool, { releaseDefaults: true, teamOwnership });
    const original = await identity();
    expect(original.execution_mode).not.toBe("active");
    await f.login();
    expect((await f.hello()).status).toBe(200);
    const opened = await f.call(path());
    expect(opened.status).toBe(200);
    const { workspace } = await opened.json();
    for (const field of ["keep", "archiveReason", "machineExpectedGoneAt", "backupRemovalAt"])
      expect(workspace).not.toHaveProperty(field);
    expect((await f.send()).status).toBe(201);
    const refused = await f.send(f.prompt(), f.viewer);
    expect(refused.status).toBe(409);
    expect((await refused.json()).error.code).toBe("workspace_read_only");
    await sleep();
    expect((await f.call(path()+"/start", "POST", {}, f.creator, headers)).status).toBe(202);
    expect(await identity()).toEqual(original);
  });
});
