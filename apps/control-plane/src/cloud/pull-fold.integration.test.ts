import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { executionFixture, type ExecutionFixture } from "./execution/test-fixture.js";

// The folded pull reads the worker session first in its own transaction; nothing a boot does before that check may
// affect another boot's delivery.
const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
suite("folded prompt pull", () => {
  let pool: pg.Pool, f: ExecutionFixture;
  const features = () => `${f.features},push-signals-v1`;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 }); });
  afterAll(async () => pool.end());
  beforeEach(async () => {
    f = await executionFixture(pool, { teamOwnership: true });
    await f.login(); await f.activate();
    expect((await f.hello(features())).status).toBe(200);
  });
  afterEach(async () => { vi.restoreAllMocks(); await f?.close(); });

  // A queued prompt in "chat", returned once its delivery wake has reached this process: no later poll sees that wake.
  const queued = async () => {
    const userMessageId = randomUUID();
    const woke = new Promise<void>(resolve => {
      const wake = f.cp.promptSignals.wake.bind(f.cp.promptSignals);
      vi.spyOn(f.cp.promptSignals, "wake").mockImplementation(id => { wake(id); if (id === f.workspace.id) resolve(); });
    });
    expect((await f.send(f.prompt(userMessageId))).status).toBeLessThan(300);
    await woke;
    return userMessageId;
  };
  const stop = async () => {
    expect((await f.call(`/v1/cloud-v2/workspaces/${f.workspace.id}/prompts/stop`, "POST", { chatId: "chat", throughEpoch: "0" }, f.creator, { "X-Zeros-Team-Sharing": "1" })).status).toBe(200);
  };
  // A pending Stop: the pull reply's stops list names the chat.
  const stopped = async () => { await queued(); await stop(); };
  const pullWith = (boot: string, body: BodyInit, length?: number) => f.app.request("/v2/cloud/worker/prompts/pull", { method: "POST", body,
    headers: { authorization: `Bearer ${f.token}`, "x-zeros-worker-boot": boot, "x-zeros-worker-features": features(), "content-type": "application/json",
      ...(length === undefined ? {} : { "content-length": String(length) }) }, ...(body instanceof ReadableStream ? { duplex: "half" } : {}) } as RequestInit);

  it("never lets a replaced boot take the long-poll slot from the current boot", async () => {
    const old = f.boot, current = randomUUID();
    expect((await f.worker("prompts/pull", { waitMs: 0, held: [] }, { features: features() })).status).toBe(200);
    await pool.query("UPDATE cloud_v2_workspaces SET worker_boot_id=$2 WHERE id=$1", [f.workspace.id, current]);
    await pool.query("INSERT INTO cloud_v2_execution_boots(workspace_id,boot_id,worker_token_hash) SELECT id,$2,worker_token_hash FROM cloud_v2_workspaces WHERE id=$1 ON CONFLICT DO NOTHING", [f.workspace.id, current]).catch(() => {});
    // The prompt is queued and its wake delivered first; the current boot holds it, so only the Stop can answer its poll.
    const prompt = await queued();
    // The current boot's long poll arrives first and is still sending its body.
    const payload = JSON.stringify({ waitMs: 60_000, held: [prompt] });
    let send!: (value: Uint8Array) => void, end!: () => void;
    const stream = new ReadableStream<Uint8Array>({ start(controller) { send = value => controller.enqueue(value); end = () => controller.close(); } });
    const currentPoll = pullWith(current, stream, Buffer.byteLength(payload));
    await new Promise(resolve => setTimeout(resolve, 20));
    // The replaced boot's long poll comes next and is refused; its pull transaction is held open meanwhile.
    const pull = f.cp.store.prompts!.pull.bind(f.cp.store.prompts);
    let release!: () => void; const held = new Promise<void>(resolve => { release = resolve; });
    let first = true;
    vi.spyOn(f.cp.store.prompts!, "pull").mockImplementation(async (...args) => {
      if (first) { first = false; await held; }
      return pull(...args);
    });
    const stale = f.worker("prompts/pull", { waitMs: 60_000, held: [] }, { boot: old, features: features() });
    await new Promise(resolve => setTimeout(resolve, 50));
    // The current boot finishes its body while the replaced boot's request is still in flight; then a Stop is queued.
    send(new TextEncoder().encode(payload)); end();
    await new Promise(resolve => setTimeout(resolve, 100));
    await stop();
    const reply = await currentPoll;
    release();
    expect(reply.status, await reply.clone().text()).toBe(200);
    expect((await reply.json()).stops).toEqual([{ chatId: "chat", epoch: "1" }]);
    expect((await stale).status).toBe(401);
  });

  it("answers a pull larger than the small-body gate, Stop included", async () => {
    await stopped();
    const payload = JSON.stringify({ waitMs: 0, held: Array.from({ length: 128 }, (_, i) => `${i}-${"€".repeat(200)}`) });
    expect(Buffer.byteLength(payload)).toBeGreaterThan(64 * 1024);
    const reply = await pullWith(f.boot, payload, Buffer.byteLength(payload));
    expect(reply.status, await reply.clone().text()).toBe(200);
    expect((await reply.json()).stops).toEqual([{ chatId: "chat", epoch: "1" }]);
  });
});
