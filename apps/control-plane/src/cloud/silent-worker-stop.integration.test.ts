import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { withSystemTx } from "../db.js";
import { executionFixture, type ExecutionFixture } from "./execution/test-fixture.js";
import { CLOUD_V2_SILENT_WORKER_MS, CloudV2Lifecycle, type CloudV2LifecycleDeps } from "./lifecycle.js";
import type { LiveRecoveryDeps } from "./live-recovery.js";
import type { CloudV2RelayDeps } from "./relay.js";
import type { CloudV2Store } from "./store.js";
import { openPortToken, sealPortToken } from "./worker-port-token.js";

// A worker that crashed while a message waited (Alpha 2026-12-09): the workspace stayed running and its message queued
// until the 12-hour cap, because the waiting message holds the idle stop open and nothing else acts on a dead worker.
// A worker that dies mid-turn leaves its turn accepted and anything sent after it queued behind it, the same way.
const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("a running workspace whose worker went silent with work pending", () => {
  let pool: pg.Pool, f: ExecutionFixture;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 }); });
  beforeEach(async () => { f = await executionFixture(pool); await f.login(f.creator); await f.activate(); expect((await f.hello()).status).toBe(200); });
  afterEach(async () => { vi.restoreAllMocks(); await f?.close(); });
  afterAll(() => pool.end());

  const system = (text: string, values: unknown[] = []) => withSystemTx(pool, tx => tx.query(text, values));
  const minutes = CLOUD_V2_SILENT_WORKER_MS / 60_000 + 1;
  /** The worker last booted, reported and touched any message this many minutes ago. */
  const silentFor = async (age = minutes) => {
    await system(`UPDATE cloud_v2_workspaces SET active_at=clock_timestamp()-$2*interval '1 minute',
      running_at=clock_timestamp()-$2*interval '1 minute',updated_at=clock_timestamp()-$2*interval '1 minute' WHERE id=$1`, [f.workspace.id, age]);
    await system(`UPDATE cloud_v2_prompt_outbox SET updated_at=clock_timestamp()-$2*interval '1 minute' WHERE workspace_id=$1`, [f.workspace.id, age]);
    // The hello's setup bootstrap lapses when no worker renews it.
    await bootstrapUntil("-1 second");
  };
  const bootstrapUntil = (offset: string) => system(`UPDATE cloud_v2_execution_contexts SET expires_at=clock_timestamp()+$2::interval
    WHERE workspace_id=$1 AND kind='bootstrap' AND state='active'`, [f.workspace.id, offset]);
  const state = async () => (await system("SELECT state FROM cloud_v2_workspaces WHERE id=$1", [f.workspace.id])).rows[0].state as string;
  const outbox = async () => (await system("SELECT state,cancel_requested FROM cloud_v2_prompt_outbox WHERE workspace_id=$1 ORDER BY sequence",
    [f.workspace.id])).rows;
  /** What the conversation shows: its live state and its message receipts. */
  const shown = async () => ({ live: (await system("SELECT state FROM cloud_v2_chat_live WHERE workspace_id=$1", [f.workspace.id])).rows.map(row => row.state),
    messages: await outbox() });
  const before = () => new Date(Date.now() - CLOUD_V2_SILENT_WORKER_MS);
  const found = async () => (await f.cp.store.silentWorkers(before())).map(row => row.id);

  /** What the worker left pending when it went quiet: a message it never took, or a turn it began (and, with
   * `accepted`, the provider accepted) with a follow-up queued behind it. */
  type Pending = "message" | "turn" | "accepted";
  const pend = async (pending: Pending) => {
    if (pending === "message") { expect((await f.send(f.prompt())).status).toBe(201); return; }
    const turn = await f.dispatch(f.prompt());
    if (pending === "accepted") expect((await f.worker("prompts/outcome", { ...turn.begin, state: "accepted" })).status).toBe(200);
    expect((await f.send(f.prompt())).status).toBe(201);
  };
  /** Silent with work pending, and found: what a test then adds is what spares it. */
  const silent = async (pending: Pending) => {
    await pend(pending);
    await silentFor();
    expect(await found()).toEqual([f.workspace.id]);
  };

  /** The shipped lifecycle on the real store; the claim of the stop that follows is left out (no machine here). Its
   * worker route probe finds nobody home unless told otherwise. `run` sweeps cleanly every two minutes for the
   * deadline, ending now, as a process that has run that long; `tick` is one sweep of a process just started. */
  function lifecycle(silentWorkerStop: boolean, absent = vi.fn(async (_id: string) => true)) {
    const warn = vi.fn();
    let offset = 0;
    const real = f.cp.store;
    const store = new Proxy(real, { get(target, key) {
      if (key === "claimPending") return async () => [];
      if (key === "leasesDue") return async () => [];
      const value = Reflect.get(target, key) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    } }) as CloudV2Store;
    const deps = { store, prompts: real.prompts, stopIdle: (id: string, at: Date) => real.stopIdle(id, at), compute: {}, runtime: {}, publicKeys: [],
      sealPortToken: () => null, stopWorker: async () => false, bootEnv: () => ({}), sandboxName: () => "fixture", logger: { warn },
      now: () => Date.now() + offset, ...(silentWorkerStop ? { silentWorkerStop: true, silentWorkerAbsent: absent } : {}) } as unknown as CloudV2LifecycleDeps;
    const shipped = new CloudV2Lifecycle(deps);
    const run = async () => {
      for (offset = -CLOUD_V2_SILENT_WORKER_MS; offset <= 0; offset += 2 * 60_000) await shipped.tick();
      offset = 0;
    };
    return { lifecycle: { tick: () => shipped.tick(), run }, warn, absent };
  }
  /** A person's Stop of this workspace, through the route the app calls. */
  const personStop = async () => {
    const stopped = await f.call(`/v1/cloud-v2/workspaces/${f.workspace.id}/stop`, "POST", undefined, f.creator, { "X-Zeros-Team-Sharing": "1" });
    expect(stopped.status).toBe(202);
  };

  // fence_cloud_v2_prompts: entering stopping from running cancels what never started and asks the turn in flight to
  // stop, as for any Stop.
  it.each([
    ["message", { live: ["idle"], messages: [{ state: "cancelled", cancel_requested: true }] }],
    ["turn", { live: ["stopping"], messages: [{ state: "dispatching", cancel_requested: true }, { state: "cancelled", cancel_requested: true }] }],
    ["accepted", { live: ["stopping"], messages: [{ state: "accepted", cancel_requested: true }, { state: "cancelled", cancel_requested: true }] }],
  ] as const)("stops it with a %s pending as a person's Stop would, ends that work as the Stop does, and logs one line", async (pending, outcome) => {
    await pend(pending);
    await silentFor();
    const { lifecycle: shipped, warn } = lifecycle(true);
    await shipped.run();
    expect(await state()).toBe("stopping");
    expect(await shown()).toEqual(outcome);
    const lines = warn.mock.calls.filter(([line]) => line === "[cloud-v2] silent worker stop");
    expect(lines).toEqual([["[cloud-v2] silent worker stop", { workspaceId: f.workspace.id.slice(0, 8), reason: "worker_silent",
      pending: pending === "message" ? "message" : "turn", silentSeconds: expect.any(Number) }]]);
    expect(lines[0]![1].silentSeconds).toBeGreaterThanOrEqual(CLOUD_V2_SILENT_WORKER_MS / 1000);
  });

  it.each(["message", "turn", "accepted"] as const)("shows after a person's Stop with a %s pending what the automatic stop shows", async pending => {
    await pend(pending);
    await silentFor();
    await lifecycle(true).lifecycle.run();
    const automatic = await shown();
    // The same workspace again, from the same pending work, stopped by its person instead.
    await f.close();
    f = await executionFixture(pool); await f.login(f.creator); await f.activate(); expect((await f.hello()).status).toBe(200);
    await pend(pending);
    await silentFor();
    await personStop();
    expect(await state()).toBe("stopping");
    expect(await shown()).toEqual(automatic);
  });

  it("names itself as the cause of what it cancels, through the next boot, where a workspace Stop names the person", async () => {
    const causes = async () => (await system("SELECT state,cancel_cause FROM cloud_v2_prompt_outbox WHERE workspace_id=$1 ORDER BY sequence",
      [f.workspace.id])).rows;
    await pend("accepted");
    await silentFor();
    await lifecycle(true).lifecycle.run();
    expect(await causes()).toEqual([{ state: "accepted", cancel_cause: "worker_silent" }, { state: "cancelled", cancel_cause: "worker_silent" }]);
    await system("UPDATE cloud_v2_workspaces SET state='running' WHERE id=$1", [f.workspace.id]);
    const token = await f.cp.store.rotateWorkerToken(f.workspace.id), boot = randomUUID();
    await system("UPDATE cloud_v2_workspaces SET worker_boot_id=$2 WHERE id=$1", [f.workspace.id, boot]);
    await f.cp.store.prompts.pull(token, boot);
    expect(await causes()).toEqual([{ state: "cancelled", cancel_cause: "worker_silent" }, { state: "cancelled", cancel_cause: "worker_silent" }]);
    await f.close();
    f = await executionFixture(pool); await f.login(f.creator); await f.activate(); expect((await f.hello()).status).toBe(200);
    await pend("accepted");
    await silentFor();
    await personStop();
    expect(await causes()).toEqual([{ state: "accepted", cancel_cause: "user" }, { state: "cancelled", cancel_cause: "user" }]);
  });

  it("ends a stopped turn as cancelled on the next boot, as after a person's Stop", async () => {
    await pend("accepted");
    await silentFor();
    await lifecycle(true).lifecycle.run();
    await system("UPDATE cloud_v2_workspaces SET state='running' WHERE id=$1", [f.workspace.id]);
    const token = await f.cp.store.rotateWorkerToken(f.workspace.id), boot = randomUUID();
    await system("UPDATE cloud_v2_workspaces SET worker_boot_id=$2 WHERE id=$1", [f.workspace.id, boot]);
    expect((await f.cp.store.prompts.pull(token, boot)).prompts).toEqual([]);
    expect(await outbox()).toEqual([{ state: "cancelled", cancel_requested: true }, { state: "cancelled", cancel_requested: true }]);
  });

  const confirmStopped = async (behind = 0) => {
    const { generation } = (await system("SELECT (stop_generation-$2::int)::text AS generation FROM cloud_v2_workspaces WHERE id=$1", [f.workspace.id, behind])).rows[0];
    return f.cp.store.transition(f.workspace.id, ["stopping"], "stopped", { stopGeneration: generation, revoke: true });
  };

  /** The mode a workspace has until its organization shares it. Nothing else ends its turns. */
  const unshared = async () => {
    await f.close();
    f = await executionFixture(pool); await f.login(f.creator); expect((await f.hello()).status).toBe(200);
  };
  const begun = async (pending: "turn" | "accepted") => {
    const first = f.prompt(), post = async (path: string, body: object) => {
      const answer = await f.worker(`prompts/${path}`, body);
      expect(answer.status).toBe(200);
      return answer.json() as Promise<{ prompts: { deliveryId: string }[] }>;
    };
    expect((await f.send(first)).status).toBe(201);
    const turn = { userMessageId: first.userMessageId, deliveryId: (await post("pull", { waitMs: 0, held: [] })).prompts[0]!.deliveryId };
    await post("ack", turn);
    await post("begin", { ...turn, dispatchId: first.userMessageId });
    if (pending === "accepted") await post("outcome", { userMessageId: first.userMessageId, dispatchId: first.userMessageId, state: "accepted" });
    expect((await f.send(f.prompt())).status).toBe(201);
  };

  it.each([["turn", "worker_silent"], ["accepted", "worker_silent"], ["turn", "user"], ["accepted", "user"]] as const)(
    "ends a pending %s once the machine is confirmed stopped, for the cause %s", async (pending, cause) => {
    await unshared();
    await begun(pending);
    await silentFor();
    await (cause === "user" ? personStop() : lifecycle(true).lifecycle.run());
    const at = (await shown()).messages[0].state;
    // An older stop's completion ends nothing: a later stop may still hear from the worker.
    expect(await confirmStopped(1)).toBeNull();
    expect(await shown()).toEqual({ live: ["stopping"], messages: [{ state: at, cancel_requested: true }, { state: "cancelled", cancel_requested: true }] });
    expect((await confirmStopped())?.state).toBe("stopped");
    expect(await shown()).toEqual({ live: ["idle"], messages: [{ state: "cancelled", cancel_requested: true }, { state: "cancelled", cancel_requested: true }] });
    expect((await system("SELECT DISTINCT cancel_cause,terminal_at IS NOT NULL AS ended FROM cloud_v2_prompt_outbox WHERE workspace_id=$1", [f.workspace.id])).rows)
      .toEqual([{ cancel_cause: cause, ended: true }]);
  });

  it("keeps what was sent while the machine stopped", async () => {
    await unshared();
    await begun("accepted");
    await personStop();
    const later = f.prompt();
    expect((await f.send(later)).status).toBe(201);
    expect((await confirmStopped())?.state).toBe("stopped");
    expect((await system("SELECT state,cancel_requested FROM cloud_v2_prompt_outbox WHERE workspace_id=$1 AND user_message_id=$2",
      [f.workspace.id, later.userMessageId])).rows).toEqual([{ state: "queued", cancel_requested: false }]);
  });

  it("is wired into the shipped lifecycle only when the deployment turns it on", async () => {
    const deps = (fixture: ExecutionFixture) => (fixture.cp.lifecycle as unknown as { deps: CloudV2LifecycleDeps }).deps;
    for (const on of [true, false]) {
      const shipped = await executionFixture(pool, { lifecycle: true, ...(on ? { silentWorkerStop: true } : {}) });
      try {
        expect(deps(shipped).silentWorkerStop === true).toBe(on);
        expect(typeof deps(shipped).silentWorkerAbsent === "function").toBe(on);
        // The shipped probe proves nobody home only on a dialable route: this fixture has none, so it is spared.
        if (on) expect(await deps(shipped).silentWorkerAbsent!(shipped.workspace.id)).toBe(false);
      } finally { await shipped.close(); }
    }
  });

  // Both take refusals at the stored address as proof, so with plain wakes that trust it both ask for it first.
  it.each([true, false])("asks the provider for the address before a silent stop and before a rebuild only with CLOUD_V2_FAST_WAKE_ENABLED (%s)", async fastWake => {
    const shipped = await executionFixture(pool, { lifecycle: true, relay: true, silentWorkerStop: true, fastWake });
    try {
      const { liveRecovery } = (shipped.cp.connections as unknown as { deps: CloudV2RelayDeps }).deps;
      const { confirm } = (liveRecovery as unknown as { deps: LiveRecoveryDeps }).deps;
      expect(typeof confirm === "function").toBe(fastWake);
      await shipped.login(shipped.creator); await shipped.activate(); expect((await shipped.hello()).status).toBe(200);
      let dials = 0;
      const refusing = createServer((_request, response) => response.end()).on("upgrade", (_request, socket) => { dials++; socket.end("HTTP/1.1 502 Refused\r\nContent-Length: 0\r\n\r\n"); });
      refusing.listen(0, "127.0.0.1"); await once(refusing, "listening");
      try {
        const url = `http://127.0.0.1:${(refusing.address() as AddressInfo).port}`, token = "synthetic-port-token";
        const keys = { currentKeyVersion: 1, keys: { 1: Buffer.alloc(32, 27).toString("base64url") } };
        await system("UPDATE cloud_v2_workspaces SET worker_route_url=$2,worker_port_token=$3 WHERE id=$1",
          [shipped.workspace.id, url, JSON.stringify(sealPortToken(token, shipped.workspace.id, keys))]);
        const asked = vi.spyOn(shipped.cp.compute, "hostPort").mockRejectedValue(new Error("synthetic provider outage"));
        const absent = (shipped.cp.lifecycle as unknown as { deps: CloudV2LifecycleDeps }).deps.silentWorkerAbsent!;
        expect(await absent(shipped.workspace.id)).toBe(!fastWake);
        expect(asked).toHaveBeenCalledTimes(fastWake ? 1 : 0); expect(dials).toBe(fastWake ? 0 : 2);
        if (!fastWake) return;
        // The same address comes back: its two refusals count.
        asked.mockResolvedValue({ url, token });
        expect(await absent(shipped.workspace.id)).toBe(true);
        expect(asked).toHaveBeenCalledTimes(2); expect(dials).toBe(2);
        // Another one is kept, so the next scan dials that.
        asked.mockResolvedValue({ url, token: "synthetic-other-token" });
        expect(await absent(shipped.workspace.id)).toBe(false);
        expect(dials).toBe(2);
        const kept = (await system("SELECT worker_port_token FROM cloud_v2_workspaces WHERE id=$1", [shipped.workspace.id])).rows[0].worker_port_token;
        expect(openPortToken(kept, shipped.workspace.id, keys)).toBe("synthetic-other-token");
      } finally { refusing.closeAllConnections(); await new Promise<void>(resolve => refusing.close(() => resolve())); }
    } finally { await shipped.close(); }
  });

  // A control-plane or database outage loses a live worker's busy reports, so the database alone cannot tell it apart.
  it.each(["message", "accepted"] as const)("does not stop it, with a %s pending, when its worker answers the route probe", async pending => {
    await pend(pending);
    await silentFor();
    const pendingBefore = await outbox();
    const { lifecycle: shipped, absent, warn } = lifecycle(true, vi.fn(async (_id: string) => false));
    await shipped.run();
    expect(absent).toHaveBeenCalledWith(f.workspace.id);
    expect(await state()).toBe("running");
    expect(await outbox()).toEqual(pendingBefore);
    expect(warn.mock.calls.filter(([line]) => line === "[cloud-v2] silent worker stop")).toEqual([]);
  });

  it("does not stop it from a process that has not yet swept cleanly for the deadline", async () => {
    await pend("accepted");
    await silentFor();
    const { lifecycle: shipped, absent } = lifecycle(true);
    await shipped.tick();
    expect(absent).not.toHaveBeenCalled();
    expect(await state()).toBe("running");
  });

  /** A second silent workspace: this one's rows copied under a new id, its worker's silence `later` minutes shorter. */
  const twin = async (later: number) => {
    const id = randomUUID();
    const copy = (table: string, extra: string) => system(`INSERT INTO ${table} SELECT (jsonb_populate_record(NULL::${table},
      to_jsonb(t) || jsonb_build_object('workspace_id',$2::uuid${extra}))).* FROM ${table} t WHERE workspace_id=$1`, [f.workspace.id, id]);
    await system(`INSERT INTO cloud_v2_workspaces SELECT (jsonb_populate_record(NULL::cloud_v2_workspaces, to_jsonb(w) || jsonb_build_object(
      'id',$2::uuid,'number',NULL,'boat_sandbox_id','bx_twin','worker_token_hash','\\x'||encode(sha256(convert_to($2::text,'UTF8')),'hex')))).* FROM cloud_v2_workspaces w WHERE id=$1`, [f.workspace.id, id]);
    await copy("cloud_v2_prompt_chats", "");
    await copy("cloud_v2_prompt_outbox", ",'user_message_id',t.user_message_id||'-twin'");
    await system(`UPDATE cloud_v2_workspaces SET active_at=active_at+$2*interval '1 minute' WHERE id=$1`, [id, later]);
    return id;
  };

  it("takes the next candidate past the cursor or an exclusion before the limit, and the stop's recheck takes neither", async () => {
    await silent("message");
    const second = await twin(0.5);
    const [first] = await f.cp.store.silentWorkers(before(), 1);
    expect(first!.id).toBe(f.workspace.id);
    expect((await f.cp.store.silentWorkers(before(), 1, [f.workspace.id])).map(row => row.id)).toEqual([second]);
    expect((await f.cp.store.silentWorkers(before(), 1, [], first!.cursor)).map(row => row.id)).toEqual([second]);
    const [last] = await f.cp.store.silentWorkers(before(), 1, [], first!.cursor);
    expect(await f.cp.store.silentWorkers(before(), 4, [], last!.cursor)).toEqual([]);
    expect(await f.cp.store.stopSilentWorker(f.workspace.id, before())).toBe(true);
  });

  it("names a silent message as a message beside a turn that waits for a person", async () => {
    // Chat a: a turn waiting for a person (not silent). Chat b: a message no pull took.
    await f.dispatch(f.prompt());
    await system("UPDATE cloud_v2_prompt_outbox SET awaiting_input=true WHERE workspace_id=$1 AND state IN ('dispatching','accepted')", [f.workspace.id]);
    expect((await f.send({ ...f.prompt(), chatId: "other" })).status).toBe(201);
    await silentFor();
    expect(await f.cp.store.silentWorkers(before())).toEqual([{ id: f.workspace.id, silentSince: expect.any(String), pending: "message", cursor: expect.any(String) }]);
  });

  it.each(["message", "accepted"] as const)("leaves it running with the switch off, with a %s pending", async pending => {
    await pend(pending);
    await silentFor();
    const pendingBefore = await outbox();
    await lifecycle(false).lifecycle.run();
    expect(await state()).toBe("running");
    expect(await outbox()).toEqual(pendingBefore);
  });

  it("does not stop a live worker: a pull since the deadline wins, also against a scan that found it first", async () => {
    await silent("message");
    expect((await f.worker("prompts/pull", { waitMs: 0, held: [] })).status).toBe(200);
    expect(await found()).toEqual([]);
    expect(await f.cp.store.stopSilentWorker(f.workspace.id, before())).toBe(false);
    expect(await state()).toBe("running");
  });

  it("does not stop a turn whose worker waits for a person, nor the follow-up queued behind it", async () => {
    await pend("accepted");
    await system("UPDATE cloud_v2_prompt_outbox SET awaiting_input=true WHERE workspace_id=$1 AND state IN ('dispatching','accepted')", [f.workspace.id]);
    await silentFor();
    expect(await found()).toEqual([]);
  });

  describe.each(["message", "turn", "accepted"] as const)("with a %s pending", pending => {
    it("finds it only past the deadline", async () => {
      await pend(pending);
      await silentFor(minutes - 2);
      expect(await found()).toEqual([]);
      await silentFor();
      expect(await found()).toEqual([f.workspace.id]);
    });

    it("does not stop a busy worker: a busy report since the deadline wins, also against a scan that found it first", async () => {
      await silent(pending);
      await f.cp.store.workerActivity(f.token, f.boot, false);
      expect(await f.cp.store.stopSilentWorker(f.workspace.id, before())).toBe(false);
      expect(await found()).toEqual([]);
      expect(await state()).toBe("running");
    });

    it("does not stop it while its setup bootstrap is still held", async () => {
      await silent(pending);
      await bootstrapUntil("5 minutes");
      expect(await found()).toEqual([]);
    });

    it("does not stop a workspace that started running within the deadline", async () => {
      await silent(pending);
      await system("UPDATE cloud_v2_workspaces SET running_at=clock_timestamp() WHERE id=$1", [f.workspace.id]);
      expect(await found()).toEqual([]);
    });

    it.each(["prepared", "committed", "activating", "rolling_back", "succeeded"])("does not stop it during a %s runtime handoff", async handoff => {
      await silent(pending);
      await system(`INSERT INTO cloud_worker_runtime_handoffs (id, workspace_id, org_id, creator_user_id, repository, instance_id, target_sha256, previous_sha256,
          access_epoch, login_revision, stop_generation, worker_generation, state, expires_at, source_identity, sandbox_id, token_hash,
          old_boot_id, next_boot_id, rollback_boot_id)
        SELECT $2, w.id, w.org_id, w.creator_user_id, w.repository, $3, $4, $5, w.access_epoch, 1, w.stop_generation, 1, $6,
          clock_timestamp() + interval '1 hour', '[]', w.boat_sandbox_id, sha256('t'::bytea), w.worker_boot_id, $7, $8
        FROM cloud_v2_workspaces w WHERE w.id=$1`,
      [f.workspace.id, randomUUID(), randomUUID(), "c".repeat(64), "b".repeat(64), handoff, randomUUID(), randomUUID()]);
      expect(await found()).toEqual([]);
      await system("UPDATE cloud_worker_runtime_handoffs SET state='succeeded',completed_at=clock_timestamp() WHERE workspace_id=$1", [f.workspace.id]);
      expect(await found()).toEqual([f.workspace.id]);
    });

    it.each([["a recovery", "recovery_attempt_id=gen_random_uuid()"], ["an execution transition", "execution_transition_id=gen_random_uuid()"],
      ["a maintenance wake", "maintenance_attempt=gen_random_uuid(),maintenance_phase='waking',maintenance_started_at=clock_timestamp()"]])(
      "does not stop it during %s", async (_name, marker) => {
        await silent(pending);
        // Only the marker matters here; its own row and guards are other suites' (replica: no foreign keys or triggers).
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          await client.query("SET LOCAL session_replication_role = replica");
          await client.query("SELECT set_config('app.system','on',true), set_config('app.cloud_execution_protocol','1',true)");
          await client.query(`UPDATE cloud_v2_workspaces SET ${marker} WHERE id=$1`, [f.workspace.id]);
          await client.query("COMMIT");
        } finally { client.release(); }
        expect(await found()).toEqual([]);
        expect(await f.cp.store.stopSilentWorker(f.workspace.id, before())).toBe(false);
      });

    it("does not stop an archived workspace", async () => {
      await silent(pending);
      await system("UPDATE cloud_v2_workspaces SET archived_at=clock_timestamp() WHERE id=$1", [f.workspace.id]);
      expect(await found()).toEqual([]);
    });
  });

  it("does not stop a workspace with nothing pending", async () => {
    await silentFor();
    expect(await found()).toEqual([]);
    const turn = await f.dispatch(f.prompt());
    expect((await f.worker("prompts/outcome", { ...turn.begin, state: "completed" })).status).toBe(200);
    await silentFor();
    expect(await found()).toEqual([]);
  });
});
