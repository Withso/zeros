import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cloudAgentModels, cloudAgentPickerCatalog } from "../agent-credentials/agent-models.js";
import { CloudAgentOptionsSchema } from "./agent-options.js";
import { executionFixture, type ExecutionFixture } from "./execution/test-fixture.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("GET /v1/cloud-v2/workspaces/:id/agent-options", () => {
  let pool: pg.Pool, f: ExecutionFixture;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8, statement_timeout: 4000 }); });
  beforeEach(async () => {
    f = await executionFixture(pool, { teamOwnership: true });
    // A sleeping workspace: the read must leave it asleep.
    await pool.query("UPDATE cloud_v2_workspaces SET state='stopped' WHERE id=$1", [f.workspace.id]);
  });
  afterEach(async () => { await f?.close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  afterAll(() => pool.end());

  const read = async (user = f.creator, id = f.workspace.id) => f.call(`/v1/cloud-v2/workspaces/${id}/agent-options`, "GET", undefined, user);
  const options = async (user = f.creator) => {
    const response = await read(user);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    return CloudAgentOptionsSchema.parse(await response.json());
  };
  const machine = async () => (await pool.query(`SELECT state,stop_generation,worker_boot_id,access_epoch,login_revision,
    (SELECT count(*) FROM cloud_v2_prompt_outbox WHERE workspace_id=$1)::int AS prompts FROM cloud_v2_workspaces WHERE id=$1`, [f.workspace.id])).rows[0];
  const select = async (provider: "claude" | "codex" | "cursor", models: string[], allModels = false, userId = f.creator.id) => {
    const row = (await pool.query<{ credential_id: string; credential_revision: string; revision: string }>(
      "SELECT credential_id,credential_revision::text,revision::text FROM cloud_agent_organization_connections WHERE org_id=$1 AND owner_user_id=$2 AND provider=$3",
      [f.organizationId, userId, provider])).rows[0]!;
    await f.vault.setOrganizationConnection(userId, f.organizationId, provider, { expectedRevision: Number(row.revision),
      credentialId: row.credential_id, credentialRevision: Number(row.credential_revision), models, allModels, consent: "zeros-managed" });
  };
  const curated = (agent: string) => cloudAgentPickerCatalog().find(family => family.agent === agent)!.models
    .filter(model => !model.liveRequired && !model.newRuntime).map(model => model.id);

  it("gives the creator of a creator-only workspace its own logins and the curated rows, without waking it", async () => {
    await f.login(f.creator, "claude");
    const before = await machine();
    const document = await options();
    expect(document.workspaceId).toBe(f.workspace.id);
    expect(document.agents.find(row => row.id === "claude")).toMatchObject({ available: true, defaultModel: "claude-opus-5-5[1m]" });
    expect(document.agents.find(row => row.id === "claude")!.models.map(model => model.id)).toEqual(curated("claude"));
    expect(document.agents.filter(row => row.available).map(row => row.id)).toEqual(["claude"]);
    expect(await machine()).toEqual(before);
    expect(JSON.stringify(document)).not.toContain("synthetic-");
  });

  it("reports Fast only to opted-in readers, within the Creator's models and without waking the workspace", async () => {
    await f.login(f.creator, "claude"); await f.activate();
    await select("claude", ["claude-opus-5-5[1m]", "claude-haiku-4-5"]);
    const before = await machine(), legacy = await options(f.viewer);
    const readWith = async (features: string) => CloudAgentOptionsSchema.parse(await (await f.call(
      `/v1/cloud-v2/workspaces/${f.workspace.id}/agent-options`, "GET", undefined, f.viewer,
      { "X-Zeros-Client-Features": features })).json());
    expect(await readWith("prompt-speed-v10")).toEqual(legacy);
    const current = await readWith("workspace-title-code-points, prompt-speed-v1");
    expect(current.agents.find(row => row.id === "claude")!.models).toMatchObject([
      { id: "claude-opus-5-5[1m]", supportsFast: true }, { id: "claude-haiku-4-5", supportsFast: false },
    ]);
    expect(JSON.stringify(legacy)).not.toContain("supportsFast");
    expect(await machine()).toEqual(before);
  });

  it("answers anyone else as an unknown workspace", async () => {
    await f.login(f.creator, "claude");
    for (const user of [f.viewer, f.outsider]) expect((await read(user)).status).toBe(404);
    expect((await read(f.creator, "not-a-uuid")).status).toBe(404);
    expect((await read(f.creator, "99999999-9999-4999-8999-999999999999")).status).toBe(404);
  });

  it("gives a member of an activated workspace the current Creator's selected models, without waking it", async () => {
    await f.login(f.creator, "claude"); await f.login(f.viewer, "codex"); await f.activate();
    const selected = ["claude-sonnet-5-5[1m]", "claude-haiku-4-5"];
    await select("claude", selected);
    const before = await machine();
    const document = await options(f.viewer);
    expect(document.agents.find(row => row.id === "claude")).toMatchObject({ available: true, defaultModel: "claude-sonnet-5-5[1m]",
      models: [{ id: "claude-sonnet-5-5[1m]" }, { id: "claude-haiku-4-5" }] });
    // The member's own Codex login does not run this workspace's turns.
    expect(document.agents.find(row => row.id === "codex")).toMatchObject({ available: false, models: [] });
    expect(await machine()).toEqual(before);
    // Refused as a send from them is.
    const refused = await read(f.outsider), send = await f.send(f.prompt(), f.outsider);
    expect([refused.status, (await refused.json()).error?.code]).toEqual([send.status, (await send.json()).error?.code]);
    expect(refused.status).toBeGreaterThanOrEqual(400);
  });

  it.each([false, true])("leaves out an expired Cursor key (activated: %s)", async activated => {
    await f.login(f.creator, "cursor");
    if (activated) await f.activate();
    const user = activated ? f.viewer : f.creator;
    const cursor = async () => (await options(user)).agents.find(row => row.id === "cursor")!;
    expect((await cursor()).available).toBe(true);
    const expire = (at: string) => pool.query(`UPDATE cloud_agent_credential_versions v SET material_expires_at=${at}
      FROM cloud_agent_credentials k WHERE v.credential_id=k.id AND k.owner_user_id=$1 AND k.kind='cursor-api-key'`, [f.creator.id]);
    await expire("now() - interval '1 minute'");
    expect(await cursor()).toMatchObject({ available: false, models: [] });
    await expire("now() + interval '1 day'");
    expect((await cursor()).available).toBe(true);
  });

  it("refuses a member removed while the options are read", async () => {
    await f.login(f.creator, "claude"); await f.activate();
    const presentation = f.cp.execution.deps.logins.presentation.bind(f.cp.execution.deps.logins);
    vi.spyOn(f.cp.execution.deps.logins, "presentation").mockImplementationOnce(async (...args) => {
      // Commits outside the read's snapshot, after its access check.
      await pool.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [f.organizationId, f.viewer.id]);
      return presentation(...args);
    });
    const refused = await read(f.viewer), send = await f.send(f.prompt(), f.viewer);
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect([refused.status, (await refused.json()).error?.code]).toEqual([send.status, (await send.json()).error?.code]);
  });

  it("refuses the creator of a workspace deleted while the options are read", async () => {
    await f.login(f.creator, "claude");
    const active = f.cp.execution.active.bind(f.cp.execution);
    vi.spyOn(f.cp.execution, "active").mockImplementationOnce(async (...args) => {
      const result = await active(...args);
      await pool.query("UPDATE cloud_v2_workspaces SET state='deleted' WHERE id=$1", [f.workspace.id]);
      return result;
    });
    expect((await read()).status).toBe(404);
  });

  it("follows an all-models selection and a disconnect", async () => {
    await f.login(f.creator, "cursor"); await f.activate();
    await select("cursor", [cloudAgentModels("cursor")[0]!], true);
    const cursor = async () => (await options(f.viewer)).agents.find(row => row.id === "cursor")!;
    expect((await cursor()).models.map(model => model.id)).toEqual(curated("cursor"));
    await pool.query("DELETE FROM cloud_agent_organization_connections WHERE org_id=$1 AND owner_user_id=$2", [f.organizationId, f.creator.id]);
    expect(await cursor()).toMatchObject({ available: false, models: [] });
  });
});
