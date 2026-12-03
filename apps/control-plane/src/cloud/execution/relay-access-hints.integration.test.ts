import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { withSystemTx } from "../../db.js";
import { executionFixture, type ExecutionFixture } from "./test-fixture.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;

database("relay revalidation on workspace access hints (w:)", () => {
  let pool: pg.Pool, f: ExecutionFixture;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 }); });
  afterAll(async () => pool.end());
  beforeEach(async () => {
    f = await executionFixture(pool, { relay: true });
    await f.login(); await f.login(f.viewer); await f.activate();
    expect((await f.hello()).status).toBe(200);
  });
  afterEach(async () => { await f?.close(); vi.restoreAllMocks(); });
  /** A round trip on a fresh listener: a hint committed before it has reached the shared listener too. */
  const settle = () => new Promise(resolve => setTimeout(resolve, 200));

  it("revalidates the workspace's room on the shared listener when it is made private, and never on an ordinary turn", async () => {
    const revalidate = vi.spyOn(f.cp.relay!, "revalidateWorkspace");
    const turn = await f.dispatch();
    expect((await f.worker("prompts/outcome", { userMessageId: turn.input.userMessageId, dispatchId: turn.begin.dispatchId, state: "completed" })).status).toBe(200);
    expect((await f.worker(`execution-leases/${turn.begun.contextId}/retired`, { retirementId: randomUUID(), reason: "outcome", processes: 0 })).status).toBe(200);
    await settle();
    expect(revalidate).not.toHaveBeenCalled();
    await withSystemTx(pool, tx => tx.query("UPDATE cloud_v2_workspaces SET private_owner_user_id=creator_user_id WHERE id=$1", [f.workspace.id]));
    await vi.waitFor(() => expect(revalidate).toHaveBeenCalledWith(f.workspace.id));
    // A person's or organization's hint is covered by security events and logins; it does not revalidate a room here.
    revalidate.mockClear();
    await withSystemTx(pool, tx => tx.query(`INSERT INTO cloud_api_access_settings(org_id,user_id,workspace_api_access) VALUES($1,$2,true)
      ON CONFLICT(org_id,user_id) DO UPDATE SET workspace_api_access=NOT cloud_api_access_settings.workspace_api_access`, [f.organizationId, f.viewer.id]));
    await settle();
    expect(revalidate).not.toHaveBeenCalled();
  });
});
