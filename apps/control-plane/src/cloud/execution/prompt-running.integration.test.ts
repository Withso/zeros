import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CloudV2PromptPullReplySchema, CloudV2PromptStatusSchema } from "../prompt-contract.js";
import { executionFixture, type ExecutionFixture } from "./test-fixture.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("delivery to one running workspace", () => {
  let pool: pg.Pool, f: ExecutionFixture;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 }); });
  beforeEach(async () => { f = await executionFixture(pool); await f.login(); });
  afterEach(async () => { await f?.close(); vi.unstubAllGlobals(); });
  afterAll(() => pool.end());
  const path = () => `/v1/cloud-v2/workspaces/${f.workspace.id}/prompts`;
  const headers = { "X-Zeros-Team-Sharing": "1", "X-Zeros-Client-Features": "other-v1, prompt-running-v1" };
  const read = async (withHeaders = true) => (await f.call(path()+"?chatId=chat", "GET", undefined, f.creator,
    withHeaders ? headers : { "X-Zeros-Client-Features": "prompt-running-v10" })).json();
  const send = (expectedRunningInstance: string, message = f.prompt()) =>
    f.call(path(), "POST", { ...message, expectedRunningInstance }, f.creator, headers);
  const pull = async (boot = f.boot, features = f.features+",prompt-running-v1") =>
    CloudV2PromptPullReplySchema.parse(await (await f.worker("prompts/pull", { waitMs: 0, held: [] }, { boot, features })).json()).prompts;

  it("never starts a stopped workspace, even while a stop is still finishing", async () => {
    expect((await f.hello()).status).toBe(200);
    const { runningInstance } = await read();
    expect((await f.call(path().replace("/prompts", "/stop"), "POST", {})).status).toBe(202);
    expect((await send(runningInstance)).status).toBe(409);
    await pool.query("UPDATE cloud_v2_workspaces SET state='stopped' WHERE id=$1", [f.workspace.id]);
    expect(await read()).toMatchObject({ runningInstance: null, items: [] });
    expect((await send(runningInstance)).status).toBe(409);
    await f.cp.store.prompts.wakePending();
    expect((await pool.query("SELECT state FROM cloud_v2_workspaces WHERE id=$1", [f.workspace.id])).rows[0].state).toBe("stopped");
  });

  it("delivers a shared message to the selected boot without exposing the binding in old answers", async () => {
    await f.activate(); expect((await f.hello()).status).toBe(200);
    const { runningInstance } = await read();
    expect(runningInstance).toMatch(/^[a-f0-9]{64}$/);
    const message = f.prompt();
    expect((await send(runningInstance, message)).status).toBe(201);
    const page = await read(false);
    expect(page).not.toHaveProperty("runningInstance");
    expect(CloudV2PromptStatusSchema.parse(page.items[0]).payload).toEqual(message);
    expect(await pull()).toMatchObject([{ runningOnly: true, payload: message }]);
    expect((await f.call(path(), "POST", f.prompt(), f.creator, headers)).status).toBe(400);
    expect((await f.send({ ...message, expectedRunningInstance: runningInstance } as typeof message)).status).toBe(400);
  });

  it.each(["queued", "inboxed"])("retires a %s message on boot replacement and lets later ordinary work through", async state => {
    expect((await f.hello()).status).toBe(200);
    const { runningInstance } = await read(), first = f.prompt();
    expect((await send(runningInstance, first)).status).toBe(201);
    if (state === "inboxed") {
      const [{ deliveryId }] = await pull();
      expect((await f.worker("prompts/ack", { userMessageId: first.userMessageId, deliveryId })).status).toBe(200);
    }
    const boot = randomUUID();
    await pool.query("UPDATE cloud_v2_workspaces SET worker_boot_id=$2 WHERE id=$1", [f.workspace.id, boot]);
    expect((await send(runningInstance, first)).status).toBe(200);
    expect((await send((await read()).runningInstance, first)).status).toBe(409);
    expect((await send(runningInstance)).status).toBe(409);
    const next = f.prompt();
    expect((await f.send(next)).status).toBe(201);
    expect(await pull(boot)).toMatchObject([{ payload: next }]);
    expect((await read()).items[0].state).toBe("failed");
  });

  it("keeps an old worker's strict delivery format and never offers it a bound message", async () => {
    expect((await f.hello()).status).toBe(200);
    expect((await send((await read()).runningInstance)).status).toBe(201);
    expect(await pull(f.boot, f.features)).toEqual([]);
    expect((await read()).items[0].state).toBe("failed");
    const next = f.prompt();
    expect((await f.send(next)).status).toBe(201);
    const [item] = await pull(f.boot, f.features);
    expect(item.payload).toEqual(next);
    expect(item).not.toHaveProperty("runningOnly");
  });
});
