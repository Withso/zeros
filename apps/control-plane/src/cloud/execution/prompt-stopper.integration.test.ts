import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { executionFixture, type ExecutionFixture } from "./test-fixture.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("the person who stopped a shared chat", () => {
  let pool: pg.Pool, f: ExecutionFixture;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8, statement_timeout: 4000 }); });
  beforeEach(async () => {
    f = await executionFixture(pool, { teamOwnership: true });
    await f.login(f.creator); await f.activate(); expect((await f.hello()).status).toBe(200);
  });
  afterEach(async () => { await f?.close(); vi.unstubAllGlobals(); });
  afterAll(() => pool.end());

  const path = () => `/v1/cloud-v2/workspaces/${f.workspace.id}/prompts`;
  const team = { "X-Zeros-Team-Sharing": "1" };
  const stop = (user = f.viewer, throughEpoch = "0") =>
    f.call(`${path()}/stop`, "POST", { chatId: "chat", throughEpoch }, user, team);
  const read = async (features = "prompt-stopper-v1", user = f.creator) => {
    const response = await f.call(`${path()}?chatId=chat&includePayload=false`, "GET", undefined, user,
      { ...team, "X-Zeros-Client-Features": features });
    expect(response.status).toBe(200);
    return (await response.json()).items[0];
  };

  it("attributes the first authorized Stop, even after compaction, only while the person is a member", async () => {
    expect((await f.send()).status).toBe(201);
    expect([403, 404]).toContain((await stop(f.outsider)).status);
    expect((await stop()).status).toBe(200);
    expect((await stop(f.creator)).status).toBe(200);
    expect(await read("")).not.toHaveProperty("stoppedByUserId");
    const older = await read("prompt-stopper-v10, prompt-cancel-cause-v1");
    expect(older).toMatchObject({ state: "cancelled", cancelCause: "user" });
    expect(older).not.toHaveProperty("stoppedByUserId");
    await pool.query("UPDATE cloud_v2_prompt_outbox SET payload=NULL,payload_bytes=0 WHERE workspace_id=$1", [f.workspace.id]);
    expect(await read("prompt-cancel-cause-v1, prompt-stopper-v1", f.admin)).toEqual({ ...older, stoppedByUserId: f.viewer.id });
    await pool.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [f.organizationId, f.viewer.id]);
    expect(await read()).toMatchObject({ stoppedByUserId: null });
  });

  it.each(["ordinary", "team", "team cache"])("hides a departure during the %s read", async route => {
    expect((await f.send()).status).toBe(201);
    expect((await stop()).status).toBe(200);
    expect(await read()).toMatchObject({ stoppedByUserId: f.viewer.id });
    let removed = false;
    const leave = async () => {
      const result = await pool.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [f.organizationId, f.viewer.id]);
      removed = result.rowCount === 1;
    };
    // Commit on another connection after authorization, just before the page read
    // for an ordinary reader, or just after the page read for a team reader.
    const query = pg.Client.prototype.query;
    const spy = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (this: pg.Client, ...args: unknown[]) {
      const run = () => Reflect.apply(query, this, args);
      if (typeof args[0] !== "string" || !args[0].includes("FROM cloud_v2_prompt_outbox p JOIN bounded b USING(user_message_id)"))
        return run();
      return route === "ordinary" ? leave().then(run) : Promise.resolve(run()).then(async page => { await leave(); return page; });
    } as typeof query);
    try {
      const response = await f.call(`${path()}?chatId=chat&includePayload=${route === "team cache"}`, "GET", undefined, f.creator, {
        ...(route === "ordinary" ? {} : team), ...(route === "team cache" ? { "X-Zeros-Chat-Cache": "1" } : {}),
        "X-Zeros-Client-Features": "prompt-stopper-v1",
      });
      expect(response.status).toBe(200);
      expect(removed).toBe(true);
      expect((await response.json()).items[0]).toMatchObject({ stoppedByUserId: null });
    } finally { spy.mockRestore(); }
  });

  it("confirms membership after the final ordinary cache source check", async () => {
    expect((await f.send()).status).toBe(201);
    expect((await stop()).status).toBe(200);
    const store = f.cp.store, check = store.promptContext.bind(store);
    let checks = 0, removed = false;
    const spy = vi.spyOn(store, "promptContext").mockImplementation(async (...args) => {
      const context = await check(...args);
      if (++checks === 2) {
        const result = await pool.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [f.organizationId, f.viewer.id]);
        removed = result.rowCount === 1;
      }
      return context;
    });
    try {
      const response = await f.call(`${path()}?chatId=chat`, "GET", undefined, f.creator, {
        "X-Zeros-Chat-Cache": "1", "X-Zeros-Client-Features": "prompt-stopper-v1",
      });
      expect(response.status).toBe(200);
      expect(checks).toBe(2);
      expect(removed).toBe(true);
      expect((await response.json()).items[0]).toMatchObject({ stoppedByUserId: null });
    } finally { spy.mockRestore(); }
  });

  it("keeps the first person across repeated Stops on an active turn", async () => {
    const { begin } = await f.dispatch();
    expect(await read()).toMatchObject({ stoppedByUserId: null });
    expect((await stop()).status).toBe(200);
    expect((await stop(f.creator, "1")).status).toBe(200);
    const result = await f.worker("prompts/outcome", { userMessageId: begin.userMessageId, dispatchId: begin.dispatchId, state: "cancelled" });
    expect(result.status).toBe(200);
    expect(await read()).toMatchObject({ state: "cancelled", stoppedByUserId: f.viewer.id });
  });

  it("does not guess an identity when only the worker reports a person's Stop", async () => {
    expect((await f.send()).status).toBe(201);
    await f.cp.store.prompts.stopWorker(f.token, f.boot, { chatId: "chat", throughEpoch: "0" }, true);
    expect(await read("prompt-stopper-v1, prompt-cancel-cause-v1")).toMatchObject({ cancelCause: "user", stoppedByUserId: null });
  });
});
