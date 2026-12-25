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
      expect(await get(at(id))).toEqual([200, { state: "working", revision: expect.any(String) }]);
      // It already stands otherwise: no wait.
      expect((await get(at(id, "?known=idle")))[1].state).toBe("working");
      const reads = vi.spyOn(f.cp.store.api, "activity"), from = performance.now(), held = get(at(id, "?known=working"));
      await new Promise(resolve => setTimeout(resolve, 700));
      expect(reads).toHaveBeenCalledTimes(1);
      await becomes(id, "completed");
      expect(await held).toEqual([200, { state: "idle", revision: expect.any(String) }]);
      expect(performance.now() - from).toBeLessThan(5_000);
      expect(reads).toHaveBeenCalledTimes(2);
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
