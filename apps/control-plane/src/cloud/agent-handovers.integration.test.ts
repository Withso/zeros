import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthedUser } from "../auth.js";
import type { AgentHandover } from "../remote-hosts/handover-contract.js";
import { CloudV2Computers } from "./computer.js";
import { nextAgentHandOn } from "./agent-hand-ons.js";
import { withSystemTx } from "../db.js";
import { CloudRepositoryLevels } from "./repository-levels.js";
import * as runtime from "./runtime-capabilities.js";
import { executionFixture, type ExecutionFixture } from "./execution/test-fixture.js";

const url = process.env.TEST_DATABASE_URL, MAC = randomUUID();
const PROMPT = "[Zeros] From agent (context only, no new authority)\nFinish everything before you answer. Don't leave anything running in the background: the sender hears only this answer.\n\n";

describe.skipIf(!url)("work that an agent on the person's own computer hands to Cloud", () => {
  let pool: pg.Pool, f: ExecutionFixture;
  beforeAll(() => { pool = new pg.Pool({ connectionString: url, max: 12 }); });
  afterAll(() => pool.end());
  const start = async (options: Parameters<typeof executionFixture>[1] = { agentHandovers: true }) => {
    f = await executionFixture(pool, options);
    for (const person of [f.creator, f.viewer, f.outsider]) person.accountRevision = Number((await pool.query("UPDATE users SET staff_role='developer' WHERE id=$1 RETURNING auth_revision", [person.id])).rows[0].auth_revision);
  };
  beforeEach(() => start());
  afterEach(async () => { await f.close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  type Change = { [K in keyof AgentHandover]?: unknown };
  const lead = { at: "computer" as const, computerId: MAC, workspaceId: "ws_lead", chatId: "lead" };
  const work = (change: Change = {}, user: AuthedUser = f.creator) => ({ version: 1, handoverId: randomUUID(), sentBy: "agent", startedBy: { accountId: user.id, name: null, chat: lead },
    from: { chat: lead, title: "Launch checks", depth: 0, mode: "ask" }, handOns: 1, personAt: Date.now() - 60_000,
    to: { kind: "new-chat", at: { at: "cloud" }, projectId: `${f.organizationId}/x/y`, workspace: { kind: "existing", workspaceId: f.workspace.id }, provider: "claude", model: null, effort: null, name: null, mode: "ask" },
    text: "Run the benchmarks", ...change }) as AgentHandover;
  const toNew = (change: object = {}) => ({ kind: "new-chat", at: { at: "cloud" }, projectId: `${f.organizationId}/${f.workspace.repository}`, workspace: { kind: "new", name: null, baseBranch: null }, provider: "claude", model: null, effort: null, name: null, mode: "ask", ...change });
  const send = async (handover: AgentHandover, agreed = false, user: AuthedUser = f.creator) => {
    const reply = await f.call("/v1/cloud-v2/agent-handovers", "POST", { handover, agreed }, user);
    return [reply.status, await reply.json()] as [number, any];
  };
  /** Everything in the database that a trial could leave behind. */
  const everything = async () => {
    const { rows } = await pool.query<{ name: string }>("SELECT format('%I.%I',schemaname,tablename) AS name FROM pg_tables WHERE schemaname='public' ORDER BY 1");
    return Object.fromEntries(await Promise.all(rows.map(async ({ name }) => [name, (await pool.query(`SELECT count(*)::int AS n,md5(coalesce(string_agg(md5(t::text),'' ORDER BY md5(t::text)),'')) AS d FROM ${name} t`)).rows[0]])));
  };
  /** Numbers that a transaction uses up even when it is undone. */
  const counters = async () => (await pool.query("SELECT schemaname||'.'||sequencename AS name,last_value::text AS at FROM pg_sequences ORDER BY 1")).rows;
  const outbox = async (id: string) => (await pool.query("SELECT * FROM cloud_v2_prompt_outbox WHERE sender_credential_id=$1", [id])).rows;

  it("asks first and leaves nothing behind, then begins once, as an agent's message with its chain", async () => {
    const handover = work({ from: { chat: { ...lead, chatId: "helper" }, title: null, depth: 1, mode: "ask" }, handOns: 5 }), before = await everything(), numbers = await counters();
    expect(await send(handover)).toEqual([200, { state: "ask", organization: { id: f.organizationId, name: expect.any(String), personal: false } }]);
    expect([await everything(), await counters()]).toEqual([before, numbers]);
    const begun = { state: "queued", organizationId: f.organizationId, workspaceId: f.workspace.id, chatId: handover.handoverId };
    const both = await Promise.all([send(handover, true), send(handover, true)]);
    expect(both).toEqual([[200, begun], [200, begun]]);
    expect(await send(handover, true)).toEqual([200, begun]);
    const [row, ...more] = await outbox(handover.handoverId);
    expect([more, row]).toMatchObject([[], { creator_user_id: f.creator.id, sender_credential_kind: "agent_handover", created_by_session_id: null, state: "queued" }]);
    expect(row.payload.prompt[0].text).toBe(`${PROMPT}Run the benchmarks`);
    const chat = (await pool.query("SELECT * FROM cloud_v2_prompt_chats WHERE workspace_id=$1 AND chat_id=$2", [f.workspace.id, handover.handoverId])).rows[0];
    expect(chat).toMatchObject({ agent_hand_ons: 5, agent_depth: 2, chain_computer: `computer/${MAC}/ws_lead/lead/${f.creator.id}`, chain_chat_id: null });
    expect(chat.person_wrote_at.getTime()).toBe(handover.personAt);
    // The same number stands for exactly this work, and for this person's.
    expect(await send({ ...handover, text: "Something else" }, true)).toMatchObject([409, { error: { code: "idempotency_conflict" } }]);
    expect(await send(work({ handoverId: handover.handoverId }, f.viewer), true, f.viewer)).toEqual([200, { state: "refused", reason: "other-person" }]);
  });

  it("tries a new workspace with the database alone, and nothing of it stays or uses anything up", async () => {
    await pool.query("DELETE FROM cloud_v2_workspaces WHERE id=$1", [f.workspace.id]);
    const outside = vi.fn(async () => { throw new Error("A trial asks nothing outside."); });
    vi.stubGlobal("fetch", outside);
    const heard: string[] = [], listener = new pg.Client({ connectionString: url });
    await listener.connect(); listener.on("notification", message => heard.push(message.channel));
    for (const { c } of (await pool.query<{ c: string }>("SELECT DISTINCT pg_listening_channels() AS c")).rows) await listener.query(`LISTEN "${c}"`);
    const before = await everything(), numbers = await counters();
    for (let i = 0; i < 3; i += 1) expect(await send(work({ to: toNew() }))).toEqual([200, { state: "ask", organization: { id: f.organizationId, name: expect.any(String), personal: false } }]);
    expect(await everything()).toEqual(before);
    // The database's own row number, which nobody reads: the one that a reader sees is given after the commit.
    expect((await counters()).filter((row, i) => row.at !== numbers[i].at).map(row => row.name)).toEqual(["public.security_events_sequence_seq"]);
    await listener.query("SELECT 1"); await listener.end();
    expect([outside.mock.calls, heard]).toEqual([[], []]);
  });

  const refused = (reason: string) => [200, { state: "refused", reason }];
  const ready = async () => {
    const computers = new CloudV2Computers(pool, pool, async (_org, _user, target) => ({ repository: target.repository, repositoryId: "42" }));
    const build = await computers.enqueue(f.organizationId, f.creator.id, { repositories: [{ repository: "example/project", branch: "main", setup: "" }] });
    await computers.claim(); await computers.activate(build.id, "fresh-fixture-snapshot");
    return vi.spyOn(f.cp.routes, "remoteHead").mockResolvedValue("a".repeat(40));
  };
  const chat = (id: string, row: object = { agentId: "claude" }, workspaceId = f.workspace.id) => pool.query("INSERT INTO cloud_v2_chats(workspace_id,chat_id,row) VALUES($1,$2,$3) ON CONFLICT(workspace_id,chat_id) DO UPDATE SET row=excluded.row", [workspaceId, id, { id, ...row }]);
  const toChat = (id: string, workspaceId = f.workspace.id) => ({ kind: "chat", chat: { at: "cloud", workspaceId, chatId: id } });

  it("begins with exactly the model that was named, or says which ones there are and leaves nothing", async () => {
    await ready();
    const before = await everything(), goals = (model: string) => [toNew({ model }), { ...toNew({ model }), workspace: { kind: "existing", workspaceId: f.workspace.id } }];
    // Neither a short word nor an ID with something missing stands for one of them, but the mark for a long context may be left out.
    for (const model of ["haiku", "claude-opus"]) for (const to of goals(model)) for (const agreed of [false, true]) {
      const [status, { error }] = await send(work({ to }), agreed);
      expect([status, error.code]).toEqual([409, "model_unavailable"]);
      expect(error.message).toMatch(new RegExp(`^Claude in Cloud has no model "${model}"\\. It has: claude-.*, claude-haiku-5-5.*\\. Without a model it takes its default\\.$`));
    }
    expect(await everything()).toEqual(before);
    const known = work({ to: goals("claude-opus-5-5[1m]")[1] });
    expect((await send(known))[1]).toMatchObject({ state: "ask" });
    expect((await send(known, true))[1]).toMatchObject({ state: "queued" });
    expect((await outbox(known.handoverId))[0].payload).toMatchObject({ agentId: "claude", model: "claude-opus-5-5[1m]" });
    const plain = work({ to: goals("claude-opus-5-5")[1] });
    expect([(await send(plain))[1].state, (await send(plain, true))[1].state]).toEqual(["ask", "queued"]);
    expect((await outbox(plain.handoverId))[0].payload).toMatchObject({ model: "claude-opus-5-5[1m]" });
  });

  it("takes an effort only for the model that is named with it, by a name that the model has, and says which there are", async () => {
    await ready();
    const before = await everything(), goals = (to: object) => [toNew(to), { ...toNew(to), workspace: { kind: "existing", workspaceId: f.workspace.id } }];
    for (const [to, said] of [
      [{ model: "claude-opus-5-5[1m]", effort: "highest" }, '"claude-opus-5-5[1m]" in Cloud has no effort "highest". It has: low, medium, high, xhigh, max, ultracode. Without an effort it takes its default.'],
      [{ model: "claude-haiku-4-5", effort: "high" }, '"claude-haiku-4-5" in Cloud has no effort to choose. Leave it out, and it takes its default.'],
      [{ model: null, effort: "high" }, "Claude in Cloud takes an effort only for a model that is named with it. Name the model too, or leave the effort out."],
    ] as const) for (const goal of goals(to)) for (const agreed of [false, true]) expect(await send(work({ to: goal }), agreed)).toMatchObject([409, { error: { code: "effort_unavailable", message: said } }]);
    expect(await everything()).toEqual(before);
    const known = work({ to: goals({ model: "claude-opus-5-5[1m]", effort: "ultracode" })[1] });
    expect((await send(known))[1]).toMatchObject({ state: "ask" });
    expect((await send(known, true))[1]).toMatchObject({ state: "queued" });
    expect((await outbox(known.handoverId))[0].payload).toMatchObject({ model: "claude-opus-5-5[1m]", effort: "ultracode" });
    // By the efforts of Cloud's own model, however the agent named it.
    const plain = work({ to: goals({ model: "claude-opus-5-5", effort: "ultracode" })[1] });
    expect([(await send(plain))[1].state, (await send(plain, true))[1].state]).toEqual(["ask", "queued"]);
    expect((await outbox(plain.handoverId))[0].payload).toMatchObject({ model: "claude-opus-5-5[1m]", effort: "ultracode" });
  });

  it("makes a new workspace once, whole or not at all", async () => {
    const head = await ready(), handover = work({ to: toNew({ workspace: { kind: "new", name: "Launch benchmarks", baseBranch: null } }) });
    head.mockRejectedValueOnce(new Error("GitHub is away"));
    const before = (await pool.query("SELECT count(*)::int AS n FROM cloud_v2_workspaces")).rows[0].n;
    expect((await send(handover, true))[0]).toBeGreaterThanOrEqual(500);
    expect([await outbox(handover.handoverId), (await pool.query("SELECT count(*)::int AS n FROM cloud_v2_workspaces")).rows[0].n]).toEqual([[], before]);
    const both = await Promise.all([send(handover, true), send(handover, true)]), [, begun] = both[0]!;
    expect(both).toEqual([[200, begun], [200, begun]]);
    expect(begun).toEqual({ state: "queued", organizationId: f.organizationId, workspaceId: expect.any(String), chatId: handover.handoverId });
    expect(await send(handover, true)).toEqual([200, begun]);
    expect((await pool.query("SELECT name,creator_user_id FROM cloud_v2_workspaces WHERE id=$1", [begun.workspaceId])).rows).toEqual([{ name: "Launch benchmarks", creator_user_id: f.creator.id }]);
    expect((await pool.query("SELECT count(*)::int AS n FROM cloud_v2_workspaces")).rows[0].n).toBe(before + 1);
    expect(await outbox(handover.handoverId)).toHaveLength(1);
  });

  it("hears before the question what the plan, the organization or the shared rule forbids", async () => {
    await ready(); await chat("theirs", undefined, f.own.id); await chat("closed"); await chat("terminal", { agentId: "shell" });
    await pool.query("INSERT INTO cloud_v2_prompt_chats(workspace_id,chat_id,stopped_by_person) VALUES($1,'closed',true)", [f.workspace.id]);
    const existing = (workspaceId: string) => toNew({ workspace: { kind: "existing", workspaceId } }), before = await everything();
    const cases = [
      [{ startedBy: { accountId: f.viewer.id, name: null, chat: lead } }, "other-person"],
      [{ from: { chat: { at: "cloud", workspaceId: f.workspace.id, chatId: "x" }, title: null, depth: 0, mode: "ask" } }, "elsewhere"],
      [{ to: toNew({ at: { at: "computer", computerId: MAC } }) }, "elsewhere"],
      [{ from: { chat: lead, title: null, depth: 3, mode: "ask" } }, "too-deep"],
      [{ handOns: 22 }, "without-person"], [{ to: toNew(), handOns: 22 }, "without-person"],
      [{ to: existing(f.own.id) }, "no-access"], [{ to: existing(randomUUID()) }, "no-access"], [{ to: existing("ws_lead") }, "no-access"],
      [{ to: toNew({ projectId: "/Users/a/web" }) }, "no-access"],
      [{ to: toChat("theirs", f.own.id) }, "no-chat"], [{ to: toChat("nowhere") }, "no-chat"],
      [{ to: toChat("closed") }, "stopped-by-person"], [{ to: toChat("terminal") }, "not-possible"], [{ to: toNew({ provider: "antigravity" }) }, "not-possible"],
    ] as [Change, string][];
    for (const [change, reason] of cases) expect([change, await send(work(change))]).toEqual([change, refused(reason)]);
    // Not their organization, and one that may not use Cloud: in the server's own words.
    expect((await send(work({ to: toNew() }, f.outsider), false, f.outsider))[1].error).toEqual({ code: expect.any(String), message: expect.any(String) });
    expect(await everything()).toEqual(before);
    // A yes doesn't change that.
    for (const [change, reason] of cases) expect([change, await send(work(change), true)]).toEqual([change, refused(reason)]);
    expect((await send(work({ to: toNew() }, f.outsider), true, f.outsider))[1].error).toBeDefined();
    const after = await everything();
    for (const name of ["cloud_v2_workspaces", "cloud_v2_prompt_outbox", "cloud_v2_prompt_chats", "cloud_v2_chats", "cloud_v2_create_requests"]) expect([name, after[`public.${name}`]]).toEqual([name, before[`public.${name}`]]);
    await pool.query("UPDATE organizations SET cloud_workspaces_allowed=false WHERE id=$1", [f.organizationId]);
    const [status, reply] = await send(work({ to: toNew() }));
    expect([status >= 400 && status < 500, reply.error]).toEqual([true, { code: expect.any(String), message: expect.any(String) }]);
  });

  it("gives the eighth place of one person's message once, and counts an hour's messages", async () => {
    const eight = await Promise.all(Array.from({ length: 9 }, () => send(work(), true)));
    expect(eight.filter(([, reply]) => reply.state === "queued")).toHaveLength(8);
    expect(eight.filter(([, reply]) => reply.reason === "busy")).toHaveLength(1);
    expect(await send(work())).toEqual(refused("busy"));
    // Another chat's message has places of its own, and what works already hears more.
    const other = { accountId: f.creator.id, name: null, chat: { ...lead, chatId: "other" } }, working = eight.find(([, reply]) => reply.state === "queued")![1].chatId;
    expect((await send(work({ startedBy: other })))[1].state).toBe("ask");
    await chat(working);
    expect((await send(work({ to: toChat(working) }), true))[1]).toMatchObject({ state: "queued", chatId: working });
    await pool.query(`INSERT INTO cloud_v2_prompt_outbox SELECT (jsonb_populate_record(NULL::cloud_v2_prompt_outbox,p.row||jsonb_build_object('user_message_id',gen_random_uuid(),'sender_credential_id',gen_random_uuid(),'sequence',1000+n,'state','completed'))).*
      FROM (SELECT to_jsonb(o) AS row FROM cloud_v2_prompt_outbox o WHERE sender_credential_kind='agent_handover' LIMIT 1) p,generate_series(1,291) n`);
    expect(await send(work({ startedBy: other }))).toEqual(refused("too-many"));
  });

  it("goes on in a chat that is there, with its agent, and stays a plan where the sender only plans", async () => {
    await chat("there", { agentId: "codex", model: "gpt-5.6-luna", effort: "low" });
    const second = work({ to: toChat("there") }), plan = work({ from: { chat: lead, title: null, depth: 0, mode: "plan" }, to: toNew({ workspace: { kind: "existing", workspaceId: f.workspace.id }, mode: "plan", name: "Look first" }) }), plain = work();
    for (const handover of [second, plan, plain]) expect((await send(handover, true))[1].state).toBe("queued");
    expect((await outbox(second.handoverId))[0].payload).toMatchObject({ chatId: "there", agentId: "codex", model: "gpt-5.6-luna", effort: "low" });
    expect((await outbox(plan.handoverId))[0].payload).toMatchObject({ permissionMode: "plan" });
    expect((await outbox(plain.handoverId))[0].payload.permissionMode).not.toBe("plan");
  });

  it("is ended by its agent until a person writes there", async () => {
    const [ended, theirs] = [work(), work()], stop = async (id: string, user = f.creator) => { const reply = await f.call(`/v1/cloud-v2/agent-handovers/${id}/stop`, "POST", {}, user); return [reply.status, await reply.json()]; };
    for (const handover of [ended, theirs]) await send(handover, true);
    expect((await stop(ended.handoverId, f.viewer))[0]).toBe(404);
    expect(await stop(ended.handoverId)).toEqual([200, { result: "ended" }]);
    expect((await send(ended, true))[1].state).toBe("dropped");
    // An agent's stop closes nothing: the same agent may write there again. A person's does.
    await chat(ended.handoverId);
    expect((await send(work({ to: toChat(ended.handoverId) }), true))[1].state).toBe("queued");
    const written = await f.call(`/v1/cloud-v2/workspaces/${f.workspace.id}/prompts`, "POST", f.prompt(randomUUID(), { chatId: theirs.handoverId }));
    expect(written.status).toBeLessThan(300);
    expect(await stop(theirs.handoverId)).toEqual([200, { result: "person-since" }]);
    expect((await outbox(theirs.handoverId))[0].state).toBe("queued");
    // Also when their message comes while the stop waits for its turn.
    const between = work(), person = await pool.connect();
    await send(between, true);
    try {
      await person.query("BEGIN"); await person.query("SELECT 1 FROM cloud_v2_workspaces WHERE id=$1 FOR UPDATE", [f.workspace.id]);
      const stopping = stop(between.handoverId);
      await vi.waitFor(async () => expect((await pool.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'")).rowCount).toBe(1));
      await person.query(`INSERT INTO cloud_v2_prompt_outbox SELECT (jsonb_populate_record(NULL::cloud_v2_prompt_outbox,to_jsonb(o)||jsonb_build_object('user_message_id',gen_random_uuid(),
        'sender_credential_id',NULL,'sender_credential_kind',NULL,'sequence',o.sequence+1))).* FROM cloud_v2_prompt_outbox o WHERE sender_credential_id=$1`, [between.handoverId]);
      await person.query("COMMIT");
      expect(await stopping).toEqual([200, { result: "person-since" }]);
    } finally { person.release(); }
  });

  it("keeps the person's chat on the Mac as the start when an agent in Cloud goes on from there", async () => {
    const handover = work({ from: { chat: lead, title: null, depth: 1, mode: "ask" }, handOns: 4 });
    await send(handover, true);
    const next = await withSystemTx(pool, tx => nextAgentHandOn(tx, { userId: f.creator.id, workspaceId: f.workspace.id, chatId: handover.handoverId }, { workspaceId: f.workspace.id, chatId: "next" }));
    expect(next).toMatchObject({ count: 5, depth: 3, chain: { computer: `computer/${MAC}/ws_lead/lead/${f.creator.id}` }, from: { workspaceId: f.workspace.id, chatId: handover.handoverId } });
    expect(Date.parse(next.personAt)).toBe(handover.personAt);
  });

  it("does the same where each person's own sign-in runs the work, and says before the question that it is missing", async () => {
    await f.close();
    vi.spyOn(runtime, "activeRuntimeQualification").mockReturnValue(async () => ({ version: 1, sha256: "b".repeat(64), sourceSha256: "c".repeat(64), commit: "d".repeat(40), features: ["acting-user-v1", "sync-context-v1"] }));
    await start({ agentHandovers: true, actingUserDefault: true });
    await ready(); await f.activate();
    const missing = [409, { error: expect.objectContaining({ code: "agent_login_required" }) }], makes = [work({ to: toNew() }), work()], untouched = await everything();
    for (const handover of makes) expect(await send(handover)).toEqual(missing);
    expect(await everything()).toEqual(untouched);
    await f.login();
    const fetcher = vi.mocked(fetch), before = await everything(), asked = fetcher.mock.calls.length;
    for (const handover of makes) expect((await send(handover))[1].state).toBe("ask");
    expect([await everything(), fetcher.mock.calls.length]).toEqual([before, asked]);
    for (const handover of makes) {
      const [status, begun] = await send(handover, true);
      expect([status, begun]).toEqual([200, { state: "queued", organizationId: f.organizationId, workspaceId: expect.any(String), chatId: handover.handoverId }]);
      expect((await outbox(handover.handoverId))[0]).toMatchObject({ execution_authority: { signatureVersion: 3 }, sender_credential_kind: "agent_handover" });
      expect((await pool.query("SELECT execution_mode FROM cloud_v2_workspaces WHERE id=$1", [begun.workspaceId])).rows[0].execution_mode).toBe("active");
    }
  });

  it("stays in the organization whose computer sends it, and leaves nothing behind elsewhere", async () => {
    await ready(); await chat("closed"); const other = randomUUID(), before = await everything();
    const sent = async (handover: AgentHandover, agreed: boolean, organization?: unknown) => { const reply = await f.call("/v1/cloud-v2/agent-handovers", "POST", { handover, agreed, ...(organization !== undefined && { organization }) }, f.creator); return [reply.status, await reply.json()]; };
    for (const agreed of [false, true]) {
      // The project's name is the sender's word, so an existing workspace counts by whose it is.
      for (const to of [toNew(), toNew({ workspace: { kind: "existing", workspaceId: f.workspace.id } }), toNew({ projectId: `${other}/x/y`, workspace: { kind: "existing", workspaceId: f.workspace.id } })])
        expect(await sent(work({ to }), agreed, other)).toEqual(refused("no-access"));
      expect(await sent(work({ to: toChat("closed") }), agreed, other)).toEqual(refused("no-chat"));
    }
    expect(await everything()).toEqual(before);
    expect((await sent(work(), false, "everywhere"))[0]).toBe(400);
    const handover = work();
    expect(await sent(handover, false, f.organizationId)).toMatchObject([200, { state: "ask", organization: { id: f.organizationId } }]);
    expect(await sent(handover, true, f.organizationId)).toMatchObject([200, { state: "queued", organizationId: f.organizationId }]);
    expect(await sent(handover, true, other)).toEqual(refused("no-access"));
    const stop = async (organization: string) => { const reply = await f.call(`/v1/cloud-v2/agent-handovers/${handover.handoverId}/stop?organization=${organization}`, "POST", {}, f.creator); return [reply.status, await reply.json()]; };
    for (const [wrong, status, code] of [[other, 404, "not_found"], ["everywhere", 400, "invalid_request"]] as const) expect(await stop(wrong)).toMatchObject([status, { error: { code } }]);
    expect((await outbox(handover.handoverId))[0].state).toBe("queued");
    expect(await stop(f.organizationId)).toEqual([200, { result: "ended" }]);
  });

  it("knows the computer that sent it, and is stopped by that one alone", async () => {
    const handover = work(), path = `/v1/cloud-v2/agent-handovers/${handover.handoverId}/stop`; expect((await send(handover, true))[1]).toMatchObject({ state: "queued" });
    expect((await outbox(handover.handoverId))[0].sender_computer_id).toBe(MAC);
    const stop = async (query: string) => { const reply = await f.call(path + query, "POST", {}, f.creator); return [reply.status, await reply.json()]; };
    expect(await stop(`?computer=${randomUUID()}`)).toMatchObject([404, { error: { message: "That work isn't here." } }]);
    // What this server can't read says nothing about the work, so it never sounds as if that were gone.
    for (const query of ["?computer=mine", `?computer=${MAC}&later=1`]) expect((await stop(query))[0]).toBe(400);
    // Work from before names none, so no computer can claim it. An app from before still stops its own.
    await pool.query("UPDATE cloud_v2_prompt_outbox SET sender_computer_id=NULL WHERE sender_credential_id=$1", [handover.handoverId]);
    expect((await stop(`?computer=${MAC}`))[0]).toBe(404);
    expect((await outbox(handover.handoverId))[0].state).toBe("queued");
    await pool.query("UPDATE cloud_v2_prompt_outbox SET sender_computer_id=$2 WHERE sender_credential_id=$1", [handover.handoverId, MAC]);
    expect(await stop(`?computer=${MAC}`)).toEqual([200, { result: "ended" }]);
    expect(await stop("")).toEqual([200, { result: "over" }]);
  });

  it("isn't there while the switch is off, and refuses what isn't the document", async () => {
    expect((await f.call("/v1/cloud-v2/agent-handovers", "POST", { handover: { ...work(), to: toNew({ mode: "full" }) }, agreed: true })).status).toBe(400);
    expect((await f.call("/v1/cloud-v2/agent-handovers", "POST", { handover: work() })).status).toBe(400);
    for (const off of [{}, { agentHandovers: true, noComputers: true }]) {
      await f.close(); await start(off);
      expect((await f.call("/v1/cloud-v2/agent-handovers", "POST", { handover: work(), agreed: true })).status).toBe(404);
    }
  });

  it("is only for those who may connect computers, as every way between them", async () => {
    await pool.query("UPDATE users SET staff_role=NULL WHERE id=$1", [f.creator.id]);
    f.creator.accountRevision = Number((await pool.query("SELECT auth_revision FROM users WHERE id=$1", [f.creator.id])).rows[0].auth_revision);
    const before = await everything();
    for (const agreed of [false, true]) expect(await send(work(), agreed)).toMatchObject([403, { error: { code: "remote_machines_not_available" } }]);
    expect(await everything()).toEqual(before);
  });

  it("counts an hour's messages and finds its work without reading the whole table", async () => {
    const asked: [string, unknown[]][] = [], query = pg.Client.prototype.query;
    const spy = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (this: pg.Client, ...args: unknown[]) {
      if (typeof args[0] === "string" && /FROM cloud_v2_prompt_outbox/.test(args[0]) && /sender_credential_kind/.test(args[0]) && /^\s*(SELECT|WITH)/.test(args[0])) asked.push([args[0], args[1] as unknown[]]);
      return (query as (...args: unknown[]) => unknown).apply(this, args);
    } as never);
    const handover = work();
    await send(handover, true);
    await withSystemTx(pool, tx => nextAgentHandOn(tx, { userId: f.creator.id, workspaceId: f.workspace.id, chatId: handover.handoverId }, { workspaceId: f.workspace.id, chatId: "next" }));
    await f.call(`/v1/cloud-v2/agent-handovers/${handover.handoverId}/stop`, "POST", {});
    spy.mockRestore();
    expect(asked.length).toBeGreaterThanOrEqual(5);
    const plans = await withSystemTx(pool, async tx => {
      await tx.query("SET LOCAL enable_seqscan=off");
      const all: string[] = [];
      for (const [text, values] of asked) all.push((await tx.query<{ "QUERY PLAN": string }>(`EXPLAIN ${text}`, values)).rows.map(row => row["QUERY PLAN"]).join("\n"));
      return all;
    });
    for (const plan of plans) expect(plan).not.toMatch(/Seq Scan on cloud_v2_prompt_outbox/);
    const hour = plans.find(plan => /CTE recent|recent/.test(plan))!;
    for (const index of ["cloud_v2_prompts_from_agents", "cloud_v2_prompts_from_elsewhere"]) expect(hour).toContain(index);
  });

  it("goes by its own clock where the computer's is fast", async () => {
    const handover = work({ personAt: Date.now() + 30 * 60_000 });
    expect((await send(handover, true))[1].state).toBe("queued");
    const next = await withSystemTx(pool, tx => nextAgentHandOn(tx, { userId: f.creator.id, workspaceId: f.workspace.id, chatId: handover.handoverId }, { workspaceId: f.workspace.id, chatId: "next" }));
    expect(Date.parse(next.personAt)).toBeLessThanOrEqual(Date.now());
  });

  it("leaves a person's own message alone that already ran or waited in the chat", async () => {
    const mine = randomUUID(), sent = await f.call(`/v1/cloud-v2/workspaces/${f.workspace.id}/prompts`, "POST", f.prompt(mine, { chatId: "mine" }));
    expect(sent.status).toBeLessThan(300);
    await chat("mine");
    const handover = work({ to: toChat("mine") }), stop = async () => (await f.call(`/v1/cloud-v2/agent-handovers/${handover.handoverId}/stop`, "POST", {})).json();
    expect((await send(handover, true))[1].state).toBe("queued");
    expect(await stop()).toEqual({ result: "person-since" });
    const states = async () => (await pool.query("SELECT state,cancel_requested FROM cloud_v2_prompt_outbox WHERE chat_id='mine' ORDER BY sequence")).rows;
    expect(await states()).toEqual([{ state: "queued", cancel_requested: false }, { state: "queued", cancel_requested: false }]);
    // Once theirs is over, the agent's own work can be ended.
    await pool.query("UPDATE cloud_v2_prompt_outbox SET state='completed',terminal_at=clock_timestamp() WHERE user_message_id=$1", [mine]);
    expect(await stop()).toEqual({ result: "ended" });
  });

  it("says that work had already ended, and leaves the chat as it is", async () => {
    const handover = work(), stop = async () => (await f.call(`/v1/cloud-v2/agent-handovers/${handover.handoverId}/stop`, "POST", {})).json();
    await send(handover, true); await chat(handover.handoverId);
    const epoch = async () => (await pool.query("SELECT epoch::text FROM cloud_v2_prompt_chats WHERE chat_id=$1", [handover.handoverId])).rows[0].epoch;
    await pool.query("UPDATE cloud_v2_prompt_outbox SET state='completed',terminal_at=clock_timestamp() WHERE sender_credential_id=$1", [handover.handoverId]);
    const before = await epoch();
    expect([await stop(), await stop(), await epoch()]).toEqual([{ result: "over" }, { result: "over" }, before]);
    // More work in the same chat, which waits there: that can be ended.
    const more = work({ to: toChat(handover.handoverId) }); await send(more, true);
    expect(await stop()).toEqual({ result: "ended" });
    expect([await stop(), (await outbox(more.handoverId))[0].state]).toEqual([{ result: "over" }, "cancelled"]);
  });

  it("takes nobody else's places: the start of the work is a chat in which this person wrote", async () => {
    const started = (at: object, user = f.creator) => ({ startedBy: { accountId: user.id, name: null, chat: at } }), here = (chatId: string) => ({ at: "cloud", workspaceId: f.own.id, chatId });
    // Somebody else's chat in Cloud, and one that nobody knows.
    expect((await f.call(`/v1/cloud-v2/workspaces/${f.own.id}/prompts`, "POST", f.prompt(randomUUID(), { chatId: "theirs" }), f.viewer)).status).toBeLessThan(300);
    for (const chatId of ["theirs", "nowhere"]) for (const agreed of [false, true]) expect([chatId, await send(work(started(here(chatId))), agreed)]).toEqual([chatId, refused("no-chat")]);
    expect((await f.call(`/v1/cloud-v2/workspaces/${f.workspace.id}/prompts`, "POST", f.prompt(randomUUID(), { chatId: "own" }))).status).toBeLessThan(300);
    expect((await send(work(started({ at: "cloud", workspaceId: f.workspace.id, chatId: "own" }))))[1].state).toBe("ask");
    // One chat on a computer that two people use: eight for each of them.
    for (let i = 0; i < 8; i += 1) expect((await send(work(), true))[1].state).toBe("queued");
    expect(await send(work())).toEqual(refused("busy"));
    const theirs = toNew({ workspace: { kind: "existing", workspaceId: f.own.id } });
    expect((await send(work({ to: theirs }, f.viewer), false, f.viewer))[1].state).toBe("ask");
  });

  describe("without a question, once the person has chosen a project", () => {
    let project: string;
    const add = async (name = "Web", owner: string | null = null, repository = "example/project") => {
      const id = randomUUID();
      await pool.query("INSERT INTO cloud_projects(id,org_id,name,level,owner_user_id,created_by) VALUES($1,$2,$3,$4,$5,$6)", [id, f.organizationId, name, owner ? "personal" : "organization", owner, f.creator.id]);
      await pool.query("INSERT INTO cloud_project_repositories(project_id,position,repository,repository_id) VALUES($1,0,$2,'42')", [id, repository]);
      return id;
    };
    beforeEach(async () => { await f.close(); await start({ agentHandovers: true, readyCopies: true }); await ready(); project = await add(); });
    const name = (id = project) => `${f.organizationId}/${id}`, inProject = (change: object = {}) => toNew({ projectId: name(), ...change });
    const ask = async (handover: AgentHandover, terms = "?begin=1", agreed = false, organization?: string) => {
      const reply = await f.call(`/v1/cloud-v2/agent-handovers${terms}`, "POST", { handover, agreed, ...(organization && { organization }) }, f.creator); return [reply.status, await reply.json()] as [number, any];
    };
    const choose = async (projects: string[], user: AuthedUser = f.creator) => { const reply = await f.call("/v1/cloud-v2/agent-handovers/always", "PUT", { projects }, user); return [reply.status, await reply.json()] as [number, any]; };
    const chosen = async () => (await pool.query("SELECT project_id FROM cloud_agent_always WHERE user_id=$1 ORDER BY created_at", [f.creator.id])).rows.map(row => row.project_id);
    const asks = [200, { state: "ask", organization: expect.any(Object), always: "Web" }], begins = [200, expect.objectContaining({ state: "queued" })], plain = [200, { state: "ask", organization: expect.any(Object) }];

    it("offers the project's own name, saves the choice with the work it came with, and then begins without asking", async () => {
      expect(await ask(work({ to: inProject() }))).toEqual(asks);
      const first = work({ to: inProject() });
      vi.mocked(f.cp.routes.remoteHead).mockRejectedValueOnce(new Error("GitHub is away"));
      expect((await ask(first, "?always=1", true))[0]).toBeGreaterThanOrEqual(500);
      // The choice stands only once the work has begun.
      expect(await chosen()).toEqual([]);
      expect(await ask(first, "?always=1", true)).toEqual(begins); expect(await chosen()).toEqual([project]);
      const next = work({ to: inProject() }), [, begun] = await ask(next);
      expect([begun, (await outbox(next.handoverId)).length]).toMatchObject([{ state: "queued", chatId: next.handoverId }, 1]);
      expect(await ask(next)).toEqual([200, begun]);
      // An app that doesn't know that work may begin without a question is asked each time.
      expect(await ask(work({ to: inProject() }), "")).toEqual(plain);
      const { organizations } = (await (await f.call("/v1/cloud-v2/agent-handovers/places", "GET", undefined, f.creator)).json()) as any;
      expect(organizations.flatMap((row: any) => row.projects)).toContainEqual({ projectId: name(), name: "Web", always: true });
    });

    it("goes by the workspace's own project for work in one that is there, and offers nothing where there is none", async () => {
      const existing = toNew({ projectId: `${f.organizationId}/x/y`, workspace: { kind: "existing", workspaceId: f.workspace.id } }); await chat("closed");
      for (const to of [existing, toChat("closed")]) expect(await ask(work({ to }))).toEqual([200, { state: "ask", organization: expect.any(Object) }]);
      await pool.query("UPDATE cloud_v2_workspaces SET project_id=$2 WHERE id=$1", [f.workspace.id, project]);
      for (const to of [existing, toChat("closed")]) expect(await ask(work({ to }))).toEqual(asks);
      await choose([name()]);
      for (const to of [existing, toChat("closed")]) expect(await ask(work({ to }))).toEqual(begins);
    });

    it("still asks for a chat that only plans and for work from an organization's computer, and offers them nothing", async () => {
      await choose([name()]);
      const planning = { chat: lead, title: null, depth: 0, mode: "plan" }; await chat("closed"); await pool.query("UPDATE cloud_v2_workspaces SET project_id=$2 WHERE id=$1", [f.workspace.id, project]);
      for (const change of [{ to: inProject({ mode: "plan" }), from: planning }, { to: inProject({ mode: "plan" }) }, { to: toChat("closed"), from: planning }]) expect(await ask(work(change))).toEqual(plain);
      expect(await ask(work({ to: inProject() }), "?begin=1", false, f.organizationId)).toEqual(plain);
      expect(await ask(work({ to: inProject(), from: { chat: lead, title: null, depth: 0, mode: "full" } }))).toEqual(begins);
    });

    it("begins ten new workspaces within an hour, also when twelve come at once, and asks for the others", async () => {
      await choose([name()]);
      const all = await Promise.all(Array.from({ length: 12 }, () => ask(work({ to: inProject(), startedBy: { accountId: f.creator.id, name: null, chat: { ...lead, chatId: randomUUID() } } }))));
      expect(all.map(([status]) => status)).toEqual(Array(12).fill(200));
      expect([all.filter(([, reply]) => reply.state === "queued").length, all.filter(([, reply]) => reply.state === "ask" && !("always" in reply)).length]).toEqual([10, 2]);
      const made = async () => (await pool.query("SELECT count(*)::int AS n FROM cloud_v2_create_requests WHERE request_key LIKE 'agent-handover:%'")).rows[0].n;
      expect(await made()).toBe(10);
      // A yes is worth more than the count, and work in a workspace that is there makes none.
      expect(await ask(work({ to: inProject(), startedBy: { accountId: f.creator.id, name: null, chat: { ...lead, chatId: "other" } } }), "", true)).toEqual(begins);
      await pool.query("UPDATE cloud_v2_workspaces SET project_id=$2 WHERE id=$1", [f.workspace.id, project]);
      expect(await ask(work({ startedBy: { accountId: f.creator.id, name: null, chat: { ...lead, chatId: "third" } } }))).toEqual(begins);
      await pool.query("UPDATE cloud_v2_workspaces SET created_at=created_at-interval '1 hour'");
      expect(await ask(work({ to: inProject(), startedBy: { accountId: f.creator.id, name: null, chat: { ...lead, chatId: "fourth" } } }))).toEqual(begins);
    }, 60_000);

    // Within one organization the number of the next workspace lines them up already. In two nothing else would.
    it("waits for another beginning of this person's that isn't written yet, and counts it", async () => {
      await choose([name()]);
      const next = () => ask(work({ to: inProject(), startedBy: { accountId: f.creator.id, name: null, chat: { ...lead, chatId: randomUUID() } } }));
      for (let i = 0; i < 10; i += 1) expect(await next()).toEqual(begins);
      const { id } = (await pool.query("SELECT workspace_id AS id FROM cloud_v2_create_requests WHERE starts_with(request_key,'agent-handover:') LIMIT 1")).rows[0];
      await pool.query("UPDATE cloud_v2_workspaces SET created_at=created_at-interval '1 hour' WHERE id=$1", [id]);
      const other = new pg.Client({ connectionString: url });
      await other.connect();
      try {
        // The tenth of this hour, begun a moment ago.
        await other.query("BEGIN");
        await other.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`cloud-agent-always:${f.creator.id}`]);
        await other.query("UPDATE cloud_v2_workspaces SET created_at=now() WHERE id=$1", [id]);
        const asked = next();
        await vi.waitFor(async () => expect((await pool.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype='advisory' AND NOT granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())")).rows[0].n).toBe(1), 5_000);
        await other.query("COMMIT");
        expect(await asked).toEqual(plain);
      } finally { await other.end(); }
      await pool.query("UPDATE cloud_v2_workspaces SET created_at=created_at-interval '1 hour' WHERE id=$1", [id]);
      expect(await next()).toEqual(begins);
    }, 60_000);

    it("ends in Settings, with the project and with the membership", async () => {
      const own = await add("Mine", f.creator.id), theirs = await add("Theirs", f.viewer.id);
      expect(await choose([name(), name(own)])).toEqual([200, { saved: true }]); expect((await chosen()).sort()).toEqual([project, own].sort());
      for (const wrong of [[name(theirs)], [name(randomUUID())], ["x"]]) expect(await choose(wrong)).toMatchObject([409, { error: { code: "project_unavailable" } }]);
      expect((await chosen()).length).toBe(2);
      await choose([name(own)]); expect(await chosen()).toEqual([own]); expect(await ask(work({ to: inProject() }))).toEqual(asks);
      // Somebody else's own now: the choice opens nothing, and nobody is told that it was there.
      await choose([name(), name(own)]); await pool.query("UPDATE cloud_projects SET level='personal',owner_user_id=$2 WHERE id=$1", [project, f.viewer.id]);
      expect((await ask(work({ to: inProject() })))[1].state).not.toBe("queued");
      expect(await choose([name(own)])).toEqual([200, { saved: true }]);
      await pool.query("DELETE FROM cloud_projects WHERE id=$1", [project]); expect(await chosen()).toEqual([own]);
      // Once the organization allows no projects of one's own, the choice for one is over. It doesn't come back with them.
      const shared = await add("Shared"); await choose([name(own), name(shared)]);
      const levels = new CloudRepositoryLevels(pool), { rows: [{ user_id: admin }] } = await pool.query("SELECT user_id FROM organization_members WHERE org_id=$1 AND role IN ('owner','admin') LIMIT 1", [f.organizationId]);
      for (const allowed of [true, false, true]) await levels.setPersonalAllowed(f.organizationId, admin, allowed);
      expect(await chosen()).toEqual([shared]); await choose([name(own)]);
      await pool.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [f.organizationId, f.creator.id]); expect(await chosen()).toEqual([]);
    });

    it("begins nothing any more once the choice was taken back", async () => {
      await choose([name()]); const holder = await pool.connect();
      try {
        // Taken back while the work is on its way: it waits, looks again, and asks.
        await holder.query("BEGIN"); await holder.query("SELECT set_config('app.system','on',true)"); await holder.query("DELETE FROM cloud_agent_always WHERE user_id=$1", [f.creator.id]);
        const sent = ask(work({ to: inProject() }));
        await vi.waitFor(async () => expect((await pool.query("SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE '%cloud_agent_always%'")).rowCount).toBeGreaterThan(0), { timeout: 4_000 });
        await holder.query("COMMIT"); expect(await sent).toEqual(asks);
      } finally { await holder.query("ROLLBACK").catch(() => {}); holder.release(); }
    });
  });
});
