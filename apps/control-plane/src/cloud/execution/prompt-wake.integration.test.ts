import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { executionFixture, type ExecutionFixture } from "./test-fixture.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("a deferred phone send checks the same stop count on start and enqueue", () => {
  let pool: pg.Pool, f: ExecutionFixture;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8, statement_timeout: 5000 }); });
  beforeEach(async () => { f = await executionFixture(pool); await f.login(); });
  afterEach(async () => { await f?.close(); vi.unstubAllGlobals(); });
  afterAll(() => pool.end());
  const path = () => `/v1/cloud-v2/workspaces/${f.workspace.id}`;
  const headers = { "X-Zeros-Team-Sharing": "1", "X-Zeros-Client-Features": "other-v1, prompt-wake-v1" };
  const read = async (chat = "chat", user = f.creator) => (await f.call(`${path()}/prompts?chatId=${chat}`, "GET", undefined, user, headers)).json();
  const start = (expectedStopCount: string, user = f.creator, action = "start") =>
    f.call(`${path()}/${action}`, "POST", { chatId: "chat", expectedStopCount }, user, headers);
  const send = (expectedStopCount: string, message = f.prompt()) =>
    f.call(path()+"/prompts", "POST", { ...message, expectedStopCount }, f.creator, headers);
  const stopChat = () => f.call(path()+"/prompts/stop", "POST", { chatId: "chat", throughEpoch: "0" }, f.creator, headers);
  const state = async () => (await pool.query("SELECT state FROM cloud_v2_workspaces WHERE id=$1", [f.workspace.id])).rows[0].state;
  const sleep = () => pool.query("UPDATE cloud_v2_workspaces SET state='stopped' WHERE id=$1", [f.workspace.id]);

  it.each([false, true])("checks chat Stop before waking, including an empty chat (shared %s)", async shared => {
    if (shared) await f.activate();
    await sleep();
    const user = shared ? f.viewer : f.creator;
    const before = await read("chat", user);
    expect(typeof before.stopCount).toBe("string");
    expect(await state()).toBe("stopped");
    expect((await stopChat()).status).toBe(200);
    expect((await read("other", user)).stopCount).toBe(before.stopCount);
    expect((await start(before.stopCount, user)).status).toBe(409);
    expect((await send(before.stopCount)).status).toBe(409);
    expect(await state()).toBe("stopped");
    expect((await start((await read("chat", user)).stopCount, user)).status).toBe(202);
  });

  it("refuses a stale start and send after an automatic stop even with no pending messages", async () => {
    expect((await f.hello()).status).toBe(200);
    const before = await read();
    await pool.query("UPDATE cloud_v2_workspaces SET running_at=now()-interval '13 hours',machine_person_activity_at=NULL WHERE id=$1", [f.workspace.id]);
    await f.cp.store.stopIdle(f.workspace.id, new Date(Date.now()-60_000));
    expect(await state()).toBe("stopping");
    expect((await send(before.stopCount)).status).toBe(409);
    await sleep();
    expect((await start(before.stopCount)).status).toBe(409);
    expect(await state()).toBe("stopped");
    expect((await read()).items).toEqual([]);
  });

  it("rejects a delayed start and send after Stop while waiting for the organization base", async () => {
    await pool.query(`UPDATE cloud_v2_workspaces SET state='creating', boat_sandbox_id=NULL,
      worker_token_hash=NULL, waiting_for_base_at=clock_timestamp() WHERE id=$1`, [f.workspace.id]);
    const before = await read();
    expect(typeof before.stopCount).toBe("string");
    expect((await f.call(path()+"/stop", "POST", {})).status).toBe(202);
    expect(await state()).toBe("failed");
    const delayed = await start(before.stopCount);
    expect(delayed.status).toBe(409);
    expect(await delayed.json()).toMatchObject({ error: { code: "workspace_stopped" } });
    expect((await (await send(before.stopCount)).json()).error.code).toBe("workspace_stopped");
    expect((await read()).stopCount).not.toBe(before.stopCount);
    expect(await state()).toBe("failed");
  });

  it("counts a workspace Stop already asleep and a Stop after the one start, preserving receipt retries", async () => {
    await sleep();
    const before = await read();
    expect((await f.call(path()+"/stop", "POST", {})).status).toBe(200);
    expect((await start(before.stopCount)).status).toBe(409);
    const current = await read();
    expect((await start(current.stopCount)).status).toBe(202);
    const message = f.prompt();
    expect((await send(current.stopCount, message)).status).toBe(201);
    expect((await stopChat()).status).toBe(200);
    expect((await send(current.stopCount, message)).status).toBe(200);
    expect((await send(current.stopCount)).status).toBe(409);
  });

  it("protects recovery and rejects malformed or unnegotiated guards without changing old replies", async () => {
    await pool.query("UPDATE cloud_v2_workspaces SET state='failed',error_code='worker_boot_timeout' WHERE id=$1", [f.workspace.id]);
    const before = await read();
    expect((await stopChat()).status).toBe(200);
    expect((await start(before.stopCount, f.creator, "recover")).status).toBe(409);
    expect(await state()).toBe("failed");
    await sleep();
    expect((await start("invalid")).status).toBe(400);
    const old = { "X-Zeros-Client-Features": "prompt-wake-v10" };
    expect(await (await f.call(path()+"/prompts?chatId=chat", "GET", undefined, f.creator, old)).json()).not.toHaveProperty("stopCount");
    expect((await f.call(path()+"/prompts", "POST", { ...f.prompt(), expectedStopCount: before.stopCount }, f.creator, old)).status).toBe(400);
    expect((await f.call(path()+"/start", "POST", {})).status).toBe(202);
  });
});
