import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { executionFixture, type ExecutionFixture } from "./execution/test-fixture.js";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
suite("worker activity report", () => {
  let pool: pg.Pool, f: ExecutionFixture;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 }); });
  afterAll(async () => pool.end());
  beforeEach(async () => {
    f = await executionFixture(pool, { teamOwnership: true });
    await f.login(f.creator, "claude"); await f.activate();
    expect((await f.hello()).status).toBe(200);
    await pool.query("UPDATE cloud_v2_workspaces SET state='running' WHERE id=$1", [f.workspace.id]);
  });
  afterEach(async () => { vi.restoreAllMocks(); await f?.close(); });
  const logins = async () => (await pool.query("SELECT creator_agent_logins FROM cloud_v2_workspaces WHERE id=$1", [f.workspace.id])).rows[0].creator_agent_logins;

  it("never writes back an older login map than a refresh that committed meanwhile", async () => {
    const service = f.cp.execution.deps.logins as unknown as { presentationSnapshot(...args: unknown[]): Promise<unknown> };
    const snapshot = service.presentationSnapshot.bind(service);
    let raced = false;
    vi.spyOn(service, "presentationSnapshot").mockImplementation(async (...args: unknown[]) => {
      const value = await snapshot(...args);
      if (!raced) {
        raced = true;
        // A connection change commits and a standalone refresh writes the newer map after this read.
        await f.login(f.creator, "codex");
        await f.cp.execution.deps.logins.refreshAvailability(f.workspace.id);
      }
      return value;
    });
    expect((await f.worker("activity", { idle: true })).status).toBe(200);
    expect(JSON.stringify(await logins())).toContain("codex");
  });

  it("keeps the active mark when the login refresh fails", async () => {
    await pool.query("UPDATE cloud_v2_workspaces SET active_at=now()-interval '1 hour' WHERE id=$1", [f.workspace.id]);
    vi.spyOn(f.cp.execution.deps.logins, "refreshAvailability").mockRejectedValue(new Error("provider outage"));
    expect((await f.worker("activity", { idle: false })).status).toBe(500);
    const { recent } = (await pool.query("SELECT active_at>now()-interval '1 minute' AS recent FROM cloud_v2_workspaces WHERE id=$1", [f.workspace.id])).rows[0];
    expect(recent).toBe(true);
  });
});
