import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Hono } from "hono";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "../authz.js";
import { withSystemTx } from "../db.js";
import { resetMigratedTestDatabase } from "../test-database.js";
import { grantTestPro } from "../test-pro.js";
import { createCloudV2Routes, type CloudV2RouteDeps } from "./routes.js";
import { createCloudV2WorkerRoutes, type CloudV2WorkerRouteDeps } from "./worker-routes.js";
import { CloudV2Store, type CloudV2Workspace, type CloudV2WorkspaceState } from "./store.js";
import { AGENT_CHAIN_LIMITS } from "./agent-hand-ons.js";
import { CloudV2PromptOutbox, CLOUD_V2_PROMPT_LIMITS } from "./prompt-outbox.js";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
suite("durable cloud prompt delivery", () => {
  let pool: pg.Pool, store: CloudV2Store, workspace: CloudV2Workspace;
  let creator: string, org: string, token: string, boot: string;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 5 }); });
  afterAll(async () => pool.end());
  beforeEach(async () => {
    await resetMigratedTestDatabase(pool);
    store = new CloudV2Store(pool); creator = randomUUID(); org = randomUUID(); boot = randomUUID();
    await pool.query("INSERT INTO users(id,email,display_name) VALUES($1,$2,'User')", [creator, `${creator}@example.test`]);
    await grantTestPro(pool, creator);
    await pool.query(`INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed)
      VALUES($1,$2,'Org',$3,false,true)`, [org, `org-${org}`, creator]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner')", [org, creator]);
    workspace = await store.createWorkspace({ id: randomUUID(), organizationId: org, creatorUserId: creator,
      repository: "example/project", branch: "topic", baseBranch: "main", name: "Project", computerBuildId: null });
    token = await store.rotateWorkerToken(workspace.id);
    await store.acceptWorkerHello(token, boot);
  });
  function app(userId = creator, enabled = true, promptSpeedReady = async (): Promise<boolean | undefined> => true) {
    const api = new Hono();
    api.use("*", async (c, next) => { c.set("user", { id: userId } as never); await next(); });
    api.onError((error, c) => error instanceof HttpError
      ? c.json({ error: { code: error.code } }, error.status)
      : c.json({ error: { code: "internal" } }, 500));
    api.route("/", createCloudV2Routes({ store, bridgeBaseUrl: "wss://example.test", promptOutbox: enabled, promptSpeedReady } as CloudV2RouteDeps));
    api.route("/", createCloudV2WorkerRoutes({ store, runtimeSha256: "a".repeat(64), promptOutbox: enabled } as CloudV2WorkerRouteDeps));
    return api;
  }
  const prompt = (userMessageId = randomUUID(), extra: object = {}) => ({
    chatId: "native-chat", userMessageId, agentId: "codex", model: "gpt-6-luna", effort: "low",
    prompt: [{ type: "text", text: "Reply with exactly: ok" }], startedAt: 1234, ...extra,
  });
  function submit(input = prompt(), userId = creator, enabled = true) {
    return app(userId, enabled).request(`/v1/cloud-v2/workspaces/${workspace.id}/prompts`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input),
    });
  }
  function worker(path: string, body: object = {}, bootId = boot, workerToken = token, features = "") {
    return app().request(`/v2/cloud/worker/prompts/${path}`, { method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${workerToken}`, "x-zeros-worker-boot": bootId,
        "x-zeros-worker-features": features },
      body: JSON.stringify(body),
    });
  }
  function status(chatId = "native-chat", userId = creator) {
    return app(userId).request(`/v1/cloud-v2/workspaces/${workspace.id}/prompts?chatId=${encodeURIComponent(chatId)}`);
  }
  function stop(throughEpoch = "0") {
    return app().request(`/v1/cloud-v2/workspaces/${workspace.id}/prompts/stop`, { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ chatId: "native-chat", throughEpoch }),
    });
  }
  const takeBack = (input: ReturnType<typeof prompt>, userId = creator) =>
    app(userId).request(`/v1/cloud-v2/workspaces/${workspace.id}/prompts/take-back`, { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ chatId: input.chatId, userMessageId: input.userMessageId }) });

  it("takes back only the sender's waiting message, even after inbox and a lost reply", async () => {
    const input = prompt(), next = prompt();
    await submit(input);
    const item = await inbox();
    await submit(next);
    const page = async () => (await app().request(`/v1/cloud-v2/workspaces/${workspace.id}/prompts?chatId=native-chat`,
      { headers: { "X-Zeros-Client-Features": "prompt-take-back-v1" } })).json();
    expect((await page()).items[0].takeBack).toBe("available");
    expect((await takeBack({ ...input, chatId: "elsewhere" })).status).toBe(404);
    expect((await takeBack(input, randomUUID())).status).toBe(404);
    for (let attempt = 0; attempt < 2; attempt++) expect(await (await takeBack(input)).json()).toEqual({ takenBack: true });
    expect(await (await worker("begin", { userMessageId: input.userMessageId, deliveryId: item.deliveryId, dispatchId: randomUUID() })).json())
      .toMatchObject({ dispatch: false, state: "cancelled" });
    expect(await page()).toMatchObject({ epoch: "0", items: [{ state: "cancelled", takeBack: "withdrawn" }, { state: "queued" }] });
    expect((await (await status()).json()).items[0]).not.toHaveProperty("takeBack");
    expect((await pull()).prompts.map(row => row.receipt.userMessageId)).toEqual([next.userMessageId]);
  });

  it("cannot take back a begun message or a steer, and queues a revision last", async () => {
    const head = prompt(), waiting = prompt(), steer = prompt(randomUUID(), { mode: "steer" }), revised = prompt();
    await submit(head);
    const item = await inbox();
    expect(await (await worker("begin", { userMessageId: head.userMessageId, deliveryId: item.deliveryId, dispatchId: randomUUID() })).json())
      .toMatchObject({ dispatch: true });
    await submit(waiting); await submit(steer);
    for (const input of [head, steer]) expect(await (await takeBack(input)).json()).toEqual({ takenBack: false });
    expect(await (await takeBack(waiting)).json()).toEqual({ takenBack: true });
    expect(await (await submit(revised)).json()).toMatchObject({ receipt: { sequence: "4", epoch: "0" } });
    expect((await pull()).prompts.map(row => row.receipt.userMessageId)).toEqual([steer.userMessageId]);
  });

  async function pull() {
    const response = await worker("pull", { waitMs: 0 }); expect(response.status).toBe(200);
    return await response.json() as { prompts: { receipt: { userMessageId: string; sequence: string; epoch: string }; payload: ReturnType<typeof prompt>; deliveryId: string }[]; stops: { chatId: string; epoch: string }[] };
  }
  async function inbox() {
    const item = (await pull()).prompts[0]!;
    const receipt = await worker("ack", { userMessageId: item.receipt.userMessageId, deliveryId: item.deliveryId });
    expect(receipt.status).toBe(200); expect(await receipt.json()).toMatchObject({ state: "inboxed" });
    return item;
  }

  it.each([
    { kind: "workspace_token", createdBySessionId: null, person: false },
    { kind: "api_key", createdBySessionId: "parent-session", person: false },
    { kind: "api_key", createdBySessionId: null, person: false },
    { kind: null, createdBySessionId: null, person: true },
  ] as const)("renews the machine cap only for person-authenticated prompts ($kind, $createdBySessionId)", async ({ kind, createdBySessionId, person }) => {
    await pool.query(`UPDATE cloud_v2_workspaces SET active_at=now(), running_at=now()-interval '13 hours',
      machine_person_activity_at=now()-interval '13 hours' WHERE id=$1`, [workspace.id]);
    const cutoff = new Date(Date.now() - 20 * 60_000);
    const capped = async () => (await store.idleSince(cutoff)).some(row => row.id === workspace.id);
    expect(await capped()).toBe(true);
    if (kind === null) expect((await submit()).status).toBe(201);
    else await store.prompts.enqueueApi(workspace.id, creator, {
      chatId: "api-chat", userMessageId: randomUUID(), agentId: "codex", message: "Continue",
      senderCredential: { kind, credentialId: randomUUID() }, createdBySessionId,
    });
    expect(await capped()).toBe(!person);
    const deliveries = async (features: string) => (await (await worker("pull", { waitMs: 0, held: [] }, boot, token, features)).json()).prompts;
    const [capable] = await deliveries("prompt-activity-v1");
    const [legacy] = await deliveries("");
    expect(capable.personActivity).toBe(person ? undefined : false);
    expect(legacy).not.toHaveProperty("personActivity");
  });

  it.each([false, undefined])("refuses speed writes when wake support is %s without touching legacy sends", async ready => {
    const api = app(creator, true, async () => ready);
    const send = (body: object) => api.request(`/v1/cloud-v2/workspaces/${workspace.id}/prompts`, { method: "POST",
      headers: { "content-type": "application/json", "X-Zeros-Client-Features": "prompt-speed-v1" }, body: JSON.stringify(body) });
    for (const speed of ["fast", "off"]) {
      const refused = await send(prompt(undefined, { speed }));
      expect(refused.status).toBe(503);
      expect(await refused.json()).toMatchObject({ error: { code: "prompt_speed_unavailable" } });
    }
    expect((await (await status()).json()).items).toEqual([]);
    expect((await send(prompt())).status).toBe(201);
  });

  it.each([undefined, false])("replays accepted Fast messages when wake support is %s on a cold server", async ready => {
    const input = prompt(undefined, { speed: "fast" });
    const send = (api: Hono, change = {}) => api.request(`/v1/cloud-v2/workspaces/${workspace.id}/prompts`, {
      method: "POST", headers: { "content-type": "application/json", "X-Zeros-Client-Features": "prompt-speed-v1" },
      body: JSON.stringify({ ...input, ...change }),
    });
    const first = await send(app());
    expect(first.status).toBe(201);
    const cold = app(creator, true, async () => ready);
    const replay = await send(cold);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(await first.json());
    expect((await send(cold, { speed: "off" })).status).toBe(409);
    expect((await send(cold, { userMessageId: randomUUID() })).status).toBe(503);
    expect((await (await status()).json()).items).toHaveLength(1);
  });

  it.each(["fast", "off"])("freezes %s with the message, including replay and the first chat read", async speed => {
    const input = prompt(undefined, { speed }), path = `/v1/cloud-v2/workspaces/${workspace.id}/prompts`;
    const features = "prompt-cancel-cause-v1, prompt-speed-v1";
    const send = (change = {}) => app().request(path, { method: "POST",
      headers: { "content-type": "application/json", "X-Zeros-Client-Features": features }, body: JSON.stringify({ ...input, ...change }) });
    expect((await submit(input)).status).toBe(400);
    expect((await send({ speed: "unknown" })).status).toBe(400);
    expect((await send({ planReview: { id: randomUUID(), decision: "approve" } })).status).toBe(400);
    const first = await send();
    expect(first.status).toBe(201);
    expect(await (await send()).json()).toEqual(await first.json());
    expect((await send({ speed: speed === "fast" ? "off" : "fast" })).status).toBe(409);
    const list = async (features: string) => (await (await app().request(`${path}?chatId=native-chat&includePayload=true`, {
      headers: { "X-Zeros-Client-Features": features },
    })).json()).items[0].payload;
    expect(await list(features)).toEqual(input);
    expect(await list("prompt-speed-v10")).toEqual(prompt(input.userMessageId));
    expect((await (await status()).json()).items[0].payload).toEqual(prompt(input.userMessageId));
    expect((await store.listChats(workspace.id)).chats).toMatchObject([{ id: input.chatId, speed, fast: speed === "fast" }]);
    const batch = await (await worker("pull", { waitMs: 0 }, boot, token, "prompt-outbox-v1,prompt-speed-v1")).json();
    expect(batch.prompts[0].payload).toEqual(input);
  });

  it.each(["fast", "off"])("refuses an explicit %s before an older worker can run it", async speed => {
    const input = prompt(undefined, { speed });
    const sent = await app().request(`/v1/cloud-v2/workspaces/${workspace.id}/prompts`, { method: "POST",
      headers: { "content-type": "application/json", "X-Zeros-Client-Features": "prompt-speed-v1" }, body: JSON.stringify(input) });
    expect(sent.status).toBe(201);
    // No kept release is that old any more, so this is today's worker without the feature.
    const today: string[] = JSON.parse(readFileSync(new URL("../client-contracts/worker-next.json", import.meta.url), "utf8"))
      .headers["X-Zeros-Worker-Features"].split(",");
    expect(today).toEqual(expect.arrayContaining(["prompt-outbox-v1", "prompt-speed-v1"]));
    const features = today.filter(feature => feature !== "prompt-speed-v1").join(",");
    const batch = await (await worker("pull", { waitMs: 0 }, boot, token, features)).json();
    expect(batch.prompts).toEqual([]);
    const item = (await (await status()).json()).items[0];
    expect(item).toMatchObject({ state: "failed", payload: prompt(input.userMessageId) });
    expect(item.payload).not.toHaveProperty("speed");
    expect((await pool.query("SELECT begun_at FROM cloud_v2_prompt_outbox WHERE user_message_id=$1", [input.userMessageId])).rows[0].begun_at).toBeNull();
    const next = prompt();
    expect((await submit(next)).status).toBe(201);
    const followup = await (await worker("pull", { waitMs: 0 }, boot, token, features)).json();
    expect(followup.prompts[0].payload).toEqual(next);
  });

  it("commits before replying, replays the original receipt after a lost reply, and rejects a changed payload", async () => {
    const input = prompt();
    const first = await submit(input); expect(first.status).toBe(201);
    const receipt = await first.json();
    expect(receipt).toMatchObject({ receipt: { workspaceId: workspace.id, chatId: input.chatId, userMessageId: input.userMessageId, epoch: "0", sequence: "1", workspaceState: "running" } });
    const retry = await submit(input); expect(retry.status).toBe(200); expect(await retry.json()).toEqual(receipt);
    expect((await submit({ ...input, prompt: [{ type: "text", text: "different" }] })).status).toBe(409);
    expect((await (await status()).json()).items).toHaveLength(1);
  });

  it("preserves the native prompt route's explicit wake from an archived workspace", async () => {
    await store.transition(workspace.id, ["running"], "stopped");
    await store.requestLifecycle(workspace.id, creator, "archive");
    expect((await store.get(workspace.id, creator)).archivedAt).not.toBeNull();
    expect((await submit()).status).toBe(201);
    const woke = await store.get(workspace.id, creator);
    expect(woke.state).toBe("starting"); expect(woke.archivedAt).toBeNull();
  });

  describe("a message that the app sends by itself", () => {
    const planned = (lastStop: string | null, input = prompt()) => app().request(
      `/v1/cloud-v2/workspaces/${workspace.id}/prompts?lastStop=${encodeURIComponent(lastStop ?? "none")}`,
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) });
    const lifecycle = (action: "start" | "stop" | "archive" | "restart") =>
      app().request(`/v1/cloud-v2/workspaces/${workspace.id}/${action}`, { method: "POST" });
    const current = () => store.get(workspace.id, creator);
    const finishStop = () => store.transition(workspace.id, ["stopping"], "stopped");
    const refused = async (response: Response) => {
      expect(response.status).toBe(409); expect(await response.json()).toMatchObject({ error: { code: "workspace_stopped" } });
      expect((await (await status()).json()).items).toEqual([]);
    };

    it("is refused after a Stop from any device, also while it is still stopping, and leaves the workspace stopped", async () => {
      const { personStoppedAt: before } = await current(); expect(before).toBeNull();
      const stopped = await lifecycle("stop"); expect(stopped.status).toBe(202);
      expect((await stopped.json()).workspace.personStoppedAt).toMatch(/Z$/);
      await refused(await planned(before));
      expect((await current()).state).toBe("stopping");
      await finishStop();
      await refused(await planned(before));
      expect((await current()).state).toBe("stopped");
      // A message that the person sends still starts it, and a resume planned after the Stop does too.
      const { personStoppedAt: after } = await current();
      expect((await planned(after)).status).toBe(201); expect((await current()).state).toBe("starting");
    });

    it("starts a workspace that went to sleep by itself", async () => {
      await pool.query("UPDATE cloud_v2_workspaces SET active_at=now()-interval '1 hour' WHERE id=$1", [workspace.id]);
      await store.stopIdle(workspace.id, new Date(Date.now() - 20 * 60_000)); expect((await current()).state).toBe("stopping");
      await finishStop();
      expect(await current()).toMatchObject({ state: "stopped", personStoppedAt: null });
      expect((await planned(null)).status).toBe(201); expect((await current()).state).toBe("starting");
    });

    it("counts a person's Stop or Archive of a workspace that is already asleep or on its way there", async () => {
      await store.transition(workspace.id, ["running"], "stopping");
      expect((await lifecycle("stop")).status).toBe(200); const { personStoppedAt: first } = await current();
      expect(first).not.toBeNull(); await refused(await planned(null));
      await finishStop(); expect((await current()).personStoppedAt).toBe(first);
      await new Promise(resolve => setTimeout(resolve, 5));
      expect((await lifecycle("archive")).status).toBe(200); expect((await current()).personStoppedAt).not.toBe(first);
      await refused(await planned(first));
    });

    // A message sent while the workspace stops would wake it afterwards. A person's Stop that comes later ends that too.
    it.each([
      ["goes to sleep", "stop"], ["goes to sleep", "archive"], ["restarts", "stop"], ["is asleep", "archive"], ["goes to sleep", null], ["restarts", null],
    ] as const)("sent while the workspace %s: %s decides whether it still runs", async (when, action) => {
      if (when === "restarts") await lifecycle("restart");
      else await store.transition(workspace.id, ["running"], "stopping");
      for (const sent of [await planned(null), await submit()]) expect(sent.status).toBe(201);
      if (when === "is asleep") await finishStop();
      if (action) expect((await lifecycle(action)).status).toBe(200);
      if (when !== "is asleep") await finishStop();
      await store.prompts.wakePending();
      const states = (await (await status()).json()).items.map((item: { state: string }) => item.state);
      expect(await current()).toMatchObject(action ? { state: "stopped", archivedAt: action === "archive" ? expect.any(String) : null } : { state: "starting" });
      expect(states).toEqual(action ? ["cancelled", "cancelled"] : ["queued", "queued"]);
    });

    it("ends with an Archive of a workspace that failed to stop, so nothing starts it later", async () => {
      await store.transition(workspace.id, ["running"], "stopping");
      expect((await planned(null)).status).toBe(201);
      await store.transition(workspace.id, ["stopping"], "failed");
      expect((await lifecycle("archive")).status).toBe(200);
      await store.transition(workspace.id, ["failed"], "stopped"); await store.prompts.wakePending();
      expect(await current()).toMatchObject({ state: "stopped", archivedAt: expect.any(String) });
      expect((await (await status()).json()).items).toMatchObject([{ state: "cancelled" }]);
    });

    it("doesn't wake a workspace whose Archive holds it at the very moment it would", async () => {
      await store.transition(workspace.id, ["running"], "stopping");
      expect((await planned(null)).status).toBe(201); await finishStop();
      const holder = await pool.connect(), waiting = () => pool.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'").then(({ rows }) => rows[0]!.n);
      try {
        await holder.query("BEGIN"); await holder.query("SELECT 1 FROM cloud_v2_workspaces WHERE id=$1 FOR UPDATE", [workspace.id]);
        // The Archive queues for the row first, the wake behind it.
        const archive = lifecycle("archive"); await vi.waitFor(async () => expect(await waiting()).toBe(1));
        const wake = store.prompts.wakePending(); await vi.waitFor(async () => expect(await waiting()).toBe(2));
        await holder.query("COMMIT"); expect((await archive).status).toBe(200); await wake;
      } finally { holder.release(); }
      expect(await current()).toMatchObject({ state: "stopped", archivedAt: expect.any(String) });
    });

    it("keeps its place through a Restart, and an ordinary message never asks", async () => {
      expect((await lifecycle("restart")).status).toBe(202); expect((await current()).personStoppedAt).toBeNull();
      expect((await planned(null)).status).toBe(201);
      await lifecycle("stop"); await finishStop();
      expect((await submit()).status).toBe(201); expect((await current()).state).toBe("starting");
    });

    it("returns the saved receipt when its reply was lost, though a Stop came since, and that Stop cancelled it", async () => {
      const input = prompt(); const sent = await planned(null, input); expect(sent.status).toBe(201);
      await lifecycle("stop"); await finishStop();
      const again = await planned(null, input); expect(again.status).toBe(200); expect(await again.json()).toEqual(await sent.json());
      expect((await (await status()).json()).items).toMatchObject([{ state: "cancelled" }]);
      expect((await current()).state).toBe("stopped");
    });

    it("never outlives a Stop that arrives at the same time", async () => {
      for (let round = 0; round < 8; round++) {
        const { personStoppedAt: known } = await current();
        await Promise.all(round % 2 ? [planned(known), lifecycle("stop")] : [lifecycle("stop"), planned(known)]);
        await finishStop(); await store.prompts.wakePending();
        expect((await current()).state).toBe("stopped");
        expect((await (await status()).json()).items.filter((item: { state: string }) => item.state !== "cancelled")).toEqual([]);
        await store.transition(workspace.id, ["stopped"], "running");
      }
    });

    it("refuses a last Stop that isn't a time", async () => {
      for (const value of ["", "yesterday", "NONE"]) expect((await app().request(`/v1/cloud-v2/workspaces/${workspace.id}/prompts?lastStop=${value}`,
        { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(prompt()) })).status).toBe(400);
    });
  });

  it("saves without a socket or VM, owns one explicit wake, and passive status never wakes", async () => {
    await store.transition(workspace.id, ["running"], "stopped");
    expect((await status()).status).toBe(200);
    expect((await store.get(workspace.id, creator)).state).toBe("stopped");
    const input = prompt(); const first = await submit(input); expect(first.status).toBe(201);
    expect((await store.get(workspace.id, creator)).state).toBe("starting");
    await store.transition(workspace.id, ["starting"], "stopped");
    expect((await submit(input)).status).toBe(200);
    expect((await store.get(workspace.id, creator)).state).toBe("stopped");
    expect((await (await status()).json()).items[0].payload).toEqual(input);
  });

  it("can refresh receipt states without reading or retransmitting saved prompt bodies", async () => {
    const input = prompt(); expect((await submit(input)).status).toBe(201);
    const response = await app().request(`/v1/cloud-v2/workspaces/${workspace.id}/prompts?chatId=native-chat&includePayload=false`);
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result.items).toMatchObject([{ receipt: { userMessageId: input.userMessageId }, state: "queued", payload: null }]);
    expect(JSON.stringify(result)).not.toContain("Reply with exactly");
    expect((await (await status()).json()).items[0].payload).toEqual(input);
  });

  it("orders concurrent sends per chat and does not dispatch the next before the first settles", async () => {
    const inputs = Array.from({ length: 6 }, () => prompt());
    const responses = await Promise.all(inputs.map(input => submit(input)));
    expect(responses.map(response => response.status)).toEqual(inputs.map(() => 201));
    const receipts = await Promise.all(responses.map(response => response.json()));
    expect(receipts.map(value => Number(value.receipt.sequence)).sort((a,b) => a-b)).toEqual([1,2,3,4,5,6]);
    const first = await inbox();
    expect(first.receipt.sequence).toBe("1"); expect((await pull()).prompts).toEqual([]);
    const dispatchId = randomUUID();
    expect(await (await worker("begin", { userMessageId: first.receipt.userMessageId, deliveryId: first.deliveryId, dispatchId })).json()).toMatchObject({ dispatch: true });
    expect((await pull()).prompts).toEqual([]);
    expect((await worker("outcome", { userMessageId: first.receipt.userMessageId, dispatchId, state: "completed" })).status).toBe(200);
    expect((await pull()).prompts[0]?.receipt.sequence).toBe("2");
  });

  it("delivers an edit during an answer, keeping an ordinary follow-up behind it", async () => {
    expect((await submit()).status).toBe(201);
    const first = await inbox();
    const { userMessageId } = first.receipt;
    const dispatchId = randomUUID();
    expect((await worker("begin", { userMessageId, deliveryId: first.deliveryId, dispatchId })).status).toBe(200);
    expect((await worker("outcome", { userMessageId, dispatchId, state: "accepted" })).status).toBe(200);
    const edit = prompt(undefined, { userMessageId: "edit-v1-" + randomUUID() });
    expect((await submit(edit)).status).toBe(201);
    expect((await submit()).status).toBe(201);
    expect((await pull()).prompts.map(item => item.payload)).toEqual([edit]);
  });

  it("separates inbox ACK from provider dispatch and never replays an ambiguous old-boot dispatch", async () => {
    const input = prompt(); expect((await submit(input)).status).toBe(201);
    const first = await inbox();
    expect((await (await status()).json()).items[0].state).toBe("inboxed");
    const dispatchId = randomUUID();
    const begin = { userMessageId: input.userMessageId, deliveryId: first.deliveryId, dispatchId };
    expect(await (await worker("begin", begin)).json()).toMatchObject({ dispatch: true, state: "dispatching" });
    // live-v1: the turn's start is the first begin, kept across a replayed one.
    const begun = async () => (await pool.query("SELECT begun_at FROM cloud_v2_prompt_outbox WHERE user_message_id=$1", [input.userMessageId])).rows[0]?.begun_at;
    const firstBegun = await begun();
    expect(firstBegun).toBeInstanceOf(Date);
    expect(await (await worker("begin", begin)).json()).toMatchObject({ dispatch: true });
    expect(await begun()).toEqual(firstBegun);
    expect((await worker("begin", { ...begin, dispatchId: randomUUID() })).status).toBe(409);
    boot = randomUUID(); await store.acceptWorkerHello(token, boot);
    expect((await pull()).prompts).toEqual([]);
    expect((await (await status()).json()).items[0].state).toBe("interrupted");
    expect((await submit(input)).status).toBe(200);
    expect((await pull()).prompts).toEqual([]);
  });

  it("redelivers an inboxed entry to a new boot with the same message id and a fresh delivery lease", async () => {
    expect((await submit()).status).toBe(201); const first = await inbox(); const previousBoot = boot;
    boot = randomUUID(); await store.acceptWorkerHello(token, boot);
    const second = (await pull()).prompts[0]!;
    expect(second.receipt).toEqual(first.receipt); expect(second.deliveryId).not.toBe(first.deliveryId);
    expect((await worker("ack", { userMessageId: first.receipt.userMessageId, deliveryId: first.deliveryId }, previousBoot)).status).toBe(401);
  });

  it("Stop cancels queued and inboxed rows atomically and fences a claim racing provider handoff", async () => {
    const first = prompt(), second = prompt();
    expect((await submit(first)).status).toBe(201); expect((await submit(second)).status).toBe(201);
    const item = await inbox();
    expect(await (await stop()).json()).toEqual({ chatId: "native-chat", epoch: "1" });
    expect(await (await worker("begin", { userMessageId: first.userMessageId, deliveryId: item.deliveryId, dispatchId: randomUUID() })).json()).toMatchObject({ dispatch: false, state: "cancelled" });
    expect((await (await status()).json()).items.map((item: { state: string }) => item.state)).toEqual(["cancelled", "cancelled"]);
    const next = prompt(); expect((await submit(next)).status).toBe(201);
    expect((await stop()).status).toBe(200); // retry of an old Stop cannot cancel a new epoch
    expect((await pull()).prompts[0]?.receipt.userMessageId).toBe(next.userMessageId);
  });

  it("a session sign-out leaves accepted work deliverable but account or membership loss fences it", async () => {
    const input = prompt(); expect((await submit(input)).status).toBe(201);
    await pool.query(`INSERT INTO security_events(kind,user_id,provider_session_id) VALUES('session.revoked',$1,'signed-out-device')`, [creator]);
    const item = await inbox();
    expect(item.receipt.userMessageId).toBe(input.userMessageId);
    await pool.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [org, creator]);
    // Both membership-removal paths publish this event in their transaction.
    await pool.query("INSERT INTO security_events(kind,user_id,org_id) VALUES('organization.access_revoked',$1,$2)", [creator, org]);
    expect((await worker("begin", { userMessageId: input.userMessageId, deliveryId: item.deliveryId, dispatchId: randomUUID() })).status).toBe(401);
    expect((await status()).status).toBe(404);
    expect((await pool.query("SELECT state FROM cloud_v2_prompt_outbox WHERE workspace_id=$1", [workspace.id])).rows[0].state).toBe("interrupted");
  });

  it("fails closed for foreign owners, Personal organizations and an absent capability", async () => {
    expect((await submit(prompt(), randomUUID())).status).toBe(404);
    expect((await submit(prompt(), creator, false)).status).toBe(404);
    const document = await (await app().request(`/v1/cloud-v2/workspaces/${workspace.id}`)).json();
    expect(document.workspace.capabilities.promptOutbox).toBe(1);
    expect(document.workspace.promptTakeBack).toBe(1);
    const legacy = await (await app(creator, false).request(`/v1/cloud-v2/workspaces/${workspace.id}`)).json();
    expect(legacy.workspace.capabilities.promptOutbox).toBeUndefined();
    const personal = randomUUID();
    await pool.query(`INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed)
      VALUES($1,$2,'Local',$3,true,false)`, [personal, `personal-${personal}`, creator]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner')", [personal, creator]);
    await pool.query("UPDATE cloud_v2_workspaces SET org_id=$2 WHERE id=$1", [workspace.id, personal]);
    expect((await submit()).status).toBe(404);
  });

  it("bounds payloads and refuses non-native IDs or unexpected prompt fields before accepting work", async () => {
    for (const extra of [{ chatId: "cloud:foreign:chat" }, { unexpected: true }, { prompt: [{ type: "text", text: 12 }] }, { agentId: "other" }]) {
      expect((await submit(prompt(randomUUID(), extra))).status).toBe(400);
    }
    expect((await submit(prompt(randomUUID(), { prompt: [{ type: "text", text: "a".repeat(8 * 1024 * 1024) }] }))).status).toBe(413);
  });

  it("erases prompt payloads and receipts with chat and workspace deletion", async () => {
    expect((await submit()).status).toBe(201);
    await store.writeHistory(workspace.id, { chatDeletions: ["native-chat"] });
    expect((await pool.query("SELECT 1 FROM cloud_v2_prompt_outbox WHERE workspace_id=$1", [workspace.id])).rowCount).toBe(0);
    expect((await submit()).status).toBe(409);
    expect((await submit(prompt(randomUUID(), { chatId: "other-chat" }))).status).toBe(201);
    await store.revoke(workspace.id, true);
    expect((await pool.query("SELECT 1 FROM cloud_v2_prompt_outbox WHERE workspace_id=$1", [workspace.id])).rowCount).toBe(0);
  });

  it("does not wake a sleeping workspace after the last waiting message is taken back", async () => {
    await store.transition(workspace.id, ["running"], "stopping");
    const input = prompt();
    expect((await submit(input)).status).toBe(201);
    await store.transition(workspace.id, ["stopping"], "stopped");
    expect(await (await takeBack(input)).json()).toEqual({ takenBack: true });
    await store.prompts.wakePending();
    expect((await store.get(workspace.id, creator)).state).toBe("stopped");
  });

  it("resumes a send racing Stop only after Stop completes, and spends that wake once", async () => {
    await store.transition(workspace.id, ["running"], "stopping");
    expect((await submit()).status).toBe(201);
    await store.prompts.wakePending();
    expect((await store.get(workspace.id, creator)).state).toBe("stopping");
    await store.transition(workspace.id, ["stopping"], "stopped");
    await store.prompts.wakePending();
    expect((await store.get(workspace.id, creator)).state).toBe("starting");
    await store.transition(workspace.id, ["starting"], "stopped");
    await store.prompts.wakePending();
    expect((await store.get(workspace.id, creator)).state).toBe("stopped");
  });

  it("rechecks pending work when an idle-stop observation races enqueue", async () => {
    const cutoff = new Date(Date.now() - 60_000);
    await pool.query("UPDATE cloud_v2_workspaces SET active_at=now()-interval '1 hour' WHERE id=$1", [workspace.id]);
    expect(await store.idleSince(cutoff)).toHaveLength(1);
    expect((await submit()).status).toBe(201);
    await store.stopIdle(workspace.id, cutoff);
    expect((await store.get(workspace.id, creator)).state).toBe("running");
    await pool.query("UPDATE cloud_v2_workspaces SET active_at=now()-interval '1 hour' WHERE id=$1", [workspace.id]);
    expect(await store.idleSince(cutoff)).toHaveLength(0);
  });

  it("bounds rows and bytes without rejecting idempotent retries at capacity", async () => {
    const outbox = new CloudV2PromptOutbox(pool, { ...CLOUD_V2_PROMPT_LIMITS, pending: 1, bytes: 1024 });
    const input = prompt();
    await outbox.enqueue(workspace.id, creator, input as never);
    expect((await outbox.enqueue(workspace.id, creator, input as never)).replay).toBe(true);
    await expect(outbox.enqueue(workspace.id, creator, prompt() as never)).rejects.toMatchObject({ code: "prompt_outbox_full" });
    await outbox.stop(workspace.id, creator, "native-chat", "0");
    const byteBound = prompt(randomUUID(), { prompt: [{ type: "text", text: "x".repeat(1024) }] });
    await expect(outbox.enqueue(workspace.id, creator, byteBound as never)).rejects.toMatchObject({ code: "prompt_outbox_full" });
  });

  it("takes messages in a workspace however many it has finished", async () => {
    const outbox = new CloudV2PromptOutbox(pool);
    const first = prompt();
    await outbox.enqueue(workspace.id, creator, first as never);
    await outbox.stop(workspace.id, creator, "native-chat", "0");
    // Without the triggers, which would take seconds for so many rows.
    await pool.query(`BEGIN; SET LOCAL session_replication_role=replica;
      INSERT INTO cloud_v2_prompt_outbox(workspace_id,user_message_id,chat_id,creator_user_id,sequence,epoch,access_epoch,payload_hash,payload_bytes,receipt,state,terminal_at)
      SELECT workspace_id,'finished-'||n,chat_id,creator_user_id,sequence+n,epoch,access_epoch,payload_hash,0,receipt,'completed',now()
      FROM cloud_v2_prompt_outbox, generate_series(1,10000) n WHERE workspace_id='${workspace.id}' AND user_message_id='${first.userMessageId}';
      UPDATE cloud_v2_prompt_chats SET next_sequence=10001 WHERE workspace_id='${workspace.id}'; COMMIT`);
    expect((await outbox.enqueue(workspace.id, creator, prompt() as never)).replay).toBe(false);
    // Unfinished ones still count, so a full queue is refused here as well.
    await expect(new CloudV2PromptOutbox(pool, { ...CLOUD_V2_PROMPT_LIMITS, pending: 1 }).enqueue(workspace.id, creator, prompt() as never))
      .rejects.toMatchObject({ code: "prompt_outbox_full", message: "The saved message queue is full. Wait for messages to finish" });
  });

  it("closes a chat to agents after a person's Stop by either way, and after no other, until a person writes", async () => {
    const chatId = "native-chat", outbox = store.prompts, token = await store.rotateWorkerToken(workspace.id), bootId = randomUUID();
    await store.acceptWorkerHello(token, bootId);
    const send = (kind: "workspace_token" | "api_key") => outbox.enqueueApi(workspace.id, creator, { chatId, userMessageId: randomUUID(), agentId: "codex", message: "Go on",
      senderCredential: { kind, credentialId: randomUUID() } });
    const refused = () => expect(send("workspace_token")).rejects.toMatchObject({ status: 409, code: "stopped_by_person" });
    const epoch = async () => (await pool.query("SELECT epoch::text FROM cloud_v2_prompt_chats WHERE workspace_id=$1 AND chat_id=$2", [workspace.id, chatId])).rows[0].epoch as string;

    await send("workspace_token");
    await outbox.stop(workspace.id, creator, chatId, await epoch(), undefined, "agent");
    await send("workspace_token");
    await outbox.stopWorker(token, bootId, { chatId, throughEpoch: await epoch() });
    await send("workspace_token");

    await outbox.stopWorker(token, bootId, { chatId, throughEpoch: await epoch() }, true);
    await refused();
    await send("api_key");
    await send("workspace_token");

    // The person's Stop comes a moment after an agent's.
    const before = await epoch();
    await outbox.stop(workspace.id, creator, chatId, before, undefined, "agent");
    await outbox.stop(workspace.id, creator, chatId, before);
    await refused();
    const own = prompt(randomUUID(), { chatId });
    expect((await submit(own)).status).toBe(201);
    // Its answer was lost and it is sent again, after the person has written.
    await outbox.stop(workspace.id, creator, chatId, before);
    await send("workspace_token");
  });

  describe("rounds between agents without a person", () => {
    const send = (from: string | null, to: string) => store.prompts.enqueueApi(workspace.id, creator, { chatId: to, userMessageId: randomUUID(), agentId: "codex", message: "Your turn",
      createdBySessionId: from, senderCredential: { kind: "workspace_token", credentialId: randomUUID(), workspaceId: workspace.id } });
    const end = () => pool.query("UPDATE cloud_v2_prompt_outbox SET state='completed',terminal_at=clock_timestamp() WHERE workspace_id=$1 AND state='queued'", [workspace.id]);
    const person = async (chatId: string) => { expect((await submit(prompt(randomUUID(), { chatId }))).status).toBe(201); await end(); };
    const later = (minutes: number) => pool.query("UPDATE cloud_v2_prompt_chats SET person_wrote_at=person_wrote_at-make_interval(mins=>$2) WHERE workspace_id=$1", [workspace.id, minutes]);
    const chat = async (chatId: string) => (await pool.query("SELECT agent_hand_ons AS count FROM cloud_v2_prompt_chats WHERE workspace_id=$1 AND chat_id=$2", [workspace.id, chatId])).rows[0].count as number;
    /** How many go through before Zeros says stop. */
    async function rounds(chats: string[], most = 100) {
      for (let count = 0; count < most; count++) {
        const refused = await send(chats[count % chats.length]!, chats[(count + 1) % chats.length]!).then(() => null, (error: HttpError) => error);
        if (refused) return { count, code: refused.code, message: refused.message };
        await end();
      }
      return { count: most };
    }

    it("stops quick rounds of two and of three chats, and goes on when a person writes or time has passed", async () => {
      await person("a");
      expect(await rounds(["a", "b"])).toEqual({ count: 20, code: "agents_without_person", message: "Zeros stopped this message: agents have handed work on 20 times within a minute without a person. " +
        "Say what is open and end your turn. It goes on when the person writes." });
      expect((await store.prompts.list(workspace.id, creator, "b")).items).toHaveLength(10);
      await later(15);
      expect(await rounds(["a", "b"])).toMatchObject({ count: 15, message: expect.stringContaining("35 times in 15 minutes") });
      await person("a");
      expect(await rounds(["a", "b", "c"])).toMatchObject({ count: 20 });
      await later(100_000);
      await pool.query("UPDATE cloud_v2_prompt_chats SET agent_hand_ons=499 WHERE workspace_id=$1", [workspace.id]);
      expect(await rounds(["a", "b"])).toMatchObject({ count: 1 });
    });

    it("gives a turn that a message joins the higher number, and lets whoever wrote last count", async () => {
      await person("a"); await rounds(["a", "b"], 7);
      expect([await chat("a"), await chat("b")]).toEqual([6, 7]);
      await send("b", "c"); await send("a", "c");
      expect(await chat("c")).toBe(8);
      await end();
      await send("a", "c");
      expect(await chat("c")).toBe(7);
      // A person writes there during the turn, and the second chat still answers what it was given before.
      expect((await submit(prompt(randomUUID(), { chatId: "c" }))).status).toBe(201);
      expect(await chat("c")).toBe(0);
      await send("b", "c");
      expect(await chat("c")).toBe(1);
      // Its running turn goes on with the person's work.
      await send("a", "b");
      expect(await chat("b")).toBe(7);
      await send("c", "b");
      expect(await chat("b")).toBe(2);
    });

    it("takes the workspace's busiest chat when its shared key names none", async () => {
      await person("a"); await rounds(["a", "b"]);
      await expect(send(null, "e")).rejects.toMatchObject({ code: "agents_without_person" });
      expect((await pool.query("SELECT 1 FROM cloud_v2_prompt_chats WHERE workspace_id=$1 AND chat_id='e'", [workspace.id])).rowCount).toBe(0);
    });

    it("lets one person's agents send 300 messages within an hour, over all their workspaces", async () => {
      await person("a"); await send("a", "b");
      await pool.query(`INSERT INTO cloud_v2_prompt_outbox(workspace_id,user_message_id,chat_id,creator_user_id,sequence,epoch,access_epoch,payload_hash,payload_bytes,receipt,state,terminal_at,created_at,sender_credential_kind,sender_credential_id)
        SELECT workspace_id,gen_random_uuid()::text,chat_id,creator_user_id,1000+n,epoch,access_epoch,payload_hash,0,receipt,'completed',now(),now()-interval '40 minutes',sender_credential_kind,sender_credential_id
        FROM cloud_v2_prompt_outbox,generate_series(1,298) n WHERE workspace_id=$1 AND sender_credential_kind IS NOT NULL`, [workspace.id]);
      const other = await store.createWorkspace({ id: randomUUID(), organizationId: workspace.organizationId, creatorUserId: creator, name: "Other", repository: workspace.repository, branch: "work", baseBranch: "main", computerBuildId: null });
      const sendThere = () => store.prompts.enqueueApi(other.id, creator, { chatId: "there", userMessageId: randomUUID(), agentId: "codex", message: "Your turn", createdBySessionId: "a",
        senderCredential: { kind: "workspace_token", credentialId: randomUUID(), workspaceId: workspace.id } });
      await sendThere();
      await expect(sendThere()).rejects.toMatchObject({ code: "agents_without_person", message: "Zeros stopped this message: this person's agents have sent 300 messages within an hour. " +
        "Say what is open and end your turn. The next one can go out in 20 minutes." });
      await person("a");
      await pool.query("UPDATE cloud_v2_prompt_outbox SET created_at=created_at-interval '20 minutes' WHERE workspace_id=$1", [workspace.id]);
      await sendThere();
    });
  });

  describe("a chain of agents", () => {
    type From = { workspaceId?: string; chatId: string | null };
    const send = (from: From, to: string, workspaceId = workspace.id) => store.prompts.enqueueApi(workspaceId, creator, { chatId: to, userMessageId: randomUUID(), agentId: "codex", message: "Your part",
      createdBySessionId: from.chatId, senderCredential: { kind: "workspace_token", credentialId: randomUUID(), workspaceId: from.workspaceId ?? workspace.id } });
    const person = async (chatId: string) => { expect((await submit(prompt(randomUUID(), { chatId }))).status).toBe(201); };
    const end = (...chats: string[]) => pool.query("UPDATE cloud_v2_prompt_outbox SET state='completed',terminal_at=clock_timestamp() WHERE state='queued' AND chat_id=ANY($1)", [chats]);
    const chain = async (chatId: string) => (await pool.query("SELECT agent_depth AS depth,chain_chat_id AS chat,chain_workspace_id AS workspace FROM cloud_v2_prompt_chats WHERE chat_id=$1", [chatId])).rows[0];
    const other = (extra: object = {}) => store.createWorkspace({ id: randomUUID(), organizationId: org, creatorUserId: creator, name: "Other", repository: "example/project",
      branch: "work", baseBranch: "main", computerBuildId: null, ...extra });
    const tooDeep = { status: 409, code: "agent_chain_too_deep", message: "Zeros didn't make this chat: agents may make chats three below the one where a person wrote, and this chat is the third. " +
      "Do the work here, or say what is open and end your turn." };
    const busy = { status: 429, code: "agent_chain_busy", message: "Zeros stopped this message: 8 chats of this work are already working, the most at once. Do the work here, or wait until one has finished and send it again." };

    it("has the limits of the shared rules", async () => {
      const { WORKSPACE_CHAIN_LIMITS } = await import(new URL("../../../../packages/protocol/src/workspace-delegation.ts", import.meta.url).href);
      expect(AGENT_CHAIN_LIMITS).toEqual(WORKSPACE_CHAIN_LIMITS);
    });

    it("makes chats three below the person's, in other workspaces too, and keeps in which chat the person wrote", async () => {
      const there = await other(), begun = { workspace: workspace.id, chat: "a" };
      await person("a");
      await send({ chatId: "a" }, "b"); await send({ chatId: "b" }, "c", there.id); await send({ workspaceId: there.id, chatId: "c" }, "d");
      expect([await chain("a"), await chain("b"), await chain("c"), await chain("d")]).toEqual([{ depth: 0, workspace: null, chat: null }, { depth: 1, ...begun }, { depth: 2, ...begun }, { depth: 3, ...begun }]);
      await expect(send({ chatId: "d" }, "e")).rejects.toMatchObject(tooDeep);
      await expect(other({ initialPrompt: { chatId: "e", userMessageId: randomUUID(), agentId: "codex", message: "Your part", createdBySessionId: "d",
        senderCredential: { kind: "workspace_token", credentialId: randomUUID(), workspaceId: workspace.id } } })).rejects.toMatchObject(tooDeep);
      expect((await pool.query("SELECT 1 FROM cloud_v2_workspaces")).rowCount).toBe(2);
      expect(await chain("e")).toBeUndefined();
      // Chats that are there already hear from it: a second task, and an answer to the person's.
      await send({ chatId: "d" }, "b"); await send({ chatId: "d" }, "a");
      expect((await chain("b")).depth).toBe(1);
      // A person writes there: it begins anew, and what it made stays where it was.
      await person("d");
      expect(await chain("d")).toEqual({ depth: 0, workspace: null, chat: null });
      await send({ chatId: "d" }, "e");
      expect(await chain("e")).toEqual({ depth: 1, workspace: workspace.id, chat: "d" });
      expect((await chain("c")).depth).toBe(2);
    });

    it("lets whoever wrote last count for the chain as well", async () => {
      await person("a"); await send({ chatId: "a" }, "b");
      await person("c"); await send({ chatId: "c" }, "b");
      expect((await chain("b")).chat).toBe("c");
      await send({ chatId: "a" }, "b");
      expect(await chain("b")).toMatchObject({ depth: 1, chat: "c" });
    });

    it("lets eight of twelve begin that are asked for together, and gives a place back at its end", async () => {
      const there = await other(), chats = Array.from({ length: 12 }, (_, n) => `child-${n}`);
      await person("a");
      const all = await Promise.allSettled(chats.map((chatId, n) => send({ chatId: "a" }, chatId, n % 2 ? there.id : workspace.id)));
      const begun = chats.filter((_, n) => all[n]!.status === "fulfilled"), refused = chats.filter((_, n) => all[n]!.status === "rejected");
      expect([begun.length, refused.length]).toEqual([8, 4]);
      for (const result of all) if (result.status === "rejected") expect(result.reason).toMatchObject(busy);
      // Those at work hear more, the person's own chat hears from them, and another chain has places of its own.
      await send({ chatId: "a" }, begun[0]!, chats.indexOf(begun[0]!) % 2 ? there.id : workspace.id);
      await end("a");
      await send({ workspaceId: chats.indexOf(begun[1]!) % 2 ? there.id : workspace.id, chatId: begun[1]! }, "a");
      await person("z"); await send({ chatId: "z" }, "y");
      await expect(send({ chatId: "a" }, refused[0]!)).rejects.toMatchObject(busy);
      await end(begun[2]!);
      await send({ chatId: "a" }, refused[0]!);
      await expect(send({ chatId: "a" }, begun[2]!, chats.indexOf(begun[2]!) % 2 ? there.id : workspace.id)).rejects.toMatchObject(busy);
      // A stopped one has ended, also before its machine says so.
      await pool.query("UPDATE cloud_v2_prompt_outbox SET state='accepted' WHERE chat_id=$1", [begun[3]]);
      await store.prompts.stop(chats.indexOf(begun[3]!) % 2 ? there.id : workspace.id, creator, begun[3]!, "0");
      await send({ chatId: "a" }, refused[1]!);
    });

    it("gives the last free place once when two are asked for in different workspaces", async () => {
      const there = await other();
      await person("a");
      for (let n = 0; n < 7; n++) await send({ chatId: "a" }, `child-${n}`);
      const waits = async () => (await pool.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event='advisory' AND query LIKE '%cloud-agent-chain%'")).rowCount;
      let second!: Promise<unknown>;
      await withSystemTx(pool, async tx => {
        await store.prompts.enqueueApi(workspace.id, creator, { chatId: "eighth", userMessageId: randomUUID(), agentId: "codex", message: "Your part", createdBySessionId: "a",
          senderCredential: { kind: "workspace_token", credentialId: randomUUID(), workspaceId: workspace.id } }, tx);
        let settled = false;
        second = send({ chatId: "a" }, "ninth", there.id).then(() => null, (error: unknown) => error).finally(() => { settled = true; });
        // It has reached the first one's place, or passed it.
        await vi.waitFor(async () => { if (!settled) expect(await waits()).toBe(1); }, { timeout: 5_000 });
      });
      expect(await second).toMatchObject(busy);
    });

    it("lets a worker answer the chat that made it, also while eight work", async () => {
      const there = await other();
      await person("a"); await send({ chatId: "a" }, "lead", there.id);
      for (let n = 0; n < 7; n++) await send({ workspaceId: there.id, chatId: "lead" }, `worker-${n}`);
      // The lead has given out its work and waits for the answers.
      await end("lead", "a"); await send({ chatId: "a" }, "eighth");
      await expect(send({ chatId: "eighth" }, "lead", there.id)).rejects.toMatchObject(busy);
      // A second task from another chat doesn't change who made it.
      await send({ chatId: "eighth" }, "worker-0");
      await send({ chatId: "worker-0" }, "lead", there.id);
      // The person's own chat hears from it too, though another one made it.
      await send({ chatId: "worker-0" }, "a");
      expect((await pool.query("SELECT maker_chat_id AS chat FROM cloud_v2_prompt_chats WHERE maker_chat_id IS NOT NULL ORDER BY 1")).rows.map(row => row.chat)).toEqual(["a", "a", ...Array(7).fill("lead")]);
    });

    it("has a chat without a message until now in the chain too, and never takes its first one for a person's", async () => {
      await person("a"); await end("a");
      const idle = Array.from({ length: 30 }, (_, n) => `idle-${n}`);
      await pool.query("INSERT INTO cloud_v2_chats(workspace_id,chat_id,row) SELECT $1,id,jsonb_build_object('id',id) FROM unnest($2::text[]) id", [workspace.id, idle]);
      let sent = 0, refused: HttpError | undefined;
      for (const id of idle) for (const [from, to] of [["a", id], [id, "a"]] as const) {
        if (refused) break;
        refused = await send({ chatId: from }, to).then(() => undefined, (error: HttpError) => error);
        if (!refused) { sent++; await end(to); }
      }
      expect([sent, refused?.code]).toEqual([20, "agents_without_person"]);
      expect(await chain("idle-0")).toEqual({ depth: 0, workspace: workspace.id, chat: "a" });
    });

    it("counts the deepest chat at work when the workspace's shared key names none, and a person at the terminal otherwise", async () => {
      await person("a"); await send({ chatId: "a" }, "b"); await send({ chatId: "b" }, "c"); await send({ chatId: "c" }, "d");
      await expect(send({ chatId: null }, "e")).rejects.toMatchObject(tooDeep);
      await end("d");
      await send({ chatId: null }, "e");
      expect(await chain("e")).toMatchObject({ depth: 3, chat: "a" });
      await end("a", "b", "c", "e");
      await send({ chatId: null }, "f");
      expect(await chain("f")).toEqual({ depth: 0, workspace: null, chat: null });
    });
  });

  const targetedStop = (expectedSequence?: unknown, expectedUserMessageId?: unknown, features = "prompt-stop-target-v1") =>
    app().request(`/v1/cloud-v2/workspaces/${workspace.id}/prompts/stop`, { method: "POST",
      headers: { "content-type": "application/json", "X-Zeros-Client-Features": features },
      body: JSON.stringify({ chatId: "native-chat", throughEpoch: "0", expectedSequence, expectedUserMessageId }) });

  it("requires an exact opt-in and both receipt identifiers, leaving untargeted Stop unchanged", async () => {
    const first = prompt(), id = first.userMessageId;
    expect((await submit(first)).status).toBe(201);
    for (const features of ["", "prompt-stop-target-v10"]) expect((await targetedStop("1", id, features)).status).toBe(400);
    for (const invalid of [undefined, 1, "0", "01", "-1", null, "9223372036854775808"]) expect((await targetedStop(invalid, id)).status).toBe(400);
    for (const invalid of [undefined, "", null]) expect((await targetedStop("1", invalid)).status).toBe(400);
    expect((await (await status()).json()).items[0].state).toBe("queued");
    expect(await (await targetedStop("1", id)).json()).toEqual({ chatId: "native-chat", epoch: "1", result: "stopped" });
    expect(await (await targetedStop()).json()).toEqual({ chatId: "native-chat", epoch: "1" });
  });

  it("protects the latest delivered steer until the underlying turn ends, even after compaction", async () => {
    const begin = async (input: ReturnType<typeof prompt>) => {
      expect((await submit(input)).status).toBe(201);
      const { deliveryId } = await inbox(), turn = { userMessageId: input.userMessageId, dispatchId: randomUUID() };
      expect((await worker("begin", { ...turn, deliveryId })).status).toBe(200);
      return turn;
    };
    const first = await begin(prompt());
    const second = await begin(prompt(undefined, { mode: "steer" }));
    expect(await (await targetedStop("1", first.userMessageId)).json()).toMatchObject({ epoch: "0", result: "newer_turn" });
    expect((await worker("outcome", { ...second, state: "completed" })).status).toBe(200);
    expect(await (await targetedStop("1", first.userMessageId)).json()).toMatchObject({ epoch: "0", result: "newer_turn" });
    await pool.query("UPDATE cloud_v2_prompt_outbox SET payload=NULL,payload_bytes=0 WHERE workspace_id=$1 AND state='completed'", [workspace.id]);
    expect(await (await targetedStop("1", first.userMessageId)).json()).toMatchObject({ epoch: "0", result: "newer_turn" });
    expect(await (await targetedStop("2", second.userMessageId)).json()).toMatchObject({ epoch: "1", result: "stopped" });
    expect((await (await status()).json()).items[0].cancelRequested).toBe(true);
  });

  it("keeps a replacement chat's first message safe from a retried Stop with the same numbers", async () => {
    const first = prompt(), next = prompt();
    const request = (id: string) => targetedStop("1", id);
    expect((await submit(first)).status).toBe(201);
    expect(await (await request(first.userMessageId)).json()).toMatchObject({ result: "stopped" });
    await pool.query("UPDATE cloud_v2_chats SET deleted_at=now() WHERE workspace_id=$1", [workspace.id]);
    await pool.query("UPDATE cloud_v2_chats SET deleted_at=NULL WHERE workspace_id=$1", [workspace.id]);
    expect(await (await submit(next)).json()).toMatchObject({ receipt: { epoch: "0", sequence: "1" } });
    const unbound = await targetedStop("1");
    expect(unbound.status).toBe(400);
    expect(await unbound.json()).toMatchObject({ error: { code: "invalid_request" } });
    expect(await (await request(first.userMessageId)).json()).toEqual({ chatId: "native-chat", epoch: "0", result: "newer_turn" });
    expect((await pull()).prompts[0]?.payload).toEqual(next);
    expect(await (await request(next.userMessageId)).json()).toMatchObject({ epoch: "1", result: "stopped" });
  });

  it("still closes the chat to agents when an agent stopped the same turn first", async () => {
    const chatId = "native-chat", first = prompt();
    expect((await submit(first)).status).toBe(201);
    await store.prompts.stop(workspace.id, creator, chatId, "0", undefined, "agent");
    expect(await (await targetedStop("1", first.userMessageId)).json()).toMatchObject({ epoch: "1", result: "already_finished" });
    const send = () => store.prompts.enqueueApi(workspace.id, creator, { chatId, userMessageId: randomUUID(), agentId: "codex",
      message: "Continue", senderCredential: { kind: "workspace_token", credentialId: randomUUID() } });
    await expect(send()).rejects.toMatchObject({ code: "stopped_by_person" });
    expect((await submit()).status).toBe(201);
    expect(await (await targetedStop("1", first.userMessageId)).json()).toMatchObject({ epoch: "1", result: "newer_turn" });
    await send();
  });

  it("stops only a pending target, and a retry of the Stop never consumes a later send", async () => {
    const first = prompt(), newer = prompt();
    const result = async (sequence: string) => (await targetedStop(sequence,
      sequence === "1" ? first.userMessageId : newer.userMessageId, "other-v1, prompt-stop-target-v1")).json();
    expect(await result("1")).toEqual({ chatId: "native-chat", epoch: "0", result: "already_finished" });
    expect((await submit(first)).status).toBe(201);
    expect(await result("2")).toMatchObject({ epoch: "0", result: "already_finished" });
    expect(await result("1")).toEqual({ chatId: "native-chat", epoch: "1", result: "stopped" });
    expect(await result("1")).toMatchObject({ epoch: "1", result: "already_finished" });
    expect((await submit(newer)).status).toBe(201);
    expect(await result("1")).toMatchObject({ epoch: "1", result: "newer_turn" });
    expect(await result("2")).toMatchObject({ epoch: "1", result: "already_finished" });
    expect((await pull()).prompts.map(item => item.payload)).toEqual([newer]);
  });

  it("does not advance the epoch after the targeted turn completes or when another already runs", async () => {
    const dispatch = async () => {
      expect((await submit()).status).toBe(201);
      const item = await inbox(), input = { userMessageId: item.receipt.userMessageId, dispatchId: randomUUID() };
      expect((await worker("begin", { ...input, deliveryId: item.deliveryId })).status).toBe(200);
      return input;
    };
    const first = await dispatch();
    expect((await worker("outcome", { ...first, state: "completed" })).status).toBe(200);
    expect(await (await targetedStop("1", first.userMessageId)).json()).toMatchObject({ epoch: "0", result: "already_finished" });
    const second = await dispatch();
    expect(await (await targetedStop("1", first.userMessageId)).json()).toMatchObject({ epoch: "0", result: "newer_turn" });
    expect((await pull()).stops).toEqual([]);
    expect((await (await status()).json()).items[1]).toMatchObject({ state: "dispatching", cancelRequested: false });
    expect(await (await targetedStop("2", second.userMessageId)).json()).toMatchObject({ epoch: "1", result: "stopped" });
    expect((await pull()).stops).toEqual([{ chatId: "native-chat", epoch: "1" }]);
  });

  it("compacts old terminal payloads while retaining idempotency and pending payloads", async () => {
    const input = prompt(); expect((await submit(input)).status).toBe(201);
    await stop();
    await pool.query("UPDATE cloud_v2_prompt_outbox SET terminal_at=now()-interval '8 days' WHERE workspace_id=$1", [workspace.id]);
    expect((await submit(prompt(randomUUID(), { chatId: "another-chat" }))).status).toBe(201);
    await store.prompts.prune();
    const items = (await (await status()).json()).items;
    expect(items[0]).toMatchObject({ state: "cancelled", payload: null });
    expect((await submit(input)).status).toBe(200);
    expect((await submit({ ...input, model: "changed" })).status).toBe(409);
    expect((await pull()).prompts[0]?.payload.chatId).toBe("another-chat");
  });

  describe("the text of a message that never reached an agent", () => {
    const send = async (text: string, extra: object = {}) => {
      const input = prompt(randomUUID(), { prompt: [{ type: "text", text }], ...extra });
      expect((await submit(input)).status).toBe(201);
      return input;
    };
    /** An agent has the next message, up to `outcome`. */
    const reach = async (outcome?: "completed") => {
      const item = await inbox(), sent = { userMessageId: item.receipt.userMessageId, dispatchId: randomUUID() };
      expect((await worker("begin", { ...sent, deliveryId: item.deliveryId })).status).toBe(200);
      if (outcome) expect((await worker("outcome", { ...sent, state: outcome })).status).toBe(200);
    };
    /** The machine's own stop after 12 hours without a person, and a later wake. */
    const sleepAndWake = async () => {
      await pool.query("UPDATE cloud_v2_workspaces SET running_at=now()-interval '13 hours',machine_person_activity_at=NULL WHERE id=$1", [workspace.id]);
      await store.stopIdle(workspace.id, new Date(Date.now() - 60_000));
      expect((await store.get(workspace.id, creator)).state).toBe("stopping");
      await store.transition(workspace.id, ["stopping"], "stopped");
      await store.transition(workspace.id, ["stopped"], "starting");
      token = await store.rotateWorkerToken(workspace.id); boot = randomUUID();
      await store.acceptWorkerHello(token, boot);
      expect((await pull()).prompts).toEqual([]);
    };
    const pass = (days: number) => pool.query(`UPDATE cloud_v2_prompt_outbox SET terminal_at=terminal_at-make_interval(days=>$2),
      begun_at=begun_at-make_interval(days=>$2) WHERE workspace_id=$1`, [workspace.id, days]);
    /** What is left once old text went, by the regular clean-up or as another message comes in. */
    const texts = async (by: "the clean-up" | "a new message" = "the clean-up") => {
      if (by === "the clean-up") await store.prompts.prune();
      else {
        await send("New", { chatId: "new-chat" });
        await pool.query("DELETE FROM cloud_v2_prompt_outbox WHERE workspace_id=$1 AND chat_id='new-chat'", [workspace.id]);
      }
      return stored();
    };
    const stored = async () => (await pool.query<{ text: string }>(`SELECT payload#>>'{prompt,0,text}' AS text FROM cloud_v2_prompt_outbox
      WHERE workspace_id=$1 AND payload IS NOT NULL ORDER BY chat_id,sequence`, [workspace.id])).rows.map(row => row.text);

    it.each(["the clean-up", "a new message"] as const)("stays for 45 days, and a retry never sends it again (%s)", async by => {
      const slept = await send("Slept");
      await send("Refused", { chatId: "refused-chat" });
      const refused = (await pull()).prompts.find(item => item.payload.chatId === "refused-chat")!;
      expect((await worker("outcome", { userMessageId: refused.receipt.userMessageId, deliveryId: refused.deliveryId, state: "failed" })).status).toBe(200);
      await sleepAndWake();
      await pass(8);
      expect(await texts(by)).toEqual(["Slept", "Refused"]);
      await pass(36);
      expect(await texts(by)).toEqual(["Slept", "Refused"]);
      expect((await (await status()).json()).items).toMatchObject([{ state: "cancelled", payload: slept }]);
      for (const last of [false, true]) {
        const again = await submit(slept);
        expect(again.status).toBe(200);
        expect(await again.json()).toMatchObject({ receipt: { userMessageId: slept.userMessageId, sequence: "1" } });
        expect((await submit({ ...slept, model: "changed" })).status).toBe(409);
        expect((await pull()).prompts).toEqual([]);
        if (last) break;
        await pass(2);
        expect(await texts(by)).toEqual([]);
      }
    });

    it.each(["the clean-up", "a new message"] as const)("goes after 7 days when an agent had the message or a person stopped it (%s)", async by => {
      await send("Stopped"); await stop();
      await send("Answered", { chatId: "answered-chat" }); await reach("completed");
      await send("Cut off", { chatId: "cut-chat" }); await reach();
      await sleepAndWake();
      await send("Woke again", { chatId: "waiting-chat" });
      await pass(6);
      expect(await texts(by)).toEqual(["Answered", "Cut off", "Stopped", "Woke again"]);
      await pass(2);
      expect(await texts(by)).toEqual(["Woke again"]);
    });

    it.each(["the clean-up", "a new message"] as const)("goes 7 days after the chat went on, and never later than after 45 (%s)", async by => {
      await send("Before"); await reach("completed");
      await send("Day 30"); await send("Day 42", { chatId: "other-chat" }); await send("Never", { chatId: "quiet-chat" });
      await sleepAndWake();
      await pass(30);
      expect(await texts(by)).toEqual(["Day 30", "Day 42", "Never"]);
      await send("Goes on"); await reach("completed");
      await pass(6);
      expect(await texts(by)).toEqual(["Day 30", "Goes on", "Day 42", "Never"]);
      await pass(2);
      expect(await texts(by)).toEqual(["Day 42", "Never"]);
      await pass(4);
      await send("Goes on late", { chatId: "other-chat" }); await reach("completed");
      await pass(2);
      expect(await texts(by)).toEqual(["Day 42", "Goes on late", "Never"]);
      await pass(2);
      expect(await texts(by)).toEqual(["Goes on late"]);
    });

    it("goes 7 days after its end when the chat had gone on before", async () => {
      // The queue's order doesn't let a later message overtake a waiting one, so this one is marked by hand.
      await send("Waited"); const later = await send("Overtook");
      await pool.query("UPDATE cloud_v2_prompt_outbox SET state='completed',begun_at=now(),terminal_at=now() WHERE user_message_id=$1", [later.userMessageId]);
      await pass(3);
      await sleepAndWake();
      await pass(6);
      expect(await texts()).toEqual(["Waited"]);
      await pass(2);
      expect(await texts()).toEqual([]);
    });

    it("is kept by no other unsent message of the chat, and ended by none", async () => {
      await send("First"); await sleepAndWake();
      await pass(20);
      await send("Second"); await sleepAndWake();
      await pass(24);
      expect(await texts()).toEqual(["First", "Second"]);
      await pass(2);
      expect(await texts()).toEqual(["Second"]);
      await pass(18);
      expect(await texts()).toEqual(["Second"]);
      await pass(2);
      expect(await texts()).toEqual([]);
    });

    it("goes last when there is too much text, the oldest first", async () => {
      const long = (name: string) => name.padEnd(1000, ".");
      const size = Buffer.byteLength(JSON.stringify(prompt(randomUUID(), { prompt: [{ type: "text", text: long("") }] })));
      // Twice the limit holds three of them and a bit.
      const outbox = new CloudV2PromptOutbox(pool, { ...CLOUD_V2_PROMPT_LIMITS, bytes: Math.ceil(size * 1.6) });
      const fill = (name: string) => outbox.enqueue(workspace.id, creator, prompt(randomUUID(), { chatId: name, prompt: [{ type: "text", text: long(name) }] }) as never);
      const kept = async () => (await stored()).map(text => text.replaceAll(".", ""));
      await fill("a-oldest"); await sleepAndWake(); await pass(1);
      await fill("b-newer"); await sleepAndWake(); await pass(1);
      await fill("c-answered"); await reach("completed");
      expect(await kept()).toEqual(["a-oldest", "b-newer", "c-answered"]);
      await fill("d-third");
      expect(await kept()).toEqual(["a-oldest", "b-newer", "d-third"]);
      await sleepAndWake(); await pass(1);
      await fill("e-fourth");
      expect(await kept()).toEqual(["b-newer", "d-third", "e-fourth"]);
      expect((await pull()).prompts.map(item => item.payload.chatId)).toEqual(["e-fourth"]);
    });

    it("never keeps the clean-up from what may go", async () => {
      await send("Unsent"); await sleepAndWake();
      await send("Answered", { chatId: "answered-chat" }); await reach("completed");
      // More than one round holds, all older than the answered one. Without the triggers, which would take seconds.
      await pool.query(`BEGIN; SET LOCAL session_replication_role=replica;
        INSERT INTO cloud_v2_prompt_outbox(workspace_id,user_message_id,chat_id,creator_user_id,sequence,epoch,access_epoch,payload_hash,payload,payload_bytes,receipt,state,terminal_at)
        SELECT workspace_id,'unsent-'||n,chat_id,creator_user_id,sequence+n,epoch,access_epoch,payload_hash,payload,payload_bytes,receipt,state,terminal_at-interval '1 day'
        FROM cloud_v2_prompt_outbox, generate_series(1,1000) n WHERE workspace_id='${workspace.id}' AND state='cancelled'; COMMIT`);
      await pass(8);
      const left = await texts();
      expect(left).toHaveLength(1001);
      expect(left).not.toContain("Answered");
    });

    it("goes at once with its chat and with its workspace", async () => {
      await send("Its chat"); await send("Its workspace", { chatId: "other-chat" });
      await sleepAndWake();
      await store.writeHistory(workspace.id, { chatDeletions: ["native-chat"] });
      expect(await stored()).toEqual(["Its workspace"]);
      await store.revoke(workspace.id, true);
      expect((await pool.query("SELECT 1 FROM cloud_v2_prompt_outbox WHERE workspace_id=$1", [workspace.id])).rowCount).toBe(0);
    });
  });

  it("names a failed start's cancellation only to a reader that opted in, and never a Stop's", async () => {
    const stopped = prompt(); expect((await submit(stopped)).status).toBe(201);
    await stop();
    const fenced = prompt(); expect((await submit(fenced)).status).toBe(201);
    await pool.query("UPDATE cloud_v2_workspaces SET state='failed',access_epoch=access_epoch+1 WHERE id=$1", [workspace.id]);
    const read = async (features?: string) => (await (await app().request(`/v1/cloud-v2/workspaces/${workspace.id}/prompts?chatId=native-chat`,
      features ? { headers: { "X-Zeros-Client-Features": features } } : {})).json()).items as Record<string, unknown>[];
    expect((await read()).map(item => [item.state, item.startFailed])).toEqual([["cancelled", undefined], ["cancelled", undefined]]);
    expect((await read("other-v1, prompt-start-failed-v1")).map(item => [item.state, item.startFailed]))
      .toEqual([["cancelled", undefined], ["cancelled", true]]);
  });

  // A failed receipt names no reason: a reader opted in learns whether a turn began, so it never calls a message that
  // ran undelivered, nor one refused before any agent ran, completed.
  it("names a failed message that began only to a reader that opted in, and never one refused before it began", async () => {
    expect((await submit()).status).toBe(201);
    const ran = (await pull()).prompts[0]!, dispatchId = randomUUID();
    expect((await worker("ack", { userMessageId: ran.receipt.userMessageId, deliveryId: ran.deliveryId })).status).toBe(200);
    expect((await worker("begin", { userMessageId: ran.receipt.userMessageId, deliveryId: ran.deliveryId, dispatchId })).status).toBe(200);
    expect((await worker("outcome", { userMessageId: ran.receipt.userMessageId, dispatchId, state: "failed" })).status).toBe(200);
    expect((await submit()).status).toBe(201);
    const refused = (await pull()).prompts[0]!;
    expect((await worker("outcome", { userMessageId: refused.receipt.userMessageId, deliveryId: refused.deliveryId, state: "failed" })).status).toBe(200);
    const read = async (features?: string) => (await (await app().request(`/v1/cloud-v2/workspaces/${workspace.id}/prompts?chatId=native-chat`,
      features ? { headers: { "X-Zeros-Client-Features": features } } : {})).json()).items as Record<string, unknown>[];
    expect((await read("prompt-start-failed-v1, prompt-cancel-cause-v1")).map(item => [item.state, item.begun])).toEqual([["failed", undefined], ["failed", undefined]]);
    expect((await read("prompt-cancel-cause-v1, prompt-begun-v1")).map(item => [item.state, item.begun])).toEqual([["failed", true], ["failed", undefined]]);
  });

  it("names a stop's cause only to a reader that opted in: a person's Stop, and the idle stop's", async () => {
    expect((await submit()).status).toBe(201);
    await stop();
    expect((await submit()).status).toBe(201);
    // The machine-person cap stops a running workspace with work pending.
    await pool.query("UPDATE cloud_v2_workspaces SET running_at=now()-interval '13 hours',machine_person_activity_at=NULL WHERE id=$1", [workspace.id]);
    await store.stopIdle(workspace.id, new Date(Date.now() - 60_000));
    expect((await store.get(workspace.id, creator)).state).toBe("stopping");
    const read = async (features?: string) => (await (await app().request(`/v1/cloud-v2/workspaces/${workspace.id}/prompts?chatId=native-chat`,
      features ? { headers: { "X-Zeros-Client-Features": features } } : {})).json()).items as Record<string, unknown>[];
    expect((await read("prompt-start-failed-v1")).map(item => [item.state, item.cancelCause])).toEqual([["cancelled", undefined], ["cancelled", undefined]]);
    expect((await read("prompt-start-failed-v1, prompt-cancel-cause-v1")).map(item => [item.state, item.cancelCause]))
      .toEqual([["cancelled", "user"], ["cancelled", "idle_stop"]]);
    expect((await read("prompt-stopper-v1")).map(item => item.stoppedByUserId)).toEqual([creator, null]);
  });

  it("keeps the first cause of a cancellation, and names none for a Stop the worker relays", async () => {
    expect((await submit()).status).toBe(201);
    expect((await worker("stop", { chatId: "native-chat", throughEpoch: "0" })).status).toBe(200);
    expect((await submit()).status).toBe(201);
    const item = await inbox();
    expect((await worker("begin", { userMessageId: item.receipt.userMessageId, deliveryId: item.deliveryId, dispatchId: randomUUID() })).status).toBe(200);
    await stop("1");
    const pending = await app().request(`/v1/cloud-v2/workspaces/${workspace.id}/prompts?chatId=native-chat`,
      { headers: { "X-Zeros-Client-Features": "prompt-stopper-v1" } });
    expect((await pending.json()).items[1]).toMatchObject({ state: "dispatching", cancelRequested: true, stoppedByUserId: null });
    // The automatic stop that follows leaves the person's Stop as the cause.
    await withSystemTx(pool, async tx => {
      await tx.query("SELECT set_config('app.prompt_cancel_cause','worker_silent',true)");
      await tx.query("UPDATE cloud_v2_workspaces SET state='stopping' WHERE id=$1", [workspace.id]);
    });
    expect((await pool.query("SELECT state,cancel_cause FROM cloud_v2_prompt_outbox WHERE workspace_id=$1 ORDER BY sequence", [workspace.id])).rows)
      .toEqual([{ state: "cancelled", cancel_cause: null }, { state: "dispatching", cancel_cause: "user" }]);
  });

  it.each([
    ["a first boot that failed", "starting", "stopping", "execution_first_boot_failed", true, "cancelled"],
    ["an activation whose boot failed", "starting", "stopping", "activation_boot_failed", true, "cancelled"],
    ["an activation that timed out", "starting", "stopping", "activation_timeout", true, "cancelled"],
    ["a cancelled activation", "stopping", "stopping", "activation_cancelled", false, "cancelled"],
    ["an activation refused for access", "starting", "stopping", "member_access_revoked", false, "interrupted"],
  ] as const)("marks what the fence ends for %s: %s to %s with %s", async (_name, from, to, code, startFailed, state) => {
    expect((await submit()).status).toBe(201);
    await pool.query("UPDATE cloud_v2_workspaces SET state=$2 WHERE id=$1", [workspace.id, from]);
    // As failExecutionCreation and failExecutionActivation do: stopping, the error, a new access epoch.
    await pool.query("UPDATE cloud_v2_workspaces SET state=$2,error_code=$3,access_epoch=access_epoch+1 WHERE id=$1", [workspace.id, to, code]);
    expect((await pool.query("SELECT state,start_failed FROM cloud_v2_prompt_outbox WHERE workspace_id=$1", [workspace.id])).rows)
      .toEqual([{ state, start_failed: startFailed }]);
  });

  it("says of a failed workspace's messages that they never ran only when no worker had begun them", async () => {
    expect((await submit()).status).toBe(201);
    const item = await inbox();
    expect((await worker("begin", { userMessageId: item.receipt.userMessageId, deliveryId: item.deliveryId, dispatchId: randomUUID() })).status).toBe(200);
    expect((await submit()).status).toBe(201);
    // As the environment's report does when it fails on a running workspace.
    await pool.query("UPDATE cloud_v2_workspaces SET state='failed',error_code='environment_failed',access_epoch=access_epoch+1 WHERE id=$1", [workspace.id]);
    expect((await pool.query("SELECT state,cancel_requested,start_failed FROM cloud_v2_prompt_outbox WHERE workspace_id=$1 ORDER BY sequence", [workspace.id])).rows)
      .toEqual([{ state: "interrupted", cancel_requested: false, start_failed: false },
        { state: "cancelled", cancel_requested: true, start_failed: true }]);
    // The chat's last message never ran, so that is what the chat says.
    expect((await pool.query("SELECT state,turn->>'reason' AS reason FROM cloud_v2_chat_live WHERE workspace_id=$1", [workspace.id])).rows)
      .toEqual([{ state: "failed", reason: "start_failed" }]);
  });

  it("ends what a rights change cuts off as interrupted, and what a person had stopped as cancelled", async () => {
    const begin = async () => {
      const item = await inbox(), dispatchId = randomUUID();
      expect((await worker("begin", { userMessageId: item.receipt.userMessageId, deliveryId: item.deliveryId, dispatchId })).status).toBe(200);
      return { userMessageId: item.receipt.userMessageId, dispatchId };
    };
    expect((await submit()).status).toBe(201); await begin(); await stop();
    expect((await submit(prompt(randomUUID(), { chatId: "another-chat" }))).status).toBe(201);
    const running = await begin();
    expect((await submit(prompt(randomUUID(), { chatId: "another-chat" }))).status).toBe(201);
    await pool.query("UPDATE cloud_v2_workspaces SET access_epoch=access_epoch+1 WHERE id=$1", [workspace.id]);
    const rows = async () => (await pool.query("SELECT state,cancel_requested,start_failed,payload FROM cloud_v2_prompt_outbox WHERE workspace_id=$1 ORDER BY created_at", [workspace.id])).rows;
    const cut = { state: "interrupted", cancel_requested: false, start_failed: false, payload: null };
    expect(await rows()).toEqual([{ ...cut, state: "cancelled", cancel_requested: true }, cut, cut]);
    // The machine's own late report, sent with its new access, says the same.
    token = await store.rotateWorkerToken(workspace.id); await store.acceptWorkerHello(token, boot);
    expect(await (await worker("outcome", { ...running, state: "interrupted" })).json()).toEqual({ state: "interrupted" });
    expect(await rows()).toEqual([{ ...cut, state: "cancelled", cancel_requested: true }, cut, cut]);
  });

  it("keeps a deleted workspace's messages cancelled", async () => {
    expect((await submit()).status).toBe(201);
    await pool.query("UPDATE cloud_v2_workspaces SET state='deleting' WHERE id=$1", [workspace.id]);
    expect((await pool.query("SELECT state,cancel_requested,start_failed FROM cloud_v2_prompt_outbox WHERE workspace_id=$1", [workspace.id])).rows)
      .toEqual([{ state: "cancelled", cancel_requested: true, start_failed: false }]);
  });

  it("marks a failed workspace's sends when they are cancelled after its failure, as by a later delete", async () => {
    expect((await submit()).status).toBe(201);
    // A lifecycle failure: failed with its error, no new access epoch, so the fence leaves the send queued.
    const { state } = (await pool.query<{ state: CloudV2WorkspaceState }>("SELECT state FROM cloud_v2_workspaces WHERE id=$1", [workspace.id])).rows[0]!;
    expect(await store.transition(workspace.id, [state], "failed", { errorCode: "worker_boot_timeout" })).toMatchObject({ state: "failed" });
    expect((await pool.query("SELECT state FROM cloud_v2_prompt_outbox WHERE workspace_id=$1", [workspace.id])).rows).toEqual([{ state: "queued" }]);
    await pool.query("UPDATE cloud_v2_workspaces SET state='deleting' WHERE id=$1", [workspace.id]);
    expect((await pool.query("SELECT state,start_failed FROM cloud_v2_prompt_outbox WHERE workspace_id=$1", [workspace.id])).rows)
      .toEqual([{ state: "cancelled", start_failed: true }]);
  });

  it("an explicit workspace Stop cancels earlier undelivered sends instead of waking them again", async () => {
    expect((await submit()).status).toBe(201);
    await store.requestLifecycle(workspace.id, creator, "stop");
    expect((await (await status()).json()).items[0].state).toBe("cancelled");
    await store.transition(workspace.id, ["stopping"], "stopped");
    await store.prompts.wakePending();
    expect((await store.get(workspace.id, creator)).state).toBe("stopped");
  });

  // Run 13: a person's workspace Stop cancelled queued sends with no cause, while their conversation Stop names "user".
  it.each([
    ["a person's workspace Stop", (id: string) => store.requestLifecycle(id, creator, "stop")],
    ["a person's Restart", (id: string) => store.requestLifecycle(id, creator, "restart")],
    ["a person's Archive", (id: string) => store.requestLifecycle(id, creator, "archive")],
    ["an admin's Stop", (id: string) => store.manage(id, "stop", async () => {})],
  ] as const)("names %s as the cause of the sends it cancels", async (_name, stopWorkspace) => {
    await pool.query("UPDATE cloud_v2_workspaces SET state='running',boat_sandbox_id='bx_fixture1234' WHERE id=$1", [workspace.id]);
    expect((await submit()).status).toBe(201);
    const item = (await pull()).prompts[0]!;
    expect((await worker("ack", { userMessageId: item.receipt.userMessageId, deliveryId: item.deliveryId })).status).toBe(200);
    expect((await worker("begin", { userMessageId: item.receipt.userMessageId, deliveryId: item.deliveryId, dispatchId: randomUUID() })).status).toBe(200);
    expect((await submit()).status).toBe(201);
    expect((await stopWorkspace(workspace.id)).moved).toBe(true);
    expect((await pool.query("SELECT state,cancel_requested,cancel_cause FROM cloud_v2_prompt_outbox WHERE workspace_id=$1 ORDER BY sequence", [workspace.id])).rows)
      .toEqual([{ state: "dispatching", cancel_requested: true, cancel_cause: "user" }, { state: "cancelled", cancel_requested: true, cancel_cause: "user" }]);
  });

  // The worker keeps an open plan through a workspace Stop by this number (prompt-inbox.ts keepPlans).
  it.each([[false, "1"], [true, "2"]])("gives a chat with a turn under way one number for a workspace Stop, readable while it stops (conversation Stop before it: %s)", async (stoppedBefore, epoch) => {
    await pool.query("UPDATE cloud_v2_workspaces SET state='running',boat_sandbox_id='bx_fixture1234' WHERE id=$1", [workspace.id]);
    expect((await submit()).status).toBe(201);
    const item = (await pull()).prompts[0]!, ids = { userMessageId: item.receipt.userMessageId, deliveryId: item.deliveryId };
    expect((await worker("ack", ids)).status).toBe(200);
    expect((await worker("begin", { ...ids, dispatchId: randomUUID() })).status).toBe(200);
    if (stoppedBefore) await stop();
    await store.requestLifecycle(workspace.id, creator, "stop");
    expect(await (await worker("stop", { chatId: "native-chat", throughEpoch: "0", expectedSequence: "0", checkOnly: true })).json())
      .toMatchObject({ chatId: "native-chat", epoch });
    // A Stop of the conversation while the machine sleeps is a number of its own.
    await store.transition(workspace.id, ["stopping"], "stopped");
    await stop(epoch);
    await store.transition(workspace.id, ["stopped"], "starting");
    token = await store.rotateWorkerToken(workspace.id); boot = randomUUID();
    await store.acceptWorkerHello(token, boot);
    expect((await pull()).stops).toEqual([{ chatId: "native-chat", epoch: String(Number(epoch) + 1) }]);
  });

  // The system's archive of a departed member's workspace is no person's Stop: what it cancels names no cause.
  it("names no cause for the sends a system archive cancels", async () => {
    await pool.query("UPDATE cloud_v2_workspaces SET state='running',boat_sandbox_id='bx_fixture1234' WHERE id=$1", [workspace.id]);
    expect((await submit()).status).toBe(201);
    const item = (await pull()).prompts[0]!;
    expect((await worker("ack", { userMessageId: item.receipt.userMessageId, deliveryId: item.deliveryId })).status).toBe(200);
    expect((await worker("begin", { userMessageId: item.receipt.userMessageId, deliveryId: item.deliveryId, dispatchId: randomUUID() })).status).toBe(200);
    expect((await submit()).status).toBe(201);
    await pool.query("UPDATE cloud_v2_workspaces SET archived_at=clock_timestamp() WHERE id=$1", [workspace.id]);
    expect(await store.archiveForSystem(workspace.id)).toBe(true);
    expect((await pool.query("SELECT state,cancel_requested,cancel_cause FROM cloud_v2_prompt_outbox WHERE workspace_id=$1 ORDER BY sequence", [workspace.id])).rows)
      .toEqual([{ state: "dispatching", cancel_requested: true, cancel_cause: null }, { state: "cancelled", cancel_requested: true, cancel_cause: null }]);
  });

  it("requires a durable inbox ACK before provider dispatch and preserves the dispatch outcome", async () => {
    expect((await submit()).status).toBe(201);
    const item = (await pull()).prompts[0]!, dispatchId = randomUUID();
    const begin = { userMessageId: item.receipt.userMessageId, deliveryId: item.deliveryId, dispatchId };
    expect((await worker("begin", begin)).status).toBe(409);
    expect((await worker("ack", begin)).status).toBe(400); // extra fields do not change the contract
    expect((await worker("ack", { userMessageId: begin.userMessageId, deliveryId: begin.deliveryId })).status).toBe(200);
    expect((await worker("begin", begin)).status).toBe(200);
    expect((await worker("outcome", { userMessageId: begin.userMessageId, dispatchId, state: "accepted" })).status).toBe(200);
    expect((await (await status()).json()).items[0].state).toBe("accepted");
    await stop();
    expect(await (await worker("begin", begin)).json()).toMatchObject({ dispatch: false });
    expect((await worker("outcome", { userMessageId: begin.userMessageId, dispatchId, state: "cancelled" })).status).toBe(200);
    expect(await (await worker("outcome", { userMessageId: begin.userMessageId, dispatchId, state: "accepted" })).json()).toEqual({ state: "cancelled" });
  });

  it("revalidates membership after waiting for a concurrent authority transaction", async () => {
    const held = await pool.connect();
    let sending: Promise<Response> | undefined;
    try {
      await held.query("BEGIN");
      await held.query("SELECT id FROM cloud_v2_workspaces WHERE id=$1 FOR UPDATE", [workspace.id]);
      sending = Promise.resolve(submit());
      await vi.waitFor(async () => {
        const waiting = await pool.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND pid<>pg_backend_pid()");
        expect(waiting.rowCount).toBeGreaterThan(0);
      });
      await held.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [org, creator]);
      await held.query("INSERT INTO security_events(kind,user_id,org_id) VALUES('organization.access_revoked',$1,$2)", [creator, org]);
      await held.query("COMMIT");
      expect((await sending).status).toBe(404);
      expect((await pool.query("SELECT 1 FROM cloud_v2_prompt_outbox WHERE workspace_id=$1", [workspace.id])).rowCount).toBe(0);
    } finally { await held.query("ROLLBACK"); held.release(); await sending; }
  });

  it("bounds payload bytes on pulls and status pages before reading bodies from PostgreSQL", async () => {
    const outbox = new CloudV2PromptOutbox(pool, { ...CLOUD_V2_PROMPT_LIMITS, readBytes: 600 });
    for (const chatId of ["one", "one", "two", "three"]) {
      await outbox.enqueue(workspace.id, creator, prompt(randomUUID(), { chatId, prompt: [{ type: "text", text: "x".repeat(200) }] }) as never);
    }
    const pulled = await outbox.pull(token, boot);
    expect(pulled.prompts).toHaveLength(1);
    const first = await outbox.list(workspace.id, creator, "one");
    expect(first.items).toHaveLength(1); expect(first.nextAfter).toBe("1");
    const second = await outbox.list(workspace.id, creator, "one", first.nextAfter!);
    expect(second.items).toHaveLength(1); expect(second.nextAfter).toBeNull();
  });

  it.each(["pull", "ack", "begin"] as const)("rechecks live membership after the %s workspace-lock wait without a notice", async phase => {
    expect((await submit()).status).toBe(201);
    const item = phase === "pull" ? undefined : phase === "ack" ? (await pull()).prompts[0]! : await inbox();
    const before = (await pool.query("SELECT state,delivery_id,dispatch_id FROM cloud_v2_prompt_outbox WHERE workspace_id=$1", [workspace.id])).rows;
    const held = await pool.connect();
    let pending: Promise<Response> | undefined;
    try {
      await held.query("BEGIN");
      await held.query("SELECT id FROM cloud_v2_workspaces WHERE id=$1 FOR UPDATE", [workspace.id]);
      const body = item ? { userMessageId: item.receipt.userMessageId, deliveryId: item.deliveryId,
        ...(phase === "begin" ? { dispatchId: randomUUID() } : {}) } : { waitMs: 0, held: [] };
      pending = Promise.resolve(worker(phase, body));
      await vi.waitFor(async () => {
        const waiting = await pool.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND pid<>pg_backend_pid()");
        expect(waiting.rowCount).toBeGreaterThan(0);
      });
      await held.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [org, creator]);
      await held.query("COMMIT");
      expect((await pending).status).toBe(401);
      expect((await pool.query("SELECT state,delivery_id,dispatch_id FROM cloud_v2_prompt_outbox WHERE workspace_id=$1", [workspace.id])).rows).toEqual(before);
    } finally { await held.query("ROLLBACK"); held.release(); await pending; }
  });

  it("makes a new queued chat discoverable after app quit without manufacturing transcript order", async () => {
    await store.transition(workspace.id, ["running"], "stopped");
    const input = prompt(); expect((await submit(input)).status).toBe(201);
    expect(await store.listChats(workspace.id)).toMatchObject({ chats: [{ id: input.chatId, agentId: "codex", folder: "/home/user/example/project" }] });
    expect((await store.messageWindow(workspace.id, input.chatId, { limit: 100 })).messages).toEqual([]);
    expect((await (await status()).json()).items[0]).toMatchObject({ payload: input, state: "queued" });
  });

  it("settles a refused inbox or cold start without inventing provider acceptance", async () => {
    const input = prompt(); await submit(input); const item = await inbox();
    const outcome = { userMessageId: input.userMessageId, deliveryId: item.deliveryId, state: "failed" };
    expect((await worker("outcome", { ...outcome, deliveryId: randomUUID() })).status).toBe(409);
    expect((await worker("outcome", { ...outcome, state: "accepted" })).status).toBe(400);
    expect((await worker("outcome", outcome)).status).toBe(200);
    expect((await (await status()).json()).items[0]).toMatchObject({ state: "failed", payload: input });
    await submit(prompt()); expect((await pull()).prompts[0]?.receipt.sequence).toBe("2");
  });

  it("repairs a missed terminal report from disk after reboot without permitting dispatch", async () => {
    const input = prompt(); await submit(input); const item = await inbox(), dispatchId = randomUUID();
    await worker("begin", { userMessageId: input.userMessageId, deliveryId: item.deliveryId, dispatchId });
    boot = randomUUID(); await store.acceptWorkerHello(token, boot); await pull();
    expect((await worker("outcome", { userMessageId: input.userMessageId, dispatchId: randomUUID(), state: "completed" })).status).toBe(409);
    expect((await worker("outcome", { userMessageId: input.userMessageId, dispatchId, state: "accepted" })).status).toBe(409);
    expect((await worker("outcome", { userMessageId: input.userMessageId, dispatchId, state: "completed" })).status).toBe(200);
    expect((await (await status()).json()).items[0].state).toBe("completed");
    expect((await pull()).prompts).toEqual([]);
  });

  it("offers a steering message during the preceding turn but never overtakes queued work", async () => {
    await submit(); const item = await inbox();
    await worker("begin", { userMessageId: item.receipt.userMessageId, deliveryId: item.deliveryId, dispatchId: randomUUID() });
    await pool.query(`UPDATE cloud_v2_workspaces SET active_at=now(), running_at=now()-interval '13 hours',
      machine_person_activity_at=now()-interval '13 hours' WHERE id=$1`, [workspace.id]);
    const cutoff = new Date(Date.now() - 20 * 60_000);
    expect((await store.idleSince(cutoff)).some(row => row.id === workspace.id)).toBe(true);
    const steer = prompt(randomUUID(), { mode: "steer" });
    expect((await submit(steer)).status).toBe(201);
    expect((await store.idleSince(cutoff)).some(row => row.id === workspace.id)).toBe(false);
    expect((await pull()).prompts[0]?.receipt.userMessageId).toBe(steer.userMessageId);
    await submit(prompt()); await submit(prompt(randomUUID(), { mode: "steer" }));
    expect((await pull()).prompts).toEqual([]);
  });

  it("redelivers a lost pull response promptly while excluding the current worker's confirmed inbox", async () => {
    await submit(); const first = (await pull()).prompts[0]!;
    const retry = await worker("pull", { waitMs: 0, held: [] });
    expect(retry.status).toBe(200);
    expect((await retry.json()).prompts[0]).toEqual(first);
    const held = await worker("pull", { waitMs: 0, held: [first.receipt.userMessageId] });
    expect((await held.json()).prompts).toEqual([]);
  });

  it("checks a cut without sending a Stop notice and checks again at commit", async () => {
    await submit();
    const body = { chatId: "native-chat", throughEpoch: "0", expectedSequence: "1" };
    const check = { ...body, checkOnly: true };
    expect(await store.prompts.stopWorker(token, boot, check)).toEqual({ chatId: body.chatId, epoch: "0" });
    expect(await (await worker("stop", check)).json()).toEqual({ chatId: body.chatId, epoch: "0" });
    await submit();
    expect(await (await worker("stop", body)).json()).toMatchObject({ historyChanged: true });
    expect(await (await status()).json()).toMatchObject({ epoch: "0", items: [{ state: "queued" }, { state: "queued" }] });
    expect((await pull()).stops).toEqual([]);
  });

  it("keeps a receipt accepted before a guarded cut queued, even before the worker pulls it", async () => {
    await submit();
    const body = { chatId: "native-chat", throughEpoch: "0", expectedSequence: "0" };
    const result = await store.prompts.stopWorker(token, boot, body);
    expect(await (await status()).json()).toMatchObject({ epoch: "0", items: [{ state: "queued" }] });
    expect(result).toEqual({ chatId: body.chatId, epoch: "0", historyChanged: true });
    expect(await (await worker("stop", body)).json()).toEqual(result);
    expect(await (await worker("stop", { ...body, expectedSequence: "1" })).json()).toEqual({ chatId: body.chatId, epoch: "1" });
    expect(await (await status()).json()).toMatchObject({ epoch: "1", items: [{ state: "cancelled" }] });
  });

  it("lets the current worker durably fence an older desktop's bridge Stop", async () => {
    await submit(); await submit();
    expect((await worker("stop", { chatId: "native-chat", throughEpoch: "0" })).status).toBe(200);
    expect((await (await status()).json()).items.map((item: { state: string }) => item.state)).toEqual(["cancelled", "cancelled"]);
    const next = prompt(); await submit(next);
    await worker("stop", { chatId: "native-chat", throughEpoch: "0" });
    expect((await pull()).prompts[0]?.receipt.userMessageId).toBe(next.userMessageId);
  });
});
