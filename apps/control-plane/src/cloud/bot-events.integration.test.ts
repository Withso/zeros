import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { executionFixture, type ExecutionFixture } from "./execution/test-fixture.js";
import { CloudProjects } from "./projects.js";
import { CloudRepositoryLevels } from "./repository-levels.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("owner activity and verified Bot results", () => {
  let f: ExecutionFixture, pool: pg.Pool, base: string, projectId: string;
  const source = { repository: "example/project", repositoryId: "42" };
  const revision = "a".repeat(40);
  const send = (text: string) => f.call(base + "/messages", "POST", { text }, f.creator, { "Idempotency-Key": randomUUID() });
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 }); });
  afterAll(() => pool.end());
  afterEach(async () => { vi.restoreAllMocks(); await f?.close(); });
  beforeEach(async () => {
    f = await executionFixture(pool, { readyCopies: true, botsEnabled: true });
    await f.login(f.creator, "cursor");
    const org = f.organizationId, owner = f.creator.id;
    await new CloudRepositoryLevels(pool).connect(org, owner, { installationId: 80, accountLogin: "example", level: "organization" });
    const project = await new CloudProjects(pool).create(org, owner, { name: "Test", level: "organization", repositories: [source] });
    projectId = project.id;
    vi.spyOn(f.cp.routes, "projectAccess").mockResolvedValue([{ ...source, baseBranch: "main", baseCommit: revision }]);
    const root = `/v1/cloud-v2/organizations/${org}/bots`;
    const { projectRevision } = await (await f.call(root + "/options?projectId=" + projectId)).json();
    const { bot } = await (await f.call(root, "POST", {
      projectId, projectRevision, name: "Scout", agent: "cursor", model: "default",
      avatar: { version: 1, type: "cog", color: "#59d2c4", shading: "plastic", glowColor: "#9fe8ff" },
    }, f.creator, { "Idempotency-Key": randomUUID() })).json();
    base = root + "/" + bot.id;
  });

  it.each([null, "support_admin"])("ends an open wait after the owner becomes %s", async role => {
    const path = base + "/events";
    const { cursor } = await (await f.call(path)).json();
    const waiting = f.call(path + "?cursor=" + cursor);
    await expect.poll(() => f.cp.routes.botEvents?.hasWaiters).toBe(true);
    await pool.query("UPDATE users SET staff_role=$1 WHERE id=$2", [role, f.creator.id]);
    f.cp.routes.botEvents!.wakeAll();
    expect((await waiting).status).toBe(404);
    expect((await send("new")).status).toBe(404);
  });

  it("signals a committed change without returning private content or waking on subscribe", async () => {
    const path = base + "/events";
    const first = await f.call(path);
    expect(first.status).toBe(200);
    const { cursor } = await first.json();
    expect(cursor).toMatch(/^[a-f0-9]{64}$/);
    expect((await f.call(path, "GET", undefined, f.admin)).status).toBe(404);
    expect((await pool.query("SELECT id FROM cloud_v2_workspaces WHERE project_id=$1", [projectId])).rowCount).toBe(0);
    const waiting = f.call(path + "?cursor=" + cursor);
    await expect.poll(() => f.cp.routes.botEvents?.hasWaiters).toBe(true);
    expect((await send("private message")).status).toBe(202);
    const hint = await (await waiting).json();
    expect(hint).toEqual({ cursor: expect.any(String) });
    expect(hint.cursor).not.toBe(cursor);
    expect(f.cp.routes.botEvents?.hasWaiters).toBe(false);
  });

  it.each([false, true])("keeps complete message pairs within the desktop byte budget after JSON escaping (retries %s)", async retries => {
    expect((await send("Start")).status).toBe(202);
    await pool.query(`INSERT INTO cloud_v2_bot_turns
      (bot_id,ordinal,request_id,id,workspace_id,chat_id,profile_revision,message,delivery_id,reply,replied_at)
      SELECT t.bot_id,n,n::text,gen_random_uuid(),t.workspace_id,t.chat_id,1,repeat(chr(31),32768),
        gen_random_uuid(),repeat(chr(31),32768),now()
      FROM cloud_v2_bot_turns t CROSS JOIN generate_series(2,18) n WHERE t.ordinal=1`);
    if (retries) {
      // Every other question failed once. Only its linked retry delivered the large answer.
      await pool.query(`UPDATE cloud_v2_bot_turns SET reply=NULL,delivery_id=NULL,replied_at=NULL
        WHERE ordinal BETWEEN 2 AND 17 AND ordinal%2=0`);
      await pool.query(`UPDATE cloud_v2_bot_turns t SET request_id='retry/'||prior.id
        FROM cloud_v2_bot_turns prior WHERE prior.bot_id=t.bot_id AND prior.ordinal=t.ordinal-1
        AND t.ordinal BETWEEN 3 AND 17 AND t.ordinal%2=1`);
    }
    const seen = new Set<string>();
    let after = 0, count = 0;
    for (;;) {
      const result = await f.call(base + "/messages?after=" + after);
      const body = await result.text();
      expect(Buffer.byteLength(body)).toBeLessThan(2 * 1024 * 1024);
      const page = JSON.parse(body);
      expect(page.messages.at(-1).role).toBe("bot");
      for (const message of page.messages) seen.add(message.id);
      count += page.messages.length;
      if (page.nextAfter === null) break;
      expect(page.nextAfter).toBeGreaterThan(after);
      after = page.nextAfter;
    }
    expect(count).toBe(retries ? 19 : 35);
    expect(seen.size).toBe(count);
  });

  it("publishes only verified project commits and owner-linked sessions and rechecks them on open", async () => {
    const sessionId = randomUUID();
    await pool.query("UPDATE cloud_v2_workspaces SET project_id=$2 WHERE id=$1", [f.workspace.id, projectId]);
    await f.cp.store.prompts.enqueue(f.workspace.id, f.creator.id, { ...f.prompt(), chatId: sessionId }, f.creator,
      { sessionName: "Review" });
    expect((await send("Can you link session " + sessionId + "?")).status).toBe(202);
    const { id } = (await pool.query("SELECT id FROM cloud_v2_workspaces WHERE project_id=$1 AND bot_parent IS NOT NULL", [projectId])).rows[0];
    const token = await f.cp.store.rotateWorkerToken(id), boot = randomUUID();
    const features = f.features + ",bot-parent-v1,agent-interactions-v1";
    const worker = (endpoint: string, data: unknown) => f.worker(endpoint, data, { token, boot, features });
    expect((await worker("hello", { protocol: 2, runtimeSha256: "b".repeat(64), bootId: boot })).status).toBe(200);
    const [{ deliveryId, payload: { userMessageId, chatId } }] = (await (await worker("prompts/pull", { waitMs: 0 })).json()).prompts;
    const delivery = { deliveryId, userMessageId };
    expect((await worker("prompts/ack", delivery)).status).toBe(200);
    expect((await worker("prompts/begin", { ...delivery, dispatchId: randomUUID() })).status).toBe(200);
    const commit = { kind: "git", repository: source.repository, revision };
    const session = { kind: "session", chatId: sessionId };
    const answer = (results: unknown[]) => worker("bot-reply", { ...delivery, chatId, text: "Checked.", results });
    expect((await answer([{ ...session, chatId: randomUUID() }])).ok).toBe(false);
    expect((await answer([{ ...commit, revision: "b".repeat(40) }])).ok).toBe(false);
    const key = [f.workspace.id, sessionId];
    const { row } = (await pool.query("SELECT row FROM cloud_v2_chats WHERE workspace_id=$1 AND chat_id=$2", key)).rows[0];
    const setChat = (patch: object) => pool.query("UPDATE cloud_v2_chats SET row=$3 WHERE workspace_id=$1 AND chat_id=$2",
      [...key, { ...row, ...patch }]);
    for (const patch of [{ archived: true }, { kind: "terminal" }]) {
      await setChat(patch);
      expect((await answer([session])).status).toBe(404);
    }
    await setChat({});
    expect((await answer([commit, session])).status).toBe(200);
    expect((await answer([commit, session])).status).toBe(200);
    expect((await answer([session])).status).toBe(409);
    const { messages } = await (await f.call(base + "/messages")).json();
    const [git, link] = messages.at(-1).results;
    expect(link).toEqual({ kind: "session", id: expect.any(String), title: "Review", repository: source.repository });
    const open = (resultId: string, actor = f.creator) => f.call(base + "/results/" + resultId, "GET", undefined, actor);
    expect(await (await open(git.id)).json()).toEqual({ kind: "git", url: "https://github.com/example/project/commit/" + revision });
    expect(await (await open(link.id)).json()).toEqual({ kind: "session", workspaceId: f.workspace.id, chatId: sessionId });
    expect((await open(git.id, f.viewer)).status).toBe(404);
    for (const patch of [{ archived: true }, { kind: "terminal" }]) {
      await setChat(patch);
      expect((await open(link.id)).status).toBe(404);
    }
    await setChat({});
    await pool.query("UPDATE cloud_v2_chats SET deleted_at=now() WHERE workspace_id=$1 AND chat_id=$2", key);
    expect((await open(link.id)).status).toBe(404);
  });
});
