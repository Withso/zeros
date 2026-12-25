import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { withSystemTx } from "../db.js";
import { executionFixture, type ExecutionFixture } from "../cloud/execution/test-fixture.js";
import { withSystemTx } from "../db.js";
import { sealHandover } from "./handover-envelope.js";
import { AgentHandoverDelivery } from "./handover-delivery.js";
import { chatsThatAsk, HandoverResults } from "./handover-results.js";
import { handoverUpkeep, type AgentHandoverReceipt } from "./handovers.js";

const id = randomUUID, MINUTE = 60_000;

(process.env.TEST_DATABASE_URL ? describe : describe.skip)("a Cloud chat whose work on a computer is over", () => {
  let pool: pg.Pool, f: ExecutionFixture, results: HandoverResults, computerId: string, machineId: string;
  let running: Awaited<ReturnType<ExecutionFixture["dispatch"]>>;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 12, statement_timeout: 5000 }); });
  afterAll(() => pool.end());
  afterEach(async () => { await f?.close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  const begin = async (options: Parameters<typeof executionFixture>[1] = {}) => {
    f = await executionFixture(pool, { teamOwnership: true, agentHandovers: true, ...options });
    await f.login(); await f.login(f.viewer); await f.activate();
    expect((await f.hello()).status).toBe(200);
    const { rows: [changed] } = await pool.query("UPDATE users SET staff_role='developer' WHERE id=$1 RETURNING auth_revision", [f.viewer.id]);
    f.viewer.accountRevision = Number(changed.auth_revision);
    machineId = id(); computerId = id();
    await pool.query("INSERT INTO remote_machines(id,owner_user_id,host_id,profile_id,host_key,name,offline_history) VALUES($1,$2,$3,$4,$5,'Studio','allowed')",
      [machineId, f.viewer.id, computerId, id(), randomBytes(32).toString("base64url")]);
    await pool.query("INSERT INTO remote_machine_people(machine_id,user_id) VALUES($1,$2)", [machineId, f.viewer.id]);
    await pool.query("INSERT INTO agent_handover_computers(machine_id,takes) VALUES($1,true)", [machineId]);
    results = new HandoverResults(pool, f.cp.store.prompts);
    await turn();
  };
  beforeEach(() => begin());

  const turn = async (extra: Record<string, unknown> = {}, person = f.viewer) => { running = await f.dispatch(f.prompt(id(), extra), person); };
  const turnEnds = async () => {
    expect((await f.worker("prompts/outcome", { userMessageId: running.input.userMessageId, dispatchId: running.begin.dispatchId, state: "completed" })).status).toBe(200);
    expect((await f.worker(`execution-leases/${running.lease.contextId}/retired`, { retirementId: id(), reason: "outcome", processes: 0 })).status).toBe(200);
  };
  const ask = async <T = AgentHandoverReceipt>(path: string, body: Record<string, unknown> = {}): Promise<T> => {
    const response = await f.worker(`agent-handovers${path}`, { chatId: "chat", ...body });
    expect([path, response.status]).toEqual([path, path ? 200 : 201]);
    return response.json();
  };
  const handOn = async () => (await ask("", { contextId: running.lease.contextId, handoverId: id(), computerId, text: "Run the benchmarks",
    to: { kind: "new-chat", repositoryId: "repository", workspace: { kind: "new", name: null, baseBranch: null }, provider: "codex", model: null, effort: null, name: null } })).handoverId;
  const set = (what: string, handoverId: string, ...values: unknown[]) => pool.query(`UPDATE agent_handovers SET ${what} WHERE id=$1`, [handoverId, ...values]);
  const begins = (handoverId: string, chat = "there") => set("state='running',counter=1,document=NULL,delivered_at=clock_timestamp(),destination_workspace_id='ws',destination_chat_id=$2", handoverId, chat);
  const ends = (handoverId: string, state = "done") => set("state=$2,counter=2,ended_at=clock_timestamp(),result=$3", handoverId, state,
    sealHandover({ text: "SECRET ANSWER", cut: false }, { kind: "result", id: handoverId, userId: f.viewer.id }, f.keys));
  /** As the server writes these tables: under the workspace's lock, which their triggers don't wait for. */
  const write = (sql: string, values: unknown[]) => withSystemTx(pool, async tx => {
    await tx.query("SELECT 1 FROM cloud_v2_workspaces WHERE id=$1 FOR UPDATE", [f.workspace.id]);
    return tx.query(sql, values);
  });
  const session = (chat = "there") => `remote:${computerId}:ws:${chat}`;
  const over = async (chat = "there", state = "done") => { const handoverId = await handOn(); await begins(handoverId, chat); await ends(handoverId, state); return handoverId; };
  /** The messages that Zeros sent this chat, the oldest first. */
  const messages = async () => (await pool.query(`SELECT user_message_id AS id,creator_user_id AS person,payload,state FROM cloud_v2_prompt_outbox
    WHERE workspace_id=$1 AND sender_credential_kind='agent_result' ORDER BY created_at`, [f.workspace.id])).rows;
  const told = async (handoverId: string) => { const { rows: [row] } = await pool.query("SELECT told_at,told_by FROM agent_handovers WHERE id=$1", [handoverId]); return row.told_by ?? !!row.told_at; };
  const chat = async () => (await pool.query("SELECT * FROM cloud_v2_prompt_chats WHERE workspace_id=$1 AND chat_id='chat'", [f.workspace.id])).rows[0];

  it("goes on once its turn has ended, with one message for everything that is over by then", async () => {
    const first = await over("one"), second = await over("two", "failed"), runs = await handOn();
    await begins(runs, "three");
    await pool.query("UPDATE cloud_v2_prompt_chats SET agent_hand_ons=2,agent_depth=1 WHERE workspace_id=$1", [f.workspace.id]);
    const { person_wrote_at } = await chat();
    await results.start();
    expect([await messages(), await results.nextDue()]).toEqual([[], null]);
    await turnEnds();
    expect(await results.nextDue()).toBe(0);
    await results.start();
    const [message, ...more] = await messages();
    expect(more).toEqual([]);
    const text = `[Zeros] Work you handed on is over:\n- ${session("one")}: completed\n- ${session("two")}: failed\n\nRead the answer with message.list and its sessionId.`;
    expect(message).toMatchObject({ person: f.viewer.id, state: "queued", payload: { chatId: "chat", agentId: "claude", prompt: [{ type: "text", text }],
      bubble: { autoAction: "handover-result", displayText: "Chat finished", retryText: text } } });
    expect(message.payload.permissionMode).toBeUndefined();
    expect(await Promise.all([first, second, runs].map(told))).toEqual([message.id, message.id, false]);
    // It counts as a hand-on, and nobody wrote.
    expect(await chat()).toMatchObject({ agent_hand_ons: 3, agent_depth: 1, person_wrote_at });

    // What ends while that turn runs comes after it, and nothing comes twice.
    await ends(runs);
    await results.start();
    expect(await messages()).toHaveLength(1);
    await write("UPDATE cloud_v2_prompt_outbox SET state='completed',terminal_at=clock_timestamp() WHERE user_message_id=$1", [message.id]);
    await results.start(); await results.start();
    expect((await messages()).map(({ payload }) => payload.prompt[0].text.split("\n")[1])).toEqual([`- ${session("one")}: completed`, `- ${session("three")}: completed`]);
  });

  it("names a session once, by the last of its work", async () => {
    await over("one", "failed"); await over("one");
    await turnEnds(); await results.start();
    expect((await messages()).map(({ payload }) => payload.prompt[0].text.split("\n").slice(1, 3))).toEqual([[`- ${session("one")}: completed`, ""]]);
  });

  it("starts one turn, also when two servers look at the same moment", async () => {
    const work = [await over("one"), await over("two")];
    await turnEnds();
    const other = new HandoverResults(pool, f.cp.store.prompts);
    await Promise.all([results.start(), other.start(), results.start()]);
    const [message, ...more] = await messages();
    expect([more, await Promise.all(work.map(told))]).toEqual([[], [message.id, message.id]]);
  });

  it("says nothing that its agent has read, and doesn't take the call that handed it on for reading", async () => {
    const read = await over("one"), sent = await over("two");
    expect(await ask(`/${sent}/read`)).toMatchObject({ state: "done", comesBack: true });
    const there = { computerId, chat: { workspaceId: "ws", chatId: "one" } };
    const { handovers } = await ask<{ handovers: AgentHandoverReceipt[] }>("/chat", there);
    expect(handovers).toMatchObject([{ state: "done", result: { text: "SECRET ANSWER" }, comesBack: false }]);
    expect([await told(read), await told(sent)]).toEqual([true, false]);
    // Asked again, nothing has changed.
    expect(await ask("/chat", there)).toEqual({ handovers });
    await turnEnds(); await results.start();
    expect((await messages()).map(({ payload }) => payload.prompt[0].text.split("\n").slice(1, 3))).toEqual([[`- ${session("two")}: completed`, ""]]);
  });

  it("tells an agent whose stop came too late that the work had ended, once", async () => {
    const late = await over();
    expect(await ask(`/${late}/stop`)).toMatchObject({ state: "done", comesBack: false });
    await turnEnds();
    expect([await told(late), await results.nextDue()]).toEqual([true, null]);
  });

  it("lets the person's waiting message go first", async () => {
    await over();
    const waits = f.prompt(id());
    expect((await f.send(waits, f.viewer)).status).toBe(201);
    await turnEnds(); await results.start();
    expect(await messages()).toEqual([]);
    await write("UPDATE cloud_v2_prompt_outbox SET state='completed',terminal_at=clock_timestamp() WHERE user_message_id=$1", [waits.userMessageId]);
    await results.start();
    expect(await messages()).toHaveLength(1);
  });

  it("runs in the mode that the chat has then, also when the agent handed the work on in Plan", async () => {
    const chosen = async (id: string) => (await pool.query("SELECT payload->>'permissionMode' AS mode FROM cloud_v2_prompt_outbox WHERE user_message_id=$1", [id])).rows[0].mode;
    await write("UPDATE cloud_v2_prompt_outbox SET payload=payload||'{\"permissionMode\":\"plan\"}' WHERE workspace_id=$1 AND user_message_id=$2", [f.workspace.id, running.input.userMessageId]);
    await over("planned");
    expect(await chosen(running.input.userMessageId)).toBe("plan");
    await turnEnds(); await results.start();
    // Without a mode in the message its worker takes the chat's own.
    expect(await chosen((await messages())[0].id)).toBeNull();
  });

  it("wakes a machine that sleeps, and doesn't count that as something a person did", async () => {
    await over(); await turnEnds();
    await pool.query("UPDATE cloud_v2_workspaces SET state='stopped',machine_person_activity_at=clock_timestamp()-interval '3 hours' WHERE id=$1", [f.workspace.id]);
    await results.start();
    const { rows: [woken] } = await pool.query("SELECT state,machine_person_activity_at<clock_timestamp()-interval '2 hours' AS alone FROM cloud_v2_workspaces WHERE id=$1", [f.workspace.id]);
    expect([await messages(), woken]).toEqual([[expect.objectContaining({ state: "queued" })], { state: "starting", alone: true }]);
  });

  const stopChat = async (by: "person" | "agent") => f.cp.store.prompts.stop(f.workspace.id, f.viewer.id, "chat", String((await chat()).epoch), undefined, by);
  const inWorkspace = (what: string) => () => pool.query(`UPDATE cloud_v2_workspaces SET ${what} WHERE id=$1`, [f.workspace.id]);
  const inChat = (what: string) => () => pool.query(`UPDATE cloud_v2_prompt_chats SET ${what} WHERE workspace_id=$1`, [f.workspace.id]);
  const asSaved = (what: string) => () => write(`UPDATE cloud_v2_chats SET ${what} WHERE workspace_id=$1 AND chat_id='chat'`, [f.workspace.id]);
  it.each<[string, (handoverId: string) => Promise<unknown>]>([
    ["the person has stopped the chat", () => stopChat("person")],
    ["the agent that gave the chat its work has stopped it", () => stopChat("agent")],
    ["the person has stopped the machine while the chat worked", () => write("UPDATE cloud_v2_prompt_outbox SET cancel_requested=true,cancel_cause='user' WHERE workspace_id=$1", [f.workspace.id])],
    ["the work itself was stopped", handoverId => set("state='stopped',result=NULL", handoverId)],
    ["its agent asked for a stop, and a person took over there", handoverId => set("stop_requested_at=clock_timestamp(),stop_result='person-since'", handoverId)],
    ["the workspace is archived", inWorkspace("archived_at=clock_timestamp()")],
    ["the workspace didn't start", inWorkspace("state='failed'")],
    ["the chat is archived", asSaved("row=row||'{\"archived\":true}'")],
    ["the chat is deleted", asSaved("deleted_at=clock_timestamp()")],
    ["the person may no longer connect computers", () => pool.query("UPDATE users SET staff_role=NULL WHERE id=$1", [f.viewer.id])],
    ["the person has lost that computer", () => pool.query("DELETE FROM remote_machine_people WHERE machine_id=$1", [machineId])],
    ["the person has left the organization", () => pool.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [f.organizationId, f.viewer.id])],
    ["the work ended with the person's access", handoverId => set("state='failed',reason='no-access',result=NULL", handoverId)],
    ["the work never began", handoverId => set("state='denied',result=NULL,destination_workspace_id=NULL,destination_chat_id=NULL", handoverId)],
    ["it was over more than a day ago", handoverId => set("ended_at=clock_timestamp()-interval '24 hours 1 second'", handoverId)],
    ["agents have handed work on 500 times without a person", inChat("agent_hand_ons=500")],
  ])("stays as it is when %s", async (_, change) => {
    const handoverId = await over();
    await turnEnds();
    expect(await results.nextDue()).toBe(0);
    await change(handoverId);
    await results.start();
    expect([await results.nextDue(), await messages(), await told(handoverId)]).toEqual([null, [], false]);
  });

  it("doesn't go on after a stop, also once the person writes again", async () => {
    for (const by of ["person", "agent"] as const) {
      const before = await over("before"), runs = await handOn();
      await begins(runs, "runs"); await turnEnds();
      expect(await results.nextDue()).toBe(0);
      await stopChat(by);
      await turn(); await ends(runs); await turnEnds();
      expect([await results.nextDue(), await told(before), await told(runs)]).toEqual([null, false, false]);
      await turn();
    }
  });

  describe("whose person takes a turn back", () => {
    /** The whole chat as its workspace sends it after a change, or in parts: only the last one closes it. */
    const history = (revision: number, messageIds: string[], closed = true) => f.cp.store.writeHistory(f.workspace.id, { messages: { chatId: "chat", replace: true, historyState: { revision },
      rows: messageIds.map((msgId, n) => ({ msgId, kind: "text", payload: "{}", createdAt: n })), ...(closed && { digest: "d".repeat(64) }) } });
    const state = async (handoverId: string) => {
      const { rows: [row] } = await pool.query("SELECT returns,stop_requested_at IS NOT NULL AS withdrawn FROM agent_handovers WHERE id=$1", [handoverId]);
      return [row.returns, row.withdrawn];
    };

    it("lets go of what that turn and the later ones handed on, and only of that", async () => {
      const first = running.input.userMessageId, kept = await handOn();
      await begins(kept, "one"); await turnEnds(); await turn();
      const second = running.input.userMessageId, gone = await handOn(), unasked = await handOn();
      await begins(gone, "two"); await turnEnds(); await turn();
      const third = running.input.userMessageId, later = await handOn();
      await begins(later, "three"); await turnEnds();
      await history(0, [first, second, third]);
      expect(await Promise.all([kept, gone, unasked, later].map(state))).toEqual([[true, false], [true, false], [true, false], [true, false]]);

      await history(1, [first], false);
      expect(await state(gone)).toEqual([true, false]);
      await history(1, [first]);
      expect(await Promise.all([kept, gone, unasked, later].map(state))).toEqual([[true, false], [false, false], [false, true], [false, false]]);
      // Undo brings the messages back, and not the waiting.
      await history(2, [first, second, third]);
      for (const work of [kept, gone, later]) await ends(work);
      await results.start();
      expect((await messages()).map(({ payload }) => payload.prompt[0].text.split("\n").slice(1, 3))).toEqual([[`- ${session("one")}: completed`, ""]]);
    });

    it("keeps the work of a turn that was lost with its machine", async () => {
      const work = await over("one");
      await turnEnds(); await history(0, []); await results.start();
      expect(await messages()).toHaveLength(1);
      expect(await told(work)).toBeTruthy();
    });

    it("lets work go on that was handed on before its message was noted", async () => {
      const work = await over("one");
      await pool.query("UPDATE agent_handovers SET sent_by=NULL,history_revision=NULL WHERE id=$1", [work]);
      await turnEnds(); await history(1, []);
      expect(await state(work)).toEqual([true, false]);
    });
  });

  it("starts 50 turns in a row, and goes on when the person writes", async () => {
    const last = await over();
    await turnEnds();
    await pool.query("UPDATE cloud_v2_prompt_chats SET person_wrote_at=clock_timestamp()-interval '3 hours' WHERE workspace_id=$1", [f.workspace.id]);
    const before = async (rounds: number) => {
      await pool.query("DELETE FROM agent_handovers WHERE id<>$1", [last]);
      // Two pieces of work told by one message are one round.
      await pool.query(`INSERT INTO agent_handovers(id,user_id,workspace_id,chat_id,machine_id,input_sha256,state,deadline,ended_at,returns,told_at,told_by)
        SELECT gen_random_uuid(),user_id,workspace_id,chat_id,machine_id,input_sha256,'done',deadline,ended_at,true,clock_timestamp()-interval '1 hour',('00000000-0000-4000-8000-'||lpad(round::text,12,'0'))::uuid
        FROM agent_handovers,generate_series(1,$2::int) round,generate_series(1,2) WHERE id=$1`, [last, rounds]);
    };
    await before(50);
    await results.start();
    expect(await results.nextDue()).toBeNull();
    expect(await withSystemTx(pool, tx => chatsThatAsk(tx, f.viewer.id))).toMatchObject([{ times: 50 }]);
    await before(49);
    expect([await withSystemTx(pool, tx => chatsThatAsk(tx, f.viewer.id)), await results.nextDue()]).toEqual([[], 0]);
    await before(50);
    await pool.query("UPDATE cloud_v2_prompt_chats SET person_wrote_at=clock_timestamp()-interval '10 minutes' WHERE workspace_id=$1", [f.workspace.id]);
    await results.start();
    expect(await messages()).toHaveLength(1);
  });

  describe("that has gone on too often without the person", () => {
    let last: string, asks: AgentHandoverDelivery;
    const waits = () => withSystemTx(pool, tx => chatsThatAsk(tx, f.viewer.id));
    const says = async (yes: boolean, since?: string) => asks.goOn(f.viewer.id, { workspaceId: f.workspace.id, chatId: "chat", since: since ?? (await waits())[0]!.since, yes });
    beforeEach(async () => {
      asks = new AgentHandoverDelivery(pool, f.keys, { open: () => { throw new Error("unused"); } }, { comeBack: true });
      last = await over();
      await turnEnds();
      await pool.query("UPDATE cloud_v2_prompt_chats SET agent_hand_ons=500,person_wrote_at=clock_timestamp()-interval '12 hours' WHERE workspace_id=$1", [f.workspace.id]);
    });

    it("asks, and goes on after Continue as if they had written", async () => {
      expect(await waits()).toEqual([{ workspaceId: f.workspace.id, chatId: "chat", times: 500, since: expect.any(String) }]);
      expect(await withSystemTx(pool, tx => chatsThatAsk(tx, f.creator.id))).toEqual([]);
      const { since } = (await waits())[0]!;
      await results.start();
      expect(await messages()).toEqual([]);
      await says(true);
      expect([await waits(), await told(last)]).toEqual([[], false]);
      expect(await chat()).toMatchObject({ agent_hand_ons: 0 });
      await results.start();
      expect(await messages()).toHaveLength(1);
      // The same press on another of their devices comes too late, and one for an earlier question as well.
      await expect(says(true, since)).rejects.toMatchObject({ status: 404 });
    });

    it("brings nothing back after Stop here, not even what still runs, and stops nothing", async () => {
      await turn(); const runs = await handOn(); await begins(runs, "two"); await turnEnds();
      await pool.query("UPDATE cloud_v2_prompt_chats SET agent_hand_ons=500 WHERE workspace_id=$1", [f.workspace.id]);
      await says(false);
      await ends(runs); await results.start();
      expect([await waits(), await messages(), await results.nextDue()]).toEqual([[], [], null]);
      expect((await pool.query("SELECT state,stop_requested_at FROM agent_handovers WHERE id=$1", [runs])).rows).toEqual([{ state: "done", stop_requested_at: null }]);
      expect(await chat()).toMatchObject({ stopped_by_person: false });
      await turn();
      expect(await handOn()).toEqual(expect.any(String));
    });

    it("asks no more after a stop, while a turn runs, after a day, in an archived workspace and without the person's access", async () => {
      const { since } = (await waits())[0]!;
      for (const [change, back] of [
        ["UPDATE agent_handovers SET ended_at=clock_timestamp()-interval '25 hours' WHERE workspace_id=$1", "UPDATE agent_handovers SET ended_at=clock_timestamp() WHERE workspace_id=$1"],
        ["UPDATE cloud_v2_workspaces SET archived_at=clock_timestamp() WHERE id=$1", "UPDATE cloud_v2_workspaces SET archived_at=NULL WHERE id=$1"],
        ["DELETE FROM remote_machine_people WHERE machine_id IN (SELECT machine_id FROM agent_handovers WHERE workspace_id=$1)",
          "INSERT INTO remote_machine_people(machine_id,user_id) SELECT DISTINCT machine_id,user_id FROM agent_handovers WHERE workspace_id=$1"],
        ["UPDATE cloud_v2_prompt_chats SET stopped_by_person=true WHERE workspace_id=$1", "UPDATE cloud_v2_prompt_chats SET stopped_by_person=false WHERE workspace_id=$1"],
      ] as const) {
        await pool.query(change, [f.workspace.id]);
        expect([change, await waits()]).toEqual([change, []]);
        await expect(says(true, since)).rejects.toMatchObject({ status: 404 });
        await pool.query(back, [f.workspace.id]);
        expect(await waits()).toHaveLength(1);
      }
      await turn();
      expect(await waits()).toEqual([]);
    });

    it("tells the person's apps when the question comes and when it goes, once each", async () => {
      const heard: string[] = [], listener = await pool.connect(), device = id();
      await pool.query(`INSERT INTO local_command_devices(user_id,device_id,provider_session_id,registration_id,instance_id,registration_request_id,registration_hash,name)
        VALUES($1,$2,'session',$3,$4,$5,decode(repeat('00',32),'hex'),'Mac')`, [f.viewer.id, device, id(), id(), id()]);
      const devices = f.cp.routes.localDevices!.devices, listed = () => withSystemTx(pool, tx => devices.alsoWaiting!(tx, f.viewer.id));
      try {
        await listener.query("LISTEN zeros_local_commands");
        listener.on("notification", ({ payload }) => heard.push(payload!));
        const passed = async () => { await listener.query("SELECT 1"); return heard.splice(0).filter(payload => payload.includes(device)).length; };
        const open = await listed();
        expect(await results.nextDue()).toBe(0);
        await results.start();
        expect([await passed(), await results.nextDue()]).toEqual([1, null]);
        await results.start();
        expect(await passed()).toBe(0);
        await says(false);
        expect(await passed()).toBe(1);
        expect(open).toContain(f.workspace.id);
        expect(await listed()).toBe("");
      } finally { listener.release(true); }
    });
  });

  it("is held back as often as agents may hand work on without a person", async () => {
    await over(); await turnEnds();
    const now = async (handOns: number, minutes: number) => {
      await pool.query("UPDATE cloud_v2_prompt_chats SET agent_hand_ons=$2,person_wrote_at=clock_timestamp()-$3*interval '1 minute' WHERE workspace_id=$1", [f.workspace.id, handOns, minutes]);
      return results.nextDue();
    };
    expect([await now(19, 0), await now(22, 3)]).toEqual([0, 0]);
    const left = await now(22, 1);
    expect(left).toBeGreaterThan(2 * MINUTE - 5_000);
    expect(left).toBeLessThanOrEqual(2 * MINUTE);
    await results.start();
    expect(await messages()).toEqual([]);
  });

  it("waits while connections are paused", async () => {
    await over(); await turnEnds();
    expect(await results.nextDue()).toBe(0);
    await pool.query("INSERT INTO remote_access_pause(paused) VALUES(true)");
    try {
      expect(await results.nextDue()).toBeNull();
      await results.start();
      expect(await messages()).toEqual([]);
    } finally { await pool.query("DELETE FROM remote_access_pause"); }
    await results.start();
    expect(await messages()).toHaveLength(1);
  });

  it("tries again later where the turn can't start, and not at once", async () => {
    const handoverId = await over(), said = vi.spyOn(console, "error").mockImplementation(() => {});
    await turnEnds();
    const enqueueApi = vi.fn(async () => { throw new Error("no sign-in"); }), broken = new HandoverResults(pool, { enqueueApi } as never);
    await broken.start(); await broken.start();
    expect([enqueueApi.mock.calls.length, said.mock.calls]).toEqual([1, [["[agent-handovers] result_waits", "error"]]]);
    const left = await broken.nextDue();
    expect(left).toBeGreaterThan(MINUTE - 5_000);
    expect(left).toBeLessThanOrEqual(MINUTE);
    expect(await told(handoverId)).toBe(false);
  });

  it("marks nothing as told when the turn can't start", async () => {
    const handoverId = await over(), said = vi.spyOn(console, "error").mockImplementation(() => {});
    await turnEnds();
    await pool.query("DELETE FROM cloud_agent_organization_connections WHERE user_id=$1", [f.viewer.id]).catch(() => null);
    await write("UPDATE cloud_v2_chats SET row=row||'{\"agentId\":\"codex\"}' WHERE workspace_id=$1 AND chat_id='chat'", [f.workspace.id]);
    await results.start();
    expect([await messages(), await told(handoverId), said.mock.calls.length]).toEqual([[], false, 1]);
  });

  it("wakes the upkeep with the end of a turn, when something waits for it", async () => {
    const listener = await pool.connect(), heard: string[] = [];
    listener.on("notification", ({ payload }) => heard.push(payload ?? ""));
    await listener.query("LISTEN zeros_agent_handover");
    try {
      await turnEnds();
      await listener.query("SELECT 1");
      expect(heard).toEqual([]);
      await turn(); await over(); await listener.query("SELECT 1");
      heard.length = 0;
      await turnEnds();
      await listener.query("SELECT 1");
      expect(heard).toEqual([f.workspace.id]);
    } finally { await listener.query("UNLISTEN *"); listener.release(); }
  });

  it("comes with the upkeep that ends and forgets", async () => {
    await over(); await turnEnds();
    const upkeep = handoverUpkeep(f.cp.workers.agentHandovers!, results);
    upkeep.start();
    try { await vi.waitFor(async () => expect(await messages()).toHaveLength(1), { timeout: 10_000 }); }
    finally { await upkeep.stop(); }
    const later = await (async () => { await write("UPDATE cloud_v2_prompt_outbox SET state='completed',terminal_at=clock_timestamp() WHERE workspace_id=$1", [f.workspace.id]); await turn(); return over(); })();
    await set("ended_at=clock_timestamp()-interval '25 hours'", later);
    expect(await f.cp.workers.agentHandovers!.nextDue()).toBe(0);
    await f.cp.workers.agentHandovers!.sweep();
    expect((await pool.query("SELECT returns FROM agent_handovers WHERE id=$1", [later])).rows).toEqual([{ returns: false }]);
  });

  it("isn't promised for work from before once its switch is off", async () => {
    const handoverId = await over(), { options } = f.cp.workers.agentHandovers as unknown as { options: { comeBack: boolean } };
    expect(await ask(`/${handoverId}/read`)).toMatchObject({ comesBack: true });
    options.comeBack = false;
    expect(await ask(`/${handoverId}/read`)).toMatchObject({ comesBack: false });
  });

  it("isn't there with its switch off", async () => {
    await f.close();
    await begin({ agentHandoverResults: false });
    const handoverId = await over();
    expect(await ask(`/${handoverId}/read`)).toMatchObject({ state: "done", comesBack: false });
    await turnEnds();
    expect(await results.nextDue()).toBeNull();
  });
});
