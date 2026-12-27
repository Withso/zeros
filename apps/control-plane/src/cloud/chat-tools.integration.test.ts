import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { McpStore } from "../mcp/store.js";
import { teamSharingFixture, type TeamSharingFixture } from "./team-sharing/test-fixture.js";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const feature = "other, chat-tools-v1";

suite("chat tools while a cloud workspace sleeps", () => {
  let pool: pg.Pool, f: TeamSharingFixture, store: McpStore;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 4 }); });
  afterAll(() => pool.end());
  beforeEach(async () => {
    store = new McpStore(pool, { currentKeyVersion: 1, keys: { 1: randomBytes(32).toString("base64url") } },
      async () => [{ repository: "example/project", repositoryId: "42" }, { repository: "example/other", repositoryId: "43" }]);
    f = await teamSharingFixture(pool, { chatTools: store });
    await f.store.writeHistory(f.workspace.id, { chats: [{ id: "chat", title: "Closed", archived: true }] });
  });

  const read = (user = f.viewer, team = true, features = feature, chat = "chat", workspace = f.workspace.id) =>
    f.app.request(`/v1/cloud-v2/workspaces/${workspace}/chats/${chat}/tools`, { headers: {
      "x-test-actor": user.id, ...(team && { "X-Zeros-Team-Sharing": "1" }), ...(features && { "X-Zeros-Client-Features": features }),
    } });
  const save = async (name: string, owner?: string, repository: string | null = null, auth = "none", enabled = true) => {
    const id = randomUUID();
    await store.put(f.organizationId, owner ?? f.creator.id, id, { kind: "mcp", owner: owner ? "user" : "organization",
      expectedRevision: null, repository, config: { name, transport: "http", url: "https://mcp.example.test/private", auth, enabled } });
    return id;
  };

  it("uses the reader's own choices and the workspace repositories, without starting a worker or opening credentials", async () => {
    const id = await save("shared"), mine = await save("mine", f.viewer.id), theirs = await save("theirs", f.creator.id);
    const oauth = await save("signin", undefined, null, "oauth");
    await save("other", undefined, "example/other");
    await store.setUse(f.organizationId, f.viewer.id, id, { use: false });
    const decrypt = vi.spyOn(store, "secrets");
    const response = await read();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const basic = { canToggle: false, canRetry: false, observedAt: null, enabled: true };
    const body = await response.json();
    expect(body.tools).toEqual([
      { ...basic, id: mine, name: "mine", state: "unknown" },
      { ...basic, id, name: "shared", enabled: false, state: "off" },
      { ...basic, id: oauth, name: "signin", state: "needs-auth" },
    ]);
    const own = await (await read(f.creator, false)).json();
    expect(own.tools.map((t: { id: string }) => t.id)).toEqual([id, oauth, theirs]);
    expect(own.tools[0]).toMatchObject({ enabled: true, state: "unknown" });
    expect(decrypt).not.toHaveBeenCalled();
    expect((await f.store.get(f.workspace.id, f.creator.id)).state).toBe("stopped");
  });

  it.each(["legacy", "account"])("keeps a busy %s refresh unknown until the sign-in deadline", async source => {
    const id = await save("refresh", undefined, null, "oauth");
    const account = source === "account" ? randomUUID() : null;
    if (account) await pool.query(`INSERT INTO organization_mcp_accounts(id,extension_id,org_id,owner_user_id,is_default)
      VALUES($1,$2,$3,$4,true)`, [account, id, f.organizationId, f.viewer.id]);
    const table = account ? "organization_mcp_account_grants" : "organization_mcp_oauth";
    await pool.query(`INSERT INTO ${table}(extension_id,org_id,owner_user_id,binding,revision,envelope,account_id,refresh_claim,refresh_started_at)
      SELECT id,org_id,$2,oauth_binding,1,'{}',$3,$4,clock_timestamp() FROM organization_extensions WHERE id=$1`,
    [id, f.viewer.id, account, randomUUID()]);
    const tools = async () => (await (await read()).json()).tools;
    expect(await tools()).toMatchObject([{ id, state: "unknown", observedAt: null }]);
    await pool.query(`UPDATE ${table} SET refresh_started_at=clock_timestamp()-interval '61 seconds' WHERE extension_id=$1`, [id]);
    expect(await tools()).toMatchObject([{ id, state: "needs-auth" }]);
  });

  it.each([false, true])("lists the disabled personal winner without reviving a shadowed definition (both run %s)", async both => {
    store.bothRun = both;
    await save("mine", f.viewer.id);
    const off = await save("mine", f.viewer.id, "example/project", "none", false);
    expect((await (await read()).json()).tools).toEqual([
      { id: off, name: "mine", enabled: false, state: "off", observedAt: null, canToggle: false, canRetry: false },
    ]);
    expect((await (await read(f.creator, false)).json()).tools).toEqual([]);
    expect(await store.resolve(f.organizationId, f.viewer.id, "example/project", { repositoryId: "42" })).toEqual([]);
  });

  it("marks a saved check stale and never treats an old revision or an unchecked tool as a live connection", async () => {
    const id = await save("checked"), untested = await save("unchecked");
    const at = new Date("2026-01-02T03:04:05Z");
    await pool.query(`INSERT INTO organization_mcp_checks(extension_id,org_id,user_id,revision,status,tool_count,checked_at)
      VALUES($1,$2,$3,1,'connected',4,$4)`, [id, f.organizationId, f.creator.id, at]);
    expect((await (await read()).json()).tools).toMatchObject([
      { id, state: "stale", lastState: "connected", observedAt: at.getTime() }, { id: untested, state: "unknown", observedAt: null },
    ]);
    await pool.query("UPDATE organization_extensions SET revision=revision+1 WHERE id=$1", [id]);
    expect((await (await read()).json()).tools[0]).toMatchObject({ state: "unknown", observedAt: null });
  });

  it("merges the workspace repositories in checkout order and shows an organization-wide server only once", async () => {
    await save("everywhere");
    const first = await save("same", undefined, "example/project");
    await save("same", undefined, "example/other");
    await save("second", undefined, "example/other");
    await pool.query("UPDATE cloud_v2_workspaces SET checkout_path='project/repo', folder='project' WHERE id=$1", [f.workspace.id]);
    await pool.query(`INSERT INTO cloud_v2_workspace_repositories (workspace_id, position, repository, folder, branch, base_branch)
      VALUES ($1,1,'example/other','other','work','main')`, [f.workspace.id]);
    await pool.query("INSERT INTO cloud_v2_github_sources (workspace_id,source_repository,repository_id) VALUES ($1,'example/other',43)", [f.workspace.id]);
    expect((await (await read(f.creator, false)).json()).tools).toMatchObject([
      { name: "everywhere" }, { name: "same", id: first }, { name: "second" },
    ]);
  });

  it("serves a personal cloud chat with no configured tools", async () => {
    f = await teamSharingFixture(pool, { chatTools: store, personal: true });
    await f.store.writeHistory(f.workspace.id, { chats: [{ id: "chat" }] });
    expect(await (await read(f.creator, false)).json()).toEqual({ tools: [] });
  });

  it("requires exact opt-in, current access and a saved chat in this workspace", async () => {
    expect((await read(f.viewer, true, "")).status).toBe(404);
    expect((await read(f.creator, false, "chat-tools-v10")).status).toBe(404);
    expect((await read(f.outsider)).status).toBe(404);
    expect((await read(f.viewer, true, feature, "missing")).status).toBe(404);
    expect((await read(f.viewer, true, feature, "chat", f.own.id)).status).toBe(404);
    expect((await read(f.viewer)).status).toBe(200);
    await f.store.writeHistory(f.workspace.id, { chatDeletions: ["chat"] });
    expect((await read()).status).toBe(404);
  });
});
