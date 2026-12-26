import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { executionFixture, type ExecutionFixture } from "../cloud/execution/test-fixture.js";
import { AgentHandoverSchema } from "./handover-contract.js";
import { openHandover, sealHandover } from "./handover-envelope.js";
import { withSystemTx } from "../db.js";
import { HANDOVERS_ENDED, handoverUpkeep, handsOver, type AgentHandoverReceipt } from "./handovers.js";
import { purgeRemoved } from "./removed.js";

const id = randomUUID, TEXT = "Run the benchmarks and say what got slower";
const connect = () => new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 12, statement_timeout: 5000 });
const NEW_CHAT = { kind: "new-chat", repositoryId: "repository", workspace: { kind: "new", name: null, baseBranch: null }, provider: "codex", model: null, effort: null, name: null };

/** A computer of this person, as their own app enrolled it. `takes`: null, an older Zeros. */
async function addComputer(pool: pg.Pool, person: string, takes: boolean | null = true, name = "Studio") {
  const machine = id(), host = id();
  await pool.query(`INSERT INTO remote_machines(id,owner_user_id,host_id,profile_id,host_key,name,offline_history) VALUES($1,$2,$3,$4,$5,$6,'allowed')`,
    [machine, person, host, id(), randomBytes(32).toString("base64url"), name]);
  await pool.query("INSERT INTO remote_machine_people(machine_id,user_id) VALUES($1,$2)", [machine, person]);
  if (takes !== null) await pool.query("INSERT INTO agent_handover_computers(machine_id,takes) VALUES($1,$2)", [machine, takes]);
  return { machineId: machine, computerId: host };
}

/** A computer of an organization that this person is one of the people of: this one, or another of theirs. */
async function addOrganizationComputer(pool: pg.Pool, person: string, name: string, organizationId = "") {
  const org = organizationId || id(), { machineId, computerId } = await addComputer(pool, person, true, name);
  if (!organizationId) await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal) VALUES($1,$2,$3,$4,false)", [org, `org-${org}`, name, person]);
  await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'member') ON CONFLICT DO NOTHING", [org, person]);
  await pool.query("DELETE FROM remote_machine_people WHERE machine_id=$1", [machineId]);
  await pool.query("UPDATE remote_machines SET owner_user_id=NULL,org_id=$2,max_age_ms=86400000 WHERE id=$1", [machineId, org]);
  await pool.query("INSERT INTO remote_machine_people(machine_id,org_id,user_id) VALUES($1,$2,$3)", [machineId, org, person]);
  return computerId;
}

(process.env.TEST_DATABASE_URL ? describe : describe.skip)("work that a Cloud agent hands to a computer", () => {
  let pool: pg.Pool, f: ExecutionFixture, contextId: string, computerId: string, machineId: string;
  beforeAll(() => { pool = connect(); });
  afterAll(() => pool.end());
  afterEach(async () => { await f?.close(); vi.unstubAllGlobals(); });
  beforeEach(async () => {
    f = await executionFixture(pool, { teamOwnership: true, agentHandovers: true });
    await f.login(); await f.login(f.viewer); await f.activate();
    expect((await f.hello()).status).toBe(200);
    const { rows: [changed] } = await pool.query("UPDATE users SET staff_role='developer',display_name=$2 WHERE id=$1 RETURNING auth_revision", [f.viewer.id, "Priya\u202E"]);
    f.viewer.accountRevision = Number(changed.auth_revision);
    ({ computerId, machineId } = await computer());
    contextId = await turn();
  });

  const computer = (takes: boolean | null = true, name = "Studio", person = f.viewer.id) => addComputer(pool, person, takes, name);
  let running: Awaited<ReturnType<ExecutionFixture["dispatch"]>>;
  const turn = async (extra: Record<string, unknown> = {}, person = f.viewer) => {
    running = await f.dispatch(f.prompt(id(), extra), person);
    return running.lease.contextId;
  };
  const turnEnds = async () => {
    expect((await f.worker("prompts/outcome", { userMessageId: running.input.userMessageId, dispatchId: running.begin.dispatchId, state: "completed" })).status).toBe(200);
    expect((await f.worker(`execution-leases/${contextId}/retired`, { retirementId: id(), reason: "outcome", processes: 0 })).status).toBe(200);
  };
  const ask = async <T = AgentHandoverReceipt>(path: string, body: Record<string, unknown>): Promise<{ status: number; code?: string; body: T }> => {
    const response = await f.worker(`agent-handovers${path}`, { chatId: "chat", ...body }), value = await response.json();
    return { status: response.status, body: value, ...(value.error ? { code: value.error.code } : {}) };
  };
  const make = (change: Record<string, unknown> = {}) => ask("", { contextId, handoverId: id(), computerId, to: NEW_CHAT, text: TEXT, ...change });
  const made = async (change: Record<string, unknown> = {}) => {
    const { status, body } = await make(change);
    expect([status, body.state]).toEqual([201, "waiting"]);
    return body.handoverId;
  };
  const read = async (handoverId: string, extra = {}) => (await ask(`/${handoverId}/read`, extra)).body;
  const row = async (handoverId: string) => (await pool.query("SELECT * FROM agent_handovers WHERE id=$1", [handoverId])).rows[0];
  const document = async (handoverId: string) => openHandover((await row(handoverId)).document, AgentHandoverSchema, { kind: "document", id: handoverId, userId: f.viewer.id }, f.keys);
  /** Until the computer speaks for itself: what its report leaves in the row. */
  const arrives = (handoverId: string) => pool.query("UPDATE agent_handovers SET delivered_at=clock_timestamp() WHERE id=$1", [handoverId]);
  const begins = (handoverId: string) => pool.query("UPDATE agent_handovers SET state='running',counter=1,document=NULL,delivered_at=clock_timestamp(),destination_workspace_id='ws',destination_chat_id='there' WHERE id=$1", [handoverId]);
  const ends = (handoverId: string) => pool.query("UPDATE agent_handovers SET state='done',counter=2,ended_at=clock_timestamp(),result=$2 WHERE id=$1",
    [handoverId, sealHandover({ text: "Nothing got slower", cut: false }, { kind: "result", id: handoverId, userId: f.viewer.id }, f.keys)]);
  const sweep = () => f.cp.workers.agentHandovers!.sweep();
  const stopChat = async (person = f.viewer) => {
    const { epoch } = (await pool.query("SELECT epoch::text FROM cloud_v2_prompt_chats WHERE workspace_id=$1 AND chat_id='chat'", [f.workspace.id])).rows[0];
    expect((await f.call(`/v1/cloud-v2/workspaces/${f.workspace.id}/prompts/stop`, "POST", { chatId: "chat", throughEpoch: epoch }, person, { "X-Zeros-Team-Sharing": "1" })).status).toBe(200);
  };

  it("says who sends it, from where and how far from a person, by the server's own records alone", async () => {
    await pool.query("UPDATE cloud_v2_chats SET row=row||'{\"title\":\"Bench\\u202Emarks\"}' WHERE workspace_id=$1 AND chat_id='chat'", [f.workspace.id]);
    const first = await document(await made());
    const chat = { at: "cloud", workspaceId: f.workspace.id, chatId: "chat" };
    expect(first).toMatchObject({ version: 1, sentBy: "agent", startedBy: { accountId: f.viewer.id, name: "Priya", chat }, from: { chat, title: "Bench marks", depth: 0, mode: "full" }, handOns: 1, text: TEXT,
      to: { kind: "new-chat", at: { at: "computer", computerId }, projectId: "repository", provider: "codex", mode: "ask" } });
    expect(Math.abs(first.personAt - Date.now())).toBeLessThan(60_000);

    const lead = id(), wrote = new Date(Date.now() - 600_000);
    await pool.query("UPDATE cloud_v2_prompt_chats SET agent_hand_ons=4,agent_depth=2,person_wrote_at=$2,chain_workspace_id=$3,chain_chat_id='lead' WHERE workspace_id=$1", [f.workspace.id, wrote, lead]);
    const later = await document(await made({ to: { kind: "chat", workspaceId: "ws", chatId: "there" } }));
    expect(later).toMatchObject({ startedBy: { chat: { at: "cloud", workspaceId: lead, chatId: "lead" } }, from: { chat, depth: 2 }, handOns: 5, personAt: wrote.getTime(),
      to: { kind: "chat", chat: { at: "computer", computerId, workspaceId: "ws", chatId: "there" } } });
    // Work that came to Cloud from the person's own computer keeps its beginning there.
    const mac = id();
    await pool.query("UPDATE cloud_v2_prompt_chats SET chain_workspace_id=NULL,chain_chat_id=NULL,chain_computer=$2 WHERE workspace_id=$1", [f.workspace.id, `computer/${mac}/ws_lead/lead.1/${f.viewer.id}`]);
    expect(await document(await made())).toMatchObject({ startedBy: { chat: { at: "computer", computerId: mac, workspaceId: "ws_lead", chatId: "lead.1" } }, from: { chat, depth: 2 }, handOns: 5 });
    for (const claim of [{ personAt: Date.now() }, { handOns: 1 }, { startedBy: {} }, { userId: f.creator.id }, { to: { ...NEW_CHAT, mode: "full" } }]) expect((await make(claim)).status).toBe(400);
  });

  it("never makes a chat looser than the one that sends", async () => {
    // A message whose payload is gone says nothing, so it counts as the strictest.
    for (const change of ["payload||'{\"permissionMode\":\"plan\"}'", "NULL"]) {
      await pool.query(`UPDATE cloud_v2_prompt_outbox SET payload=${change},payload_bytes=CASE WHEN ${change === "NULL"} THEN 0 ELSE payload_bytes END WHERE workspace_id=$1`, [f.workspace.id]);
      expect(await document(await made())).toMatchObject({ from: { mode: "plan" }, to: { mode: "plan" } });
    }
  });

  it("makes one piece of work for one number, also when the answer was lost and the turn is over", async () => {
    const handoverId = await made(), work = { handoverId, contextId };
    await turnEnds();
    expect(await make(work)).toMatchObject({ status: 200, body: { handoverId, state: "waiting" } });
    expect(await make({ ...work, text: `${TEXT}.` })).toMatchObject({ status: 409, code: "handover_conflict" });
    expect(await make({ ...work, chatId: "other" })).toMatchObject({ status: 409, code: "handover_conflict" });
    expect((await pool.query("SELECT 1 FROM agent_handovers")).rowCount).toBe(1);
    contextId = await turn();
    const twice = id(), [one, two] = await Promise.all([make({ handoverId: twice }), make({ handoverId: twice })]);
    expect([one.status, two.status].sort()).toEqual([200, 201]);
  });

  it("begins only in a turn that runs, but belongs to its chat after that", async () => {
    const handoverId = await made();
    await turnEnds();
    expect((await make()).status).toBe(409);
    expect((await ask("/computers", { contextId })).status).toBe(409);
    expect(await read(handoverId)).toMatchObject({ state: "waiting", mayHaveStarted: false, computer: { computerId, name: "Studio" } });
    expect((await ask(`/${handoverId}/read`, { chatId: "other" })).status).toBe(404);
    expect((await ask(`/${handoverId}/stop`, { chatId: "other" })).status).toBe(404);
    expect((await ask(`/${handoverId}/stop`, {})).body).toMatchObject({ state: "stopped", stop: null });
  });

  it("finds what a chat sent another chat on a computer, the oldest first, and nothing of any other chat", async () => {
    const waits = await made(), first = await made(), second = await made(), there = { computerId, chat: { workspaceId: "ws", chatId: "there" } };
    await begins(second); await begins(first); await ends(first);
    const found = await ask<{ handovers: AgentHandoverReceipt[] }>("/chat", there);
    expect(found.body.handovers.map(({ handoverId, state, result }) => [handoverId, state, result?.text])).toEqual([[first, "done", "Nothing got slower"], [second, "running", undefined]]);
    expect(Math.abs(found.body.handovers[0]!.endedAt! - Date.now())).toBeLessThan(60_000);
    expect([found.body.handovers[1]!.endedAt, (await read(waits)).endedAt]).toEqual([null, null]);
    for (const other of [{ chatId: "other" }, { computerId: id() }, { chat: { workspaceId: "ws", chatId: "elsewhere" } }, { chat: { workspaceId: "other", chatId: "there" } }])
      expect(await ask("/chat", { ...there, ...other })).toMatchObject({ status: 404, code: "not_found" });
    await pool.query("DELETE FROM remote_machine_people WHERE machine_id=$1", [machineId]);
    expect((await ask<{ handovers: AgentHandoverReceipt[] }>("/chat", there)).body.handovers).toMatchObject([{ state: "done", refusal: null }, { state: "failed", refusal: { reason: "no-access" } }]);
  });

  it("tells a worker with each turn whether its person has a computer, and an older worker nothing", async () => {
    const HANDS = `${f.features},agent-handovers-v1`;
    const offered = async (features = HANDS, lease = running.lease) => {
      const response = await f.worker("turn-lease", lease, { features });
      expect(response.status).toBe(200);
      return (await response.json()).agentHandovers;
    };
    expect([await offered(), await offered(f.features)]).toEqual([1, undefined]);
    // Never what the workspace's owner has, nor in the configuration of a workspace whose turns have a person each.
    expect(await offered(HANDS, (await f.dispatch(f.prompt(id(), { chatId: "owner" }))).lease)).toBeUndefined();
    expect((await (await f.worker("config", undefined, { method: "GET", features: HANDS })).json()).config).not.toHaveProperty("agentHandovers");
    // One that takes no work is offered too: the agent hears why.
    await pool.query("UPDATE agent_handover_computers SET takes=false WHERE machine_id=$1", [machineId]);
    expect(await offered()).toBe(1);
    await pool.query("UPDATE remote_machines SET released_at=clock_timestamp(),name=NULL WHERE id=$1", [machineId]);
    expect(await offered()).toBeUndefined();
  });

  it("tells at once which computers can take it", async () => {
    const off = await computer(false, "Off"), older = await computer(null, "Older"), others = await computer(true, "Not theirs", f.creator.id), away = await computer(true, "Away");
    await pool.query("UPDATE agent_handover_computers SET asked_at=clock_timestamp()-interval '3 minutes' WHERE machine_id=$1", [away.machineId]);
    // An older one, and one that takes nothing, say only by their other questions that they are there.
    const answered = (minutes: number) => pool.query("UPDATE remote_machines SET last_answered_at=clock_timestamp()-make_interval(mins=>$2) WHERE id=ANY($1)", [[off, older, away].map(({ machineId }) => machineId), minutes]);
    for (const [minutes, online] of [[4, true], [7, false]] as const) {
      await answered(minutes);
      expect((await ask("/computers", { contextId })).body).toEqual({ computers: [["Away", away, "away", false], ["Off", off, "off", online], ["Older", older, "update-needed", online], ["Studio", { computerId }, "ready", true]]
        .map(([name, { computerId }, state, online]: any) => ({ computerId, name, state, online })) });
    }
    expect(await make({ computerId: off.computerId })).toMatchObject({ status: 409, code: "handover_refused", body: { error: { message: "An administrator doesn't let agents from elsewhere work there." } } });
    expect(await make({ computerId: older.computerId })).toMatchObject({ status: 409, code: "computer_update_needed" });
    for (const unknown of [others.computerId, id()]) expect(await make({ computerId: unknown })).toMatchObject({ status: 404, code: "computer_not_found" });
    await made({ computerId: away.computerId });
  });

  it("names no computer of another organization, and hands it nothing", async () => {
    const { rows: [{ org_id: home }] } = await pool.query("SELECT org_id FROM cloud_v2_workspaces WHERE id=$1", [f.workspace.id]);
    await addOrganizationComputer(pool, f.viewer.id, "Office", home);
    const foreign = await addOrganizationComputer(pool, f.viewer.id, "Secret lab");
    const { body } = await ask<{ computers: { name: string }[] }>("/computers", { contextId });
    expect(body.computers.map(({ name }) => name)).toEqual(["Office", "Studio"]);
    expect(await make({ computerId: foreign })).toMatchObject({ status: 404, code: "computer_not_found" });
    expect(await ask("/repositories", { contextId, computerId: foreign })).toMatchObject({ status: 404, code: "computer_not_found" });
    await pool.query("DELETE FROM remote_machine_people WHERE machine_id NOT IN (SELECT id FROM remote_machines WHERE host_id=$1)", [foreign]);
    expect(await withSystemTx(pool, tx => handsOver(tx, f.workspace.id, f.viewer.id))).toBe(false);
  });

  it("asks a computer where agents may work, and keeps nothing of the answer", async () => {
    const answers = async () => {
      const asked = await vi.waitFor(async () => { const { rows: [found] } = await pool.query("SELECT id FROM agent_handover_lookups WHERE machine_id=$1 AND reply IS NULL", [machineId]); expect(found).toBeDefined(); return found.id as string; });
      await pool.query("UPDATE agent_handover_lookups SET reply=$2 WHERE id=$1", [asked, sealHandover({ disabled: false, repositories: [{ repositoryId: "r1", name: "secret-project", newWorkspaces: true }], agents: ["codex"] }, { kind: "repositories", id: asked, userId: f.viewer.id }, f.keys)]);
      return JSON.stringify((await pool.query("SELECT * FROM agent_handover_lookups")).rows);
    };
    const [said, stored] = await Promise.all([ask("/repositories", { contextId, computerId }), answers()]);
    expect(said).toMatchObject({ status: 200, body: { disabled: false, repositories: [{ repositoryId: "r1", name: "secret-project", newWorkspaces: true }], agents: ["codex"] } });
    expect(stored).not.toContain("secret-project");
    expect((await pool.query("SELECT 1 FROM agent_handover_lookups")).rowCount).toBe(0);

    Object.assign(f.cp.workers.agentHandovers!, { options: { holdMs: 50 } });
    expect(await ask("/repositories", { contextId, computerId })).toMatchObject({ status: 503, code: "computer_not_answering" });
    expect((await pool.query("SELECT 1 FROM agent_handover_lookups")).rowCount).toBe(0);
    await pool.query("INSERT INTO agent_handover_lookups(id,machine_id,user_id,created_at) VALUES($1,$2,$3,clock_timestamp()-interval '61 seconds')", [id(), machineId, f.viewer.id]);
    await sweep();
    expect((await pool.query("SELECT 1 FROM agent_handover_lookups")).rowCount).toBe(0);
  });

  const LOST = [["refused", "no-access"], ["refused", "no-access"], ["failed", "no-access"]], GONE = Array(3).fill(["dropped", null]);
  const endings: [string, () => Promise<unknown>, typeof LOST][] = [
    ["their role", () => pool.query("UPDATE users SET staff_role=NULL WHERE id=$1", [f.viewer.id]), LOST],
    ["their account", () => pool.query("UPDATE users SET auth_status='suspended' WHERE id=$1", [f.viewer.id]), LOST],
    ["their membership", () => pool.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [f.organizationId, f.viewer.id]), LOST],
    ["the organization's Cloud", () => pool.query("UPDATE organizations SET cloud_workspaces_allowed=false WHERE id=$1", [f.organizationId]), GONE],
    ["the computer", () => pool.query("UPDATE remote_machines SET released_at=clock_timestamp(),name=NULL WHERE id=$1", [machineId]), GONE],
    ["their place on it", () => pool.query("DELETE FROM remote_machine_people WHERE machine_id=$1", [machineId]), LOST],
    ["the chat", () => pool.query("UPDATE cloud_v2_chats SET deleted_at=clock_timestamp() WHERE workspace_id=$1", [f.workspace.id]), GONE],
    ["the workspace", () => pool.query("UPDATE cloud_v2_workspaces SET archived_at=clock_timestamp() WHERE id=$1", [f.workspace.id]), GONE],
  ];
  const pause = (paused: boolean) => pool.query("INSERT INTO remote_access_pause AS p (paused) VALUES($1) ON CONFLICT (singleton) DO UPDATE SET paused=excluded.paused", [paused]);
  it.each(endings)("ends by itself with %s, and its text goes at once", async (_, end, becomes) => {
    const waits = await made(), queued = await made(), runs = await made(), all = [waits, queued, runs];
    await begins(queued);
    await begins(runs);
    await pool.query("UPDATE agent_handovers SET state='queued' WHERE id=$1", [queued]);
    const upkeep = handoverUpkeep(f.cp.workers.agentHandovers!), states = () => Promise.all(all.map(async one => { const { state, reason } = await row(one); return [state, reason]; }));
    await sweep();
    expect(await states()).toEqual([["waiting", null], ["queued", null], ["running", null]]);
    await end();
    upkeep.start();
    try { await vi.waitFor(async () => expect(await states()).toEqual(becomes)); } finally { await upkeep.stop(); }
    expect(await row(waits)).toMatchObject({ document: null, may_have_started: false });
    for (const one of [queued, runs]) expect(await row(one)).toMatchObject({ result: null, may_have_started: true, destination_chat_id: "there" });
  });

  it("stays ended when a right comes back, and says why", async () => {
    const waits = await made(), runs = await made(), before = await made();
    await begins(runs);
    // The yes had gone out to the computer, which never said whether it began.
    await pool.query("UPDATE agent_handovers SET state='asking',challenge=$2,delivered_at=clock_timestamp(),answer='{\"decision\":\"yes\"}' WHERE id=$1", [before, "A".repeat(43)]);
    const role = (is: string | null) => pool.query("UPDATE users SET staff_role=$2 WHERE id=$1", [f.viewer.id, is]);
    await role(null);
    await sweep();
    await role("developer");
    await sweep();
    const refusal = { reason: "no-access", message: "The person may not run agents there." };
    expect(await read(waits)).toMatchObject({ state: "refused", refusal, mayHaveStarted: false, chat: null });
    expect(await read(before)).toMatchObject({ state: "refused", refusal, mayHaveStarted: true, chat: null });
    expect(await read(runs)).toMatchObject({ state: "failed", refusal, chat: { workspaceId: "ws", chatId: "there" }, result: null });
  });

  it("loses nothing to a pause of all connections, during which nothing new is made", async () => {
    const waits = await made(), runs = await made();
    await begins(runs);
    await pause(true);
    await sweep();
    for (const path of ["", "/computers", "/repositories"]) expect(await (path ? ask(path, { contextId, ...(path === "/repositories" && { computerId }) }) : make())).toMatchObject({ status: 503, code: "remote-access-paused" });
    expect([(await read(waits)).state, (await read(runs)).state]).toEqual(["waiting", "running"]);
    await pause(false);
    await made();
    expect([(await read(waits)).state, (await read(runs)).state]).toEqual(["waiting", "running"]);
  });

  it("gives up what runs on a computer that hasn't asked for a week, and says that it may have gone on there", async () => {
    const runs = await made();
    await begins(runs);
    const asked = (days: number) => pool.query("UPDATE agent_handover_computers SET asked_at=clock_timestamp()-make_interval(days=>$1) WHERE machine_id=$2", [days, machineId]);
    await asked(6);
    await sweep();
    expect(await read(runs)).toMatchObject({ state: "running" });
    await asked(8);
    await sweep();
    expect(await row(runs)).toMatchObject({ state: "dropped", may_have_started: true });
    expect(await read(runs)).toMatchObject({ state: "dropped", mayHaveStarted: true, chat: { workspaceId: "ws", chatId: "there" } });
  });

  it.each(endings.filter(([what]) => !["the chat", "the workspace"].includes(what)))("is never made without %s", async (_, end) => {
    await made();
    await end();
    const { status } = await make();
    expect([401, 403, 404, 409, 503]).toContain(status);
    expect((await pool.query("SELECT 1 FROM agent_handovers")).rowCount).toBe(1);
  });

  it("ends what waits with the person's Stop, not what has begun, and not with an agent's own stop", async () => {
    const waits = await made(), arrived = await made(), runs = await made();
    await arrives(arrived); await begins(runs);
    await f.cp.store.prompts!.stop(f.workspace.id, f.viewer.id, "chat", "0", undefined, "agent");
    expect((await read(waits)).state).toBe("waiting");
    await stopChat();
    expect(await read(waits)).toMatchObject({ state: "stopped", mayHaveStarted: false });
    // It may have begun there: the computer has to say.
    expect(await read(arrived)).toMatchObject({ state: "waiting", stop: "asked", mayHaveStarted: true });
    expect(await read(runs)).toMatchObject({ state: "running", stop: null });
    expect((await ask(`/${runs}/stop`, {})).body).toMatchObject({ state: "running", stop: "asked", chat: { workspaceId: "ws", chatId: "there" } });
  });

  it("leaves nothing waiting that was made while the person pressed Stop", async () => {
    for (let round = 0; round < 6; round++) {
      const handoverId = id(), [{ status }] = await Promise.all([make({ handoverId }), new Promise(resolve => setTimeout(resolve, round * 4)).then(() => stopChat())]);
      if (status === 201) expect((await read(handoverId)).state).toBe("stopped");
      else expect(await row(handoverId)).toBeUndefined();
      expect((await f.worker(`execution-leases/${contextId}/retired`, { retirementId: id(), reason: "outcome", processes: 0 })).status).toBe(200);
      contextId = await turn();
      await made();
    }
  });

  it("waits half an hour, and longer only for a computer that may have begun", async () => {
    const waits = await made(), arrived = await made(), runs = await made();
    await arrives(arrived); await begins(runs);
    expect((await read(waits)).leftMs).toBeGreaterThan(29 * 60_000);
    const later = (minutes: number) => pool.query("UPDATE agent_handovers SET deadline=clock_timestamp()-make_interval(mins=>$1)", [minutes]);
    await later(1);
    expect(await read(waits)).toMatchObject({ state: "no-answer", mayHaveStarted: false, leftMs: null });
    expect(await read(arrived)).toMatchObject({ state: "waiting", mayHaveStarted: true, leftMs: 0 });
    await sweep();
    expect((await row(arrived)).document).toBeNull();
    await later(24 * 60 + 1);
    expect(await read(arrived)).toMatchObject({ state: "no-answer", mayHaveStarted: true });
    expect(await read(runs)).toMatchObject({ state: "running" });
  });

  it("keeps a result for a day and the rest for thirty, also with the switch off", async () => {
    const handoverId = await made();
    await begins(handoverId); await ends(handoverId);
    expect(await read(handoverId)).toMatchObject({ state: "done", result: { text: "Nothing got slower", cut: false }, chat: { workspaceId: "ws", chatId: "there" } });
    expect(JSON.stringify(await row(handoverId))).not.toContain("slower");
    const ended = async (hours: number) => {
      await pool.query("UPDATE agent_handovers SET ended_at=clock_timestamp()-make_interval(hours=>$1)", [hours]);
      await purgeRemoved(pool, false);
      return row(handoverId);
    };
    expect((await ended(23)).result).not.toBeNull();
    expect((await ended(25)).result).toBeNull();
    expect(await read(handoverId)).toMatchObject({ state: "done", result: null });
    expect(await ended(29 * 24)).toBeDefined();
    expect(await ended(31 * 24)).toBeUndefined();
  });

  it("holds 32 open pieces for one person at most", async () => {
    await pool.query(`INSERT INTO agent_handovers(id,user_id,workspace_id,chat_id,machine_id,input_sha256,deadline) SELECT gen_random_uuid(),$1,$2,'chat',$3,sha256('x'),clock_timestamp()+interval '1 minute' FROM generate_series(1,31)`,
      [f.viewer.id, f.workspace.id, machineId]);
    const last = await made();
    expect(await make()).toMatchObject({ status: 429, code: "handovers_limited" });
    expect((await make({ handoverId: last })).status).toBe(200);
    await ask(`/${last}/stop`, {});
    const both = await Promise.all([make(), make()]);
    expect(both.map(({ status }) => status).sort()).toEqual([201, 429]);
  });

  it("answers a chat that waits as soon as something changes, and misses nothing in between", async () => {
    const handoverId = await made(), { revision } = await read(handoverId), started = performance.now();
    const waiting = read(handoverId, { after: revision, waitMs: 20_000 });
    await new Promise(resolve => setTimeout(resolve, 100));
    await begins(handoverId);
    expect(await waiting).toMatchObject({ state: "running" });
    expect(performance.now() - started).toBeLessThan(10_000);
    expect(await read(handoverId, { after: revision, waitMs: 20_000 })).toMatchObject({ state: "running" });
    const now = await read(handoverId);
    expect(await read(handoverId, { after: now.revision, waitMs: 50 })).toEqual(now);
  });

  it("isn't there with the switch off, which ends what was under way", async () => {
    const waits = await made(), runs = await made();
    await begins(runs);
    await purgeRemoved(pool, true);
    expect((await row(waits)).state).toBe("waiting");
    await purgeRemoved(pool, false);
    expect([await row(waits), await row(runs)]).toMatchObject([{ state: "dropped", document: null, may_have_started: false }, { state: "dropped", may_have_started: true }]);
    expect(HANDOVERS_ENDED).toContain("dropped");
    await f.close();
    f = await executionFixture(pool);
    expect(f.cp.workers.agentHandovers).toBeUndefined();
    expect((await f.worker("agent-handovers/computers", { chatId: "chat", contextId: id() })).status).toBe(404);
  });
});

(process.env.TEST_DATABASE_URL ? describe : describe.skip)("work that an agent in a Personal workspace hands to a computer", () => {
  let pool: pg.Pool, f: ExecutionFixture, computerId: string, answered: { userMessageId: string; dispatchId: string };
  beforeAll(() => { pool = connect(); });
  afterAll(() => pool.end());
  afterEach(async () => { await f?.close(); vi.unstubAllGlobals(); });
  beforeEach(async () => {
    f = await executionFixture(pool, { personal: true, agentHandovers: true });
    await f.login();
    expect((await f.hello()).status).toBe(200);
    const { rows: [changed] } = await pool.query("UPDATE users SET staff_role='developer' WHERE id=$1 RETURNING auth_revision", [f.creator.id]);
    f.creator.accountRevision = Number(changed.auth_revision);
    ({ computerId } = await addComputer(pool, f.creator.id));
    answered = await begin();
  });
  const begin = async () => {
    const { userMessageId } = await sendOnly();
    const { prompts: [offered] } = await (await f.worker("prompts/pull", { waitMs: 0, held: [] })).json();
    expect((await f.worker("prompts/ack", { userMessageId, deliveryId: offered.deliveryId })).status).toBe(200);
    const dispatchId = id();
    expect((await f.worker("prompts/begin", { userMessageId, deliveryId: offered.deliveryId, dispatchId })).status).toBe(200);
    return { userMessageId, dispatchId };
  };
  const sendOnly = async (chatId = "chat") => {
    const input = f.prompt(id(), { chatId });
    expect((await f.send(input)).status).toBe(201);
    return input;
  };
  const ask = async (path: string, body: Record<string, unknown>) => {
    const response = await f.worker(`agent-handovers${path}`, { chatId: "chat", ...body });
    return { status: response.status, body: await response.json() };
  };
  const make = (change: Record<string, unknown> = {}) => ask("", { handoverId: id(), computerId, to: NEW_CHAT, text: TEXT, ...change });

  it("is its owner's, begins only while their message is being answered, and stays the chat's", async () => {
    expect((await ask("/computers", {})).body.computers).toMatchObject([{ computerId, state: "ready" }]);
    const { status, body: { handoverId } } = await make();
    expect(status).toBe(201);
    const { rows: [row] } = await pool.query("SELECT * FROM agent_handovers WHERE id=$1", [handoverId]);
    expect(openHandover(row.document, AgentHandoverSchema, { kind: "document", id: handoverId, userId: f.creator.id }, f.keys))
      .toMatchObject({ startedBy: { accountId: f.creator.id }, from: { chat: { at: "cloud", workspaceId: f.workspace.id, chatId: "chat" }, depth: 0, mode: "full" }, handOns: 1 });
    await sendOnly("waits");
    for (const chatId of ["other", "waits"]) {
      expect((await make({ chatId })).status).toBe(409);
      expect((await ask("/computers", { chatId })).status).toBe(409);
    }
    expect((await make({ contextId: id() })).status).toBe(409);

    expect((await f.worker("prompts/outcome", { ...answered, state: "completed" })).status).toBe(200);
    expect((await make()).status).toBe(409);
    await sendOnly();
    expect((await make()).status).toBe(409);
    expect((await ask(`/${handoverId}/read`, {})).body).toMatchObject({ state: "waiting" });
    expect((await ask(`/${handoverId}/stop`, {})).body).toMatchObject({ state: "stopped" });
  });

  it("tells the worker in its configuration whether the owner has a computer, and an older worker nothing", async () => {
    const configured = async (path = "config", features = `${f.features},agent-handovers-v1`) => {
      const response = path === "hello" ? await f.hello(features) : await f.worker(path, undefined, { method: "GET", features });
      expect(response.status).toBe(200);
      return (await response.json()).config.agentHandovers;
    };
    expect([await configured(), await configured("hello"), await configured("config", f.features)]).toEqual([1, 1, undefined]);
    const change = async (sql: string, value: unknown, offered: 1 | undefined) => {
      await pool.query(sql, [value]);
      expect(await configured()).toBe(offered);
    };
    await change("UPDATE users SET staff_role=NULL WHERE id=$1", f.creator.id, undefined);
    await change("UPDATE users SET staff_role='developer' WHERE id=$1", f.creator.id, 1);
    await change("UPDATE remote_machines SET released_at=clock_timestamp(),name=NULL WHERE host_id=$1", computerId, undefined);
    await addComputer(pool, f.creator.id);
    expect(await configured()).toBe(1);
    await change("DELETE FROM remote_machine_people WHERE user_id=$1", f.creator.id, undefined);
  });

  it("has every computer of its owner, whichever organization's it is: nobody else reads there", async () => {
    const office = await addOrganizationComputer(pool, f.creator.id, "Office");
    expect((await ask("/computers", {})).body.computers.map(({ name }: { name: string }) => name)).toEqual(["Office", "Studio"]);
    expect((await make({ computerId: office })).status).toBe(201);
  });

  it("isn't for a Bot, whose turns look the same", async () => {
    expect(await f.cp.workers.agentHandovers!.offered(f.workspace.id)).toBe(true);
    expect((await ask("/computers", {})).status).toBe(200);
    await pool.query("UPDATE cloud_v2_workspaces SET bot_parent=$2 WHERE id=$1", [f.workspace.id, { id: id(), chatId: id(), agent: "claude", fast: false }]);
    expect((await ask("/computers", {})).status).toBe(409);
    expect((await ask("/repositories", { computerId })).status).toBe(409);
    expect(await f.cp.workers.agentHandovers!.offered(f.workspace.id)).toBe(false);
    expect((await make()).status).toBe(409);
    expect((await pool.query("SELECT 1 FROM agent_handovers UNION ALL SELECT 1 FROM agent_handover_lookups")).rowCount).toBe(0);
  });

  it("ends with the owner's Stop, and with their Cloud access", async () => {
    const waits = (await make()).body.handoverId;
    const stop = await f.call(`/v1/cloud-v2/workspaces/${f.workspace.id}/prompts/stop`, "POST", { chatId: "chat", throughEpoch: "0" });
    expect(stop.status).toBe(200);
    expect((await make()).status).toBe(409);
    expect((await ask(`/${waits}/read`, {})).body).toMatchObject({ state: "stopped" });
    await f.worker("prompts/outcome", { ...answered, state: "cancelled" });
    await begin();
    const again = (await make()).body.handoverId;
    await pool.query("UPDATE users SET auth_status='suspended' WHERE id=$1", [f.creator.id]);
    await f.cp.workers.agentHandovers!.sweep();
    expect((await pool.query("SELECT state,document FROM agent_handovers WHERE id=$1", [again])).rows).toEqual([{ state: "dropped", document: null }]);
  });
});
