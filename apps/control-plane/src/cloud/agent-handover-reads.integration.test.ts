import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthedUser } from "../auth.js";
import { executionFixture, type ExecutionFixture } from "./execution/test-fixture.js";

const url = process.env.TEST_DATABASE_URL, MAC = randomUUID(), ROOT = "/v1/cloud-v2/agent-handovers";

describe.skipIf(!url)("what the app reads for an agent that hands work to Cloud", () => {
  let pool: pg.Pool, f: ExecutionFixture;
  beforeAll(() => { pool = new pg.Pool({ connectionString: url, max: 12 }); });
  afterAll(() => pool.end());
  beforeEach(async () => {
    f = await executionFixture(pool, { agentHandovers: true, readyCopies: true });
    for (const person of [f.creator, f.viewer, f.outsider]) await role(person, "developer");
  });
  afterEach(async () => { await f.close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  const role = async (person: AuthedUser, staff: string | null) => { person.accountRevision = Number((await pool.query("UPDATE users SET staff_role=$2 WHERE id=$1 RETURNING auth_revision", [person.id, staff])).rows[0].auth_revision); };
  const get = async (path: string, user = f.creator) => { const reply = await f.call(ROOT + path, "GET", undefined, user); return [reply.status, await reply.json()] as [number, any]; };
  /** Work in the fixture's workspace, begun. Its number is the chat's. */
  const begun = async () => {
    const handoverId = randomUUID(), chat = { at: "computer", computerId: MAC, workspaceId: "ws_lead", chatId: "lead" };
    const handover = { version: 1, handoverId, sentBy: "agent", startedBy: { accountId: f.creator.id, name: null, chat }, from: { chat, title: null, depth: 0, mode: "ask" }, handOns: 1, personAt: Date.now() - 60_000,
      to: { kind: "new-chat", at: { at: "cloud" }, projectId: `${f.organizationId}/x/y`, workspace: { kind: "existing", workspaceId: f.workspace.id }, provider: "claude", model: null, effort: null, name: null, mode: "ask" }, text: "Run the benchmarks" };
    expect((await f.call(ROOT, "POST", { handover, agreed: true })).status).toBe(200);
    return handoverId;
  };
  const at = (chatId: string, rest = "", workspaceId = f.workspace.id) => `/chats/${workspaceId}/${chatId}${rest}`;
  const becomes = (id: string, state: string) => pool.query("UPDATE cloud_v2_prompt_outbox SET state=$2,terminal_at=clock_timestamp() WHERE user_message_id=$1", [id, state]);
  const missing = [404, { error: expect.objectContaining({ code: "not_found" }) }];

  describe("what became of it", () => {
    it("says how the chat stands, and answers a held question as soon as that changes", async () => {
      const id = await begun();
      expect(await get(at(id))).toEqual([200, { state: "working", revision: expect.any(String), endedAt: null }]);
      // It already stands otherwise: no wait.
      expect((await get(at(id, "?known=idle")))[1].state).toBe("working");
      const reads = vi.spyOn(f.cp.store.api, "activity"), from = performance.now(), held = get(at(id, "?known=working"));
      await new Promise(resolve => setTimeout(resolve, 700));
      expect(reads).toHaveBeenCalledTimes(1);
      await becomes(id, "completed");
      expect(await held).toEqual([200, { state: "idle", revision: expect.any(String), endedAt: expect.any(Number) }]);
      expect(performance.now() - from).toBeLessThan(5_000);
      expect(reads).toHaveBeenCalledTimes(2);
    });

    /** Work that this chat handed on to a computer of its person. */
    const handedOn = async (chatId: string, state = "running") => {
      const machine = randomUUID(), id = randomUUID();
      await pool.query("INSERT INTO remote_machines(id,owner_user_id,host_id,profile_id,host_key,name,offline_history) VALUES($1,$2,$3,$4,$5,'Studio','allowed')",
        [machine, f.creator.id, randomUUID(), randomUUID(), "A".repeat(43)]);
      await pool.query("INSERT INTO remote_machine_people(machine_id,user_id) VALUES($1,$2)", [machine, f.creator.id]);
      await pool.query("INSERT INTO agent_handover_computers(machine_id,takes) VALUES($1,true)", [machine]);
      await pool.query(`INSERT INTO agent_handovers(id,user_id,workspace_id,chat_id,machine_id,input_sha256,state,deadline,destination_workspace_id,destination_chat_id,returns)
        VALUES($1,$2,$3,$4,$5,sha256('x'),$6,clock_timestamp()+interval '30 minutes','ws','there',true)`, [id, f.creator.id, f.workspace.id, chatId, machine, state]);
      return { id, machine };
    };
    const stands = async (id: string) => { const [status, { state, endedAt }] = await get(at(id)); expect(status).toBe(200); return [state, endedAt]; };

    it("works until no result of what it handed on can start another turn in it", async () => {
      const id = await begun();
      await becomes(id, "completed");
      expect(await stands(id)).toEqual(["idle", expect.any(Number)]);
      const work = await handedOn(id), undone = async (change: string, back: string, value: string) => {
        expect(await stands(id)).toEqual(["working", null]);
        await pool.query(change, [value]);
        expect([change, await stands(id)]).toEqual([change, ["idle", expect.any(Number)]]);
        await pool.query(back, [value]);
      };
      const asked = (since: string) => `UPDATE agent_handover_computers SET asked_at=clock_timestamp()-interval '${since}' WHERE machine_id=$1`;
      await undone(asked("24 hours 1 second"), asked("23 hours"), work.machine);
      const chat = (what: string) => `UPDATE cloud_v2_prompt_chats SET ${what} WHERE chat_id=$1`;
      await undone(chat("stopped_by_person=true"), chat("stopped_by_person=false"), id);
      await undone(chat("agent_hand_ons=500"), chat("agent_hand_ons=1"), id);
      await undone("UPDATE agent_handovers SET returns=false WHERE id=$1", "UPDATE agent_handovers SET returns=true WHERE id=$1", work.id);
      // Over, and its turn hasn't begun: nobody hears "idle" in between.
      await pool.query("UPDATE agent_handovers SET state='done',ended_at=clock_timestamp() WHERE id=$1", [work.id]);
      expect(await stands(id)).toEqual(["working", null]);
      const { rows: [{ ended_at }] } = await pool.query("UPDATE agent_handovers SET told_at=clock_timestamp() WHERE id=$1 RETURNING ended_at", [work.id]);
      expect(await stands(id)).toEqual(["idle", ended_at.getTime()]);
    });

    it("holds a question while such work runs, and a question to the person comes before it", async () => {
      const id = await begun(), { id: work } = await handedOn(id);
      await becomes(id, "completed");
      const held = get(at(id, "?known=working"));
      await new Promise(resolve => setTimeout(resolve, 300));
      await pool.query("UPDATE cloud_v2_prompt_outbox SET state='accepted',terminal_at=NULL,awaiting_input=true WHERE user_message_id=$1", [id]);
      expect((await held)[1]).toMatchObject({ state: "needs_answer", endedAt: null });
      await becomes(id, "failed");
      expect(await stands(id)).toEqual(["working", null]);
      await pool.query("UPDATE agent_handovers SET returns=false WHERE id=$1", [work]);
      expect(await stands(id)).toEqual(["error", expect.any(Number)]);
    });

    it("lets the agent stop a chat that only waits for such work, which then starts nothing there", async () => {
      const id = await begun(), stop = async () => (await f.call(`${ROOT}/${id}/stop`, "POST")).json();
      await becomes(id, "completed");
      expect(await stop()).toEqual({ result: "over" });
      const work = await handedOn(id);
      expect(await stop()).toEqual({ result: "ended" });
      expect((await pool.query("SELECT state,returns FROM agent_handovers WHERE id=$1", [work.id])).rows).toEqual([{ state: "running", returns: false }]);
      expect([await stands(id), await stop()]).toEqual([["idle", expect.any(Number)], { result: "over" }]);
    });

    describe("that a person is in as well", () => {
      const ends = async (id: string) => { const [, { state, stopped, endedAt }] = await get(at(id)); return [state, stopped, endedAt === null]; };
      const stop = async (id: string, by: "person" | "agent" = "person") => f.cp.store.prompts.stop(f.workspace.id, f.creator.id, id, (await pool.query("SELECT epoch FROM cloud_v2_prompt_chats WHERE chat_id=$1", [id])).rows[0].epoch, undefined, by);
      /** The person writes there themselves. */
      const writes = async (id: string) => { const prompt = f.prompt(randomUUID(), { chatId: id }); expect((await f.send(prompt)).status).toBe(201); return prompt.userMessageId; };

      it("says that a person stopped the work, and still does once they have written there", async () => {
        const id = await begun();
        expect(await ends(id)).toEqual(["working", undefined, true]);
        await stop(id);
        expect(await ends(id)).toEqual(["idle", true, false]);
        const own = await writes(id);
        expect(await ends(id)).toEqual(["working", true, true]);
        await becomes(own, "failed");
        expect(await ends(id)).toEqual(["idle", true, false]);
      });

      it("says so also when the work only waited for what it had handed on", async () => {
        const id = await begun();
        await becomes(id, "completed"); await handedOn(id);
        await stop(id);
        expect(await ends(id)).toEqual(["idle", true, false]);
      });

      it("doesn't take for the end of the work what became of the person's own turn after it", async () => {
        const id = await begun();
        await becomes(id, "completed");
        await becomes(await writes(id), "failed");
        expect(await ends(id)).toEqual(["idle", undefined, false]);
        await writes(id); await stop(id);
        expect(await ends(id)).toEqual(["idle", undefined, false]);
        const failed = await begun();
        await becomes(failed, "failed");
        await becomes(await writes(failed), "completed");
        expect(await ends(failed)).toEqual(["error", undefined, false]);
      });

      it("says nothing of its end from before its last turn was over", async () => {
        const id = await begun(), { api } = f.cp.store, activity = api.activity.bind(api);
        // It fails between the two reads that make one answer.
        vi.spyOn(api, "activity").mockImplementationOnce(async (...asked) => { await becomes(id, "failed"); return activity(...asked); });
        expect(await ends(id)).toEqual(["working", undefined, true]);
        expect(await ends(id)).toEqual(["error", undefined, false]);
      });

      it("counts a turn that a result started there as part of the work, and an agent's stop as nobody's", async () => {
        const id = await begun(), next = randomUUID();
        await becomes(id, "completed");
        await writes(id).then(own => pool.query("UPDATE cloud_v2_prompt_outbox SET user_message_id=$2::text,sender_credential_kind='agent_result',sender_credential_id=$2::uuid,state='interrupted',terminal_at=clock_timestamp() WHERE user_message_id=$1", [own, next]));
        expect(await ends(id)).toEqual(["error", undefined, false]);
        const other = await begun();
        await stop(other, "agent");
        expect(await ends(other)).toEqual(["idle", undefined, false]);
      });
    });

    it("wakes no machine that sleeps", async () => {
      const id = await begun();
      await becomes(id, "completed"); await handedOn(id);
      await pool.query("UPDATE cloud_v2_workspaces SET state='stopped' WHERE id=$1", [f.workspace.id]);
      const { rows: before } = await pool.query("SELECT state,active_at,updated_at,machine_person_activity_at FROM cloud_v2_workspaces WHERE id=$1", [f.workspace.id]);
      expect([await stands(id), (await get(at(id, "/messages")))[0]]).toEqual([["working", null], 200]);
      expect((await pool.query("SELECT state,active_at,updated_at,machine_person_activity_at FROM cloud_v2_workspaces WHERE id=$1", [f.workspace.id])).rows).toEqual(before);
      expect(before[0].state).toBe("stopped");
    });

    it("says so while results don't come back by themselves, in every answer", async () => {
      const id = await begun();
      await becomes(id, "completed"); await handedOn(id);
      expect([(await get(at(id)))[1].results, (await get("/places"))[1].results]).toEqual([undefined, undefined]);
      Object.assign((f.cp.routes.agentHandoverReads as unknown as { deps: object }).deps, { comeBack: false });
      expect((await get(at(id)))[1]).toMatchObject({ state: "idle", endedAt: expect.any(Number), results: false });
      expect((await get("/places"))[1]).toEqual({ organizations: expect.any(Array), results: false });
    });

    it("tells a failure from an end, and a chat put away from one at work", async () => {
      const id = await begun();
      await becomes(id, "failed");
      expect((await get(at(id)))[1].state).toBe("error");
      await pool.query("UPDATE cloud_v2_chats SET row=row||'{\"archived\":true}' WHERE chat_id=$1", [id]);
      expect((await get(at(id)))[1].state).toBe("idle");
    });

    it("ends a held question with the agent's turn", async () => {
      const id = await begun(), stop = new AbortController();
      const held = f.app.request(`${ROOT}${at(id, "?known=working")}`, { headers: { "x-test-actor": f.creator.id }, signal: stop.signal });
      let answered = false;
      void Promise.resolve(held).catch(() => {}).then(() => { answered = true; });
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(answered).toBe(false);
      const from = performance.now();
      stop.abort();
      await Promise.resolve(held).catch(() => {});
      expect(performance.now() - from).toBeLessThan(2_000);
    });

    it("gives only the words of both sides, from where the agent has read", async () => {
      const id = await begun();
      for (const [name, kind, payload] of [["a", "text", { role: "user", text: "Run the benchmarks" }], ["b", "tool", { name: "Bash", output: "SECRET OUTPUT" }], ["c", "text", { role: "agent", text: "Nothing got slower" }]] as const)
        await pool.query("INSERT INTO cloud_v2_messages(workspace_id,chat_id,msg_id,kind,payload,created_at_ms) VALUES($1,$2,$3,$4,$5,1)", [f.workspace.id, id, name, kind, JSON.stringify(payload)]);
      const [status, all] = await get(at(id, "/messages"));
      expect([status, all.data.map((row: any) => [row.id, row.content.text]), all.hasMore]).toEqual([200, [["a", "Run the benchmarks"], ["c", "Nothing got slower"]], false]);
      expect((await get(at(id, "/messages?after=a&limit=1")))[1].data.map((row: any) => row.id)).toEqual(["c"]);
    });

    it("asks each time for everything that gives the right, and says nothing without it", async () => {
      const id = await begun(), both = async () => [await get(at(id)), await get(at(id, "/messages"))];
      expect((await both()).map(([status]) => status)).toEqual([200, 200]);
      await role(f.creator, null);
      for (const [status, reply] of await both()) expect([status, Object.keys(reply), reply.error.code]).toEqual([403, ["error"], "remote_machines_not_available"]);
      await role(f.creator, "developer");
      expect((await both()).map(([status]) => status)).toEqual([200, 200]);
      await pool.query("UPDATE auth_sessions SET status='revoked',revoked_at=clock_timestamp() WHERE provider_session_id=$1", [f.creator.authentication!.sessionId]);
      for (const [status, reply] of await both()) expect([status, Object.keys(reply)]).toEqual([401, ["error"]]);
    });

    it("says nothing to a question that is held when the right ends", async () => {
      const id = await begun(), held = get(at(id, "?known=working"));
      await new Promise(resolve => setTimeout(resolve, 200));
      await pool.query("UPDATE users SET staff_role=NULL WHERE id=$1", [f.creator.id]);
      await becomes(id, "completed");
      const [status, reply] = await held;
      expect([[401, 403].includes(status), Object.keys(reply)]).toEqual([true, ["error"]]);
    });

    it("knows only chats to which this person's agents have handed work, in a workspace that is theirs", async () => {
      const id = await begun();
      await pool.query("INSERT INTO cloud_v2_chats(workspace_id,chat_id,row) VALUES($1,'mine','{\"id\":\"mine\",\"agentId\":\"claude\"}')", [f.workspace.id]);
      for (const path of [at("mine"), at("nowhere"), at(id, "", f.own.id), at(id, "", randomUUID())]) expect([path, await get(path), await get(`${path}/messages`)]).toEqual([path, missing, missing]);
      expect(await get(at(id), f.viewer)).toEqual(missing);
      // A computer of one organization asks: others may read along there.
      for (const rest of ["", "/messages"]) {
        expect((await get(`${at(id, rest)}?organization=${f.organizationId}`))[0]).toBe(200);
        expect(await get(`${at(id, rest)}?organization=${randomUUID()}`)).toEqual(missing);
        expect((await get(`${at(id, rest)}?organization=all`))[0]).toBe(400);
        // Another of the person's own computers sent nothing here.
        expect((await get(`${at(id, rest)}?computer=${MAC}`))[0]).toBe(200);
        expect(await get(`${at(id, rest)}?computer=${randomUUID()}`)).toEqual(missing);
        expect((await get(`${at(id, rest)}?computer=mine`))[0]).toBe(400);
      }
      await pool.query("UPDATE cloud_v2_workspaces SET state='deleted' WHERE id=$1", [f.workspace.id]);
      expect(await get(at(id))).toEqual(missing);
    });
  });

  describe("where work can go", () => {
    const project = async (org: string, name: string, owner: AuthedUser | null = null, repository = `example/${name.toLowerCase()}`) => {
      const id = randomUUID();
      await pool.query("INSERT INTO cloud_projects(id,org_id,name,level,owner_user_id,created_by) VALUES($1,$2,$3,$4,$5,$5)", [id, org, name, owner ? "personal" : "organization", owner?.id ?? null]);
      await pool.query("INSERT INTO cloud_project_repositories(project_id,position,repository,repository_id) VALUES($1,0,$2,$3)", [id, repository, String(Math.floor(Math.random() * 1e9))]);
      return id;
    };
    const organization = async (name: string, cloud = true) => {
      const id = randomUUID();
      await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed) VALUES($1,$2,$3,$4,false,$5)", [id, `org-${id}`, name, f.creator.id, cloud]);
      await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner')", [id, f.creator.id]);
      return id;
    };

    it("names the projects and sign-ins of each organization where this person may start work in Cloud", async () => {
      const other = await organization("Acme"), without = await organization("Without Cloud", false);
      const web = await project(f.organizationId, "Web"), api = await project(other, "Api"), hidden = await project(without, "Hidden");
      const mine = await project(f.organizationId, "Mine", f.creator), theirs = await project(f.organizationId, "Theirs", f.viewer);
      await pool.query("UPDATE organizations SET cloud_personal_projects_allowed=true WHERE id=$1", [f.organizationId]);
      await f.login();
      const [status, reply] = await get("/places"), here = { projectId: `${f.organizationId}/${web}`, name: "Web", always: false };
      expect(status).toBe(200);
      expect(reply).toEqual({ organizations: [
        { id: other, name: "Acme", personal: false, agents: [], projects: [{ projectId: `${other}/${api}`, name: "Api", always: false }] },
        { id: f.organizationId, name: "Fixture", personal: false, agents: ["claude"], projects: [{ projectId: `${f.organizationId}/${mine}`, name: "Mine", always: false }, here] },
      ] });
      expect(JSON.stringify(reply)).not.toMatch(new RegExp([hidden, theirs].join("|")));
      // Personal projects off again: not in the list, and refused before the person is asked.
      await pool.query("UPDATE organizations SET cloud_personal_projects_allowed=false WHERE id=$1", [f.organizationId]);
      expect((await get("/places"))[1].organizations[1].projects).toEqual([here]);
      const chat = { at: "computer", computerId: MAC, workspaceId: "ws_lead", chatId: "lead" };
      const handover = { version: 1, handoverId: randomUUID(), sentBy: "agent", startedBy: { accountId: f.creator.id, name: null, chat }, from: { chat, title: null, depth: 0, mode: "ask" }, handOns: 1, personAt: Date.now(),
        to: { kind: "new-chat", at: { at: "cloud" }, projectId: `${f.organizationId}/${mine}`, workspace: { kind: "new", name: null, baseBranch: null }, provider: "claude", model: null, effort: null, name: null, mode: "ask" }, text: "Go" };
      const tried = await f.call(ROOT, "POST", { handover, agreed: false });
      expect([tried.status, (await tried.json()).error.code]).toEqual([409, "project_unavailable"]);
    });

    it("names only an organization's own places where its computer or workspace asks", async () => {
      const other = await organization("Acme");
      await project(f.organizationId, "Web"); await project(other, "Api");
      const [status, { organizations }] = await get(`/places?organization=${other}`);
      expect([status, organizations.map((row: any) => row.id)]).toEqual([200, [other]]);
      expect((await get(`/places?organization=${randomUUID()}`))[1]).toEqual({ organizations: [] });
      expect((await get("/places?organization=all"))[0]).toBe(400);
    });

    it("names nothing to somebody without Pro, elsewhere or without the role, and no name in a log or an error", async () => {
      const said: unknown[] = [];
      for (const level of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, level).mockImplementation((...line) => { said.push(line); });
      await project(f.organizationId, "Quicksilver");
      expect((await get("/places", f.outsider))[1]).toEqual({ organizations: [] });
      await role(f.creator, null);
      const [status, refused] = await get("/places");
      expect([status, refused.error.code]).toEqual([403, "remote_machines_not_available"]);
      await role(f.creator, "developer");
      expect((await get("/places"))[1].organizations).toHaveLength(1);
      await pool.query("DELETE FROM account_entitlements WHERE user_id=$1", [f.creator.id]);
      await pool.query("DELETE FROM staff_pro_benefits WHERE user_id=$1", [f.creator.id]);
      f.creator.accountRevision = Number((await pool.query("SELECT auth_revision FROM users WHERE id=$1", [f.creator.id])).rows[0].auth_revision);
      expect((await get("/places"))[1]).toEqual({ organizations: [] });
      expect(JSON.stringify([said, refused])).not.toMatch(/quicksilver/i);
    });
  });
});
