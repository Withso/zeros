import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CloudV2PromptStatusSchema } from "./prompt-contract.js";
import { executionFixture, type ExecutionFixture } from "./execution/test-fixture.js";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
suite("model overload on a failed cloud prompt", () => {
  let pool: pg.Pool, f: ExecutionFixture;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 }); });
  afterAll(() => pool.end());
  beforeEach(async () => {
    f = await executionFixture(pool, { teamOwnership: true });
    await f.login(); await f.activate();
    expect((await f.hello()).status).toBe(200);
  });
  afterEach(async () => { await f?.close(); await f?.cp.teamSharing.signals.close(); });

  const report = (input: object) => f.app.request("/v2/cloud/worker/prompts/outcome", {
    method: "POST", body: JSON.stringify(input), headers: {
      "content-type": "application/json", authorization: `Bearer ${f.token}`, "x-zeros-worker-boot": f.boot,
      "x-zeros-worker-features": f.features, "X-Zeros-Model-Overloaded": "1",
    },
  });
  async function status(features = "prompt-begun-v1, model-overload-v1", shared = true, cache = false) {
    const response = await f.call(`/v1/cloud-v2/workspaces/${f.workspace.id}/prompts?chatId=chat&includePayload=${cache}`,
      "GET", undefined, shared ? f.viewer : f.creator, {
        ...(shared ? { "X-Zeros-Team-Sharing": "1" } : {}), ...(cache ? { "X-Zeros-Chat-Cache": "1" } : {}),
        ...(features ? { "X-Zeros-Client-Features": features } : {}),
      });
    expect(response.status).toBe(200);
    return (await response.json()).items[0];
  }

  it("binds overload to the failed dispatch, with or without the payload, only for opted-in readers", async () => {
    const { begin } = await f.dispatch();
    const failed = { ...begin, state: "failed" };
    expect((await report({ ...failed, dispatchId: randomUUID() })).status).toBe(409);
    expect((await status()).modelOverloaded).toBeUndefined();
    expect((await report(failed)).status).toBe(200);
    expect((await f.worker("prompts/outcome", failed)).status).toBe(200);
    const legacy = await status("");
    expect(legacy).toEqual({ receipt: expect.objectContaining({ userMessageId: begin.userMessageId }),
      state: "failed", cancelRequested: false, payload: null });
    expect(await status("prompt-begun-v1,model-overload-v10", false)).toEqual({ ...legacy, begun: true });
    expect(await status()).toEqual({ ...legacy, begun: true, modelOverloaded: true });
    expect(await status("model-overload-v1", false, true)).toMatchObject({
      modelOverloaded: true, payload: { userMessageId: begin.userMessageId },
    });
    const released = CloudV2PromptStatusSchema.omit({ modelOverloaded: true });
    expect(released.parse(legacy)).toEqual(legacy);
    expect(released.safeParse(await status()).success).toBe(false);
  });

  it("keeps an old worker failure unknown even if a later report claims overload", async () => {
    const { begin } = await f.dispatch();
    const failed = { ...begin, state: "failed" };
    expect((await f.worker("prompts/outcome", failed)).status).toBe(200);
    expect((await report(failed)).status).toBe(200);
    expect(await status()).toEqual({ receipt: expect.any(Object), state: "failed", cancelRequested: false, payload: null, begun: true });
  });

  it.each(["cancelled", "completed"])("never marks a %s turn as overloaded", async state => {
    const { begin } = await f.dispatch();
    expect((await report({ ...begin, state })).status).toBe(200);
    expect(await status()).not.toHaveProperty("modelOverloaded");
  });
});
