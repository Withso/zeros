import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureUser, type AuthedUser } from "../auth.js";
import { resetMigratedTestDatabase } from "../test-database.js";
import { grantTestPro } from "../test-pro.js";
import { listSecurityEvents, getSecuritySnapshot } from "../security-events.js";
import { CloudProjects } from "./projects.js";
import { CloudV2Store, type CloudV2Workspace } from "./store.js";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
suite("committed cloud catalog changes", () => {
  let pool: pg.Pool, user: AuthedUser, org: string, workspace: CloudV2Workspace, store: CloudV2Store;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 5 }); });
  afterAll(async () => pool.end());
  beforeEach(async () => {
    await resetMigratedTestDatabase(pool);
    const id = randomUUID();
    user = await ensureUser(pool, { provider: "workos", providerSubject: `user_catalog_${id}`, email: `catalog-${id}@example.test`, displayName: "Catalog fixture" });
    await grantTestPro(pool, user.id); org = randomUUID();
    await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed) VALUES($1,$2,'Catalog',$3,false,true)", [org, `catalog-${org}`, user.id]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner')", [org, user.id]);
    store = new CloudV2Store(pool);
    workspace = await store.createWorkspace({ id: randomUUID(), organizationId: org, creatorUserId: user.id, repository: "fixture/project",
      branch: "topic", baseBranch: "main", name: "Workspace", computerBuildId: null });
  });
  const hints = async (after = 0) => (await listSecurityEvents(pool, user, after)).filter(event => event.payload.resource === "cloud_workspace");

  async function project() {
    const id = randomUUID();
    await pool.query("INSERT INTO cloud_projects(id,org_id,name,level) VALUES($1,$2,'Catalog project','organization')", [id, org]);
    return id;
  }

  async function multipleRepositories() {
    const projectId = await project(), build = randomUUID();
    const repositories = ["first", "second"].map((folder, i) => ({
      repository: `fixture/${folder}`, repositoryId: String(81 + i), folder, branch: "topic", baseBranch: "main", baseCommit: "a".repeat(40),
    }));
    for (const [i, repo] of repositories.entries()) await pool.query(
      "INSERT INTO cloud_project_repositories(project_id,position,repository,repository_id) VALUES($1,$2,$3,$4)",
      [projectId, i, repo.repository, repo.repositoryId]);
    await pool.query(`INSERT INTO cloud_v2_computer_builds(id,org_id,version,recipe,state,created_by,source_policy_version,source_targets,base_only)
      VALUES($1,$2,1,'{"repositories":[]}','queued',$3,2,'[]',true)`, [build, org, user.id]);
    return store.createWorkspace({ id: randomUUID(), organizationId: org, creatorUserId: user.id, name: "Project workspace",
      projectId, repository: repositories[0]!.repository, repositories, branch: "topic", baseBranch: "main",
      folder: "project", checkoutFolder: "project/first", computerBuildId: build });
  }

  const cursor = async () => (await getSecuritySnapshot(pool, user)).cursor;
  const targets = async (after: number) => (await hints(after)).map(event => event.payload.workspaceId as string).sort();

  it.each([0, 1, 17])("renames a project with %i attached workspaces", async count => {
    const id = await project(), ids: string[] = [];
    for (let i = 0; i < count; i++) {
      const w = await store.createWorkspace({ id: randomUUID(), organizationId: org, creatorUserId: user.id, name: "Attached",
        repository: "fixture/project", branch: "topic", baseBranch: "main", computerBuildId: null });
      await pool.query("UPDATE cloud_v2_workspaces SET project_id=$2 WHERE id=$1", [w.id, id]);
      ids.push(w.id);
    }
    const from = await cursor();
    await pool.query("UPDATE cloud_projects SET name=name WHERE id=$1", [id]);
    expect(await targets(from)).toEqual([]);
    await pool.query("UPDATE cloud_projects SET name='Renamed' WHERE id=$1", [id]);
    expect(await targets(from)).toEqual(ids.sort());
  });

  it.each([true, false])("covers project deletion with explicit detach %s", async detach => {
    const id = await project();
    await pool.query("UPDATE cloud_v2_workspaces SET project_id=$2 WHERE id=$1", [workspace.id, id]);
    const from = await cursor(), tx = await pool.connect();
    try {
      await tx.query("BEGIN");
      if (detach) await tx.query("UPDATE cloud_v2_workspaces SET project_id=NULL WHERE project_id=$1", [id]);
      await tx.query("DELETE FROM cloud_projects WHERE id=$1", [id]);
      await tx.query("COMMIT");
    } finally { await tx.query("ROLLBACK"); tx.release(); }
    expect(await targets(from)).toEqual([workspace.id]);
  });

  it("allows a secondary setup report holding the workspace row to finish during project removal", async () => {
    const w = await multipleRepositories(), worker = await pool.connect(), remover = await pool.connect();
    const pid = async (client: pg.PoolClient) => (await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    try {
      const workerPid = await pid(worker), removerPid = await pid(remover);
      await worker.query("BEGIN");
      await worker.query("SELECT id FROM cloud_v2_workspaces WHERE id=$1 FOR UPDATE", [w.id]);
      await remover.query("BEGIN");
      const removing = new CloudProjects(pool).remove(org, user.id, w.projectId!, remover);
      // Await immediately on either deadlock victim; the other writer must be released.
      const result = removing.then(() => null, (error: Error) => error);
      try {
        await vi.waitFor(async () => {
          expect((await pool.query("SELECT $1=ANY(pg_blocking_pids($2)) AS blocked", [workerPid, removerPid])).rows[0].blocked).toBe(true);
        }, { timeout: 3000 });
        await worker.query(`UPDATE cloud_v2_workspace_repositories SET setup_status='{"state":"succeeded"}'
          WHERE workspace_id=$1 AND position=1`, [w.id]);
        await worker.query("COMMIT");
      } finally { await worker.query("ROLLBACK"); }
      expect(await result).toBeNull();
      await remover.query("COMMIT");
      expect((await pool.query("SELECT project_id FROM cloud_v2_workspaces WHERE id=$1", [w.id])).rows[0].project_id).toBeNull();
    } finally {
      await worker.query("ROLLBACK"); await remover.query("ROLLBACK");
      worker.release(); remover.release();
    }
  });

  it.each(["rename", "detach"])("publishes 3,000 project %s hints within five seconds without accumulating workspace IDs", async operation => {
    const id = await project(), tx = await pool.connect();
    try {
      await tx.query(`INSERT INTO cloud_v2_workspaces(id,org_id,creator_user_id,project_id,name,repository,branch,base_branch,state)
        SELECT gen_random_uuid(),$1,$2,$3,'Attached','fixture/project','topic','main','running' FROM generate_series(1,3000)`, [org, user.id, id]);
      await tx.query("BEGIN");
      await tx.query("SET LOCAL statement_timeout='5s'");
      const before = (await tx.query("SELECT max(sequence) AS seq FROM security_events")).rows[0].seq;
      if (operation === "rename") await tx.query("UPDATE cloud_projects SET name='Large project' WHERE id=$1", [id]);
      else await tx.query("UPDATE cloud_v2_workspaces SET project_id=NULL WHERE project_id=$1", [id]);
      expect((await tx.query(`SELECT count(*)::int AS n, count(DISTINCT payload->>'workspaceId')::int AS targets FROM security_events
        WHERE sequence>$1 AND org_id=$2 AND payload->>'resource'='cloud_workspace'`, [before, org])).rows[0]).toEqual({ n: 3000, targets: 3000 });
      expect((await tx.query("SELECT nullif(current_setting('zeros.project_catalog_hints',true),'') IS NULL AS unused")).rows[0].unused).toBe(true);
    } finally { await tx.query("ROLLBACK"); tx.release(); }
  }, 30_000);

  it("retains the creation hint and publishes one new secondary-membership hint for a two-repository create", async () => {
    const from = await cursor(), w = await multipleRepositories();
    const changes = (await hints(from)).filter(event => event.payload.workspaceId === w.id).map(event => event.payload.change);
    expect(changes).toEqual(["created", "document"]);
  });

  it.each([
    ["branch", "branch='feature'"], ["base branch", "base_branch='next'"],
    ["checkout folder", "folder='renamed'"], ["setup", "setup_status='{\"state\":\"succeeded\"}'"],
  ])("publishes a secondary repository %s change", async (_field, assignment) => {
    const w = await multipleRepositories(), from = await cursor();
    await pool.query(`UPDATE cloud_v2_workspace_repositories SET ${assignment} WHERE workspace_id=$1 AND position=1`, [w.id]);
    expect(await targets(from)).toEqual([w.id]);
  });

  it("coalesces new-trigger hints per transaction, including savepoints, and preserves rollback and access filtering", async () => {
    const w = await multipleRepositories(), from = await cursor(), tx = await pool.connect();
    const change = "UPDATE cloud_v2_workspace_repositories SET branch=$2 WHERE workspace_id=$1 AND position=1";
    try {
      await tx.query("BEGIN"); await tx.query(change, [w.id, "discarded"]); await tx.query("ROLLBACK");
      expect(await targets(from)).toEqual([]);
      await tx.query("BEGIN");
      await tx.query("SET LOCAL ROLE zeros_app");
      await tx.query("SELECT set_config('app.system','on',true)");
      await tx.query("SAVEPOINT work"); await tx.query(change, [w.id, "discarded"]);
      await tx.query("ROLLBACK TO work"); await tx.query(change, [w.id, "updated"]);
      await tx.query(`INSERT INTO cloud_v2_workspace_repositories(workspace_id,position,repository,folder,branch,base_branch)
        VALUES($1,2,'fixture/third','third','topic','main'),($1,3,'fixture/fourth','fourth','topic','main')`, [w.id]);
      await tx.query("DELETE FROM cloud_v2_workspace_repositories WHERE workspace_id=$1 AND position=1", [w.id]);
      await tx.query("COMMIT");
      expect(await targets(from)).toEqual([w.id]);
      await pool.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [org, user.id]);
      expect(await targets(from)).toEqual([]);
    } finally { await tx.query("ROLLBACK"); tx.release(); }
  });

  it("hints both workspaces when a secondary repository moves", async () => {
    const w = await multipleRepositories();
    await pool.query("UPDATE cloud_v2_workspaces SET folder='other',checkout_path='other/first' WHERE id=$1", [workspace.id]);
    const from = await cursor();
    await pool.query("UPDATE cloud_v2_workspace_repositories SET workspace_id=$2 WHERE workspace_id=$1 AND position=1", [w.id, workspace.id]);
    expect(await targets(from)).toEqual([w.id, workspace.id].sort());
  });

  it("publishes a secondary checkout and each displayed head or pull-request change, ignoring lease-only writes", async () => {
    const w = await multipleRepositories(), from = await cursor();
    await pool.query(`INSERT INTO cloud_v2_github_workspace_repositories(workspace_id,repository_id,canonical_repository,mutation_lease)
      VALUES($1,82,'fixture/second',gen_random_uuid())`, [w.id]);
    expect(await targets(from)).toEqual([]);
    for (const assignment of ["checkout_boot_id=gen_random_uuid()", "head_sha=repeat('b',40)", "branch='feature'",
      "pr_number=7,pr_state='draft',pr_url='https://github.com/fixture/second/pull/7'", "pr_state='ready'"]) {
      const start = await cursor();
      await pool.query(`UPDATE cloud_v2_github_workspace_repositories SET ${assignment} WHERE workspace_id=$1`, [w.id]);
      expect(await targets(start), assignment).toEqual([w.id]);
    }
    for (const [sql, id] of [
      ["UPDATE cloud_projects SET updated_at=clock_timestamp() WHERE id=$1", w.projectId],
      ["UPDATE cloud_v2_workspaces SET project_id=project_id WHERE id=$1", w.id],
      ["UPDATE cloud_v2_workspace_repositories SET base_commit=repeat('b',40) WHERE workspace_id=$1", w.id],
      ["UPDATE cloud_v2_workspace_repositories SET branch=branch WHERE workspace_id=$1", w.id],
      ["UPDATE cloud_v2_github_workspace_repositories SET mutation_lease=NULL,updated_at=clock_timestamp() WHERE workspace_id=$1", w.id],
      ["UPDATE cloud_v2_github_workspace_repositories SET pr_state=pr_state WHERE workspace_id=$1", w.id],
    ]) {
      const start = await cursor();
      const plan = await pool.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, [id]);
      const triggers = plan.rows[0]["QUERY PLAN"][0].Triggers as Array<{ "Trigger Name": string; Calls: number }>;
      expect(triggers.filter(t => t["Trigger Name"].startsWith("catalog_") && t.Calls > 0)).toEqual([]);
      expect(await targets(start)).toEqual([]);
    }
  });

  it("adds zero catalog hints to an ordinary admitted, dispatched and completed turn", async () => {
    const w = await multipleRepositories(), boot = randomUUID(), token = await store.rotateWorkerToken(w.id);
    await store.acceptWorkerHello(token, boot);
    const from = await cursor(), userMessageId = randomUUID(), dispatchId = randomUUID(), chatId = "turn";
    await store.prompts.enqueue(w.id, user.id, { chatId, userMessageId, agentId: "codex", startedAt: Date.now(),
      prompt: [{ type: "text", text: "Make the change" }] });
    const deliveryId = (await store.prompts.pull(token, boot)).prompts[0]!.deliveryId;
    await store.prompts.ack(token, boot, { userMessageId, deliveryId });
    expect((await store.prompts.begin(token, boot, { userMessageId, deliveryId, dispatchId })).dispatch).toBe(true);
    await store.prompts.outcome(token, boot, { userMessageId, dispatchId, state: "accepted" });
    const checkout = mkdtempSync(join(tmpdir(), "catalog-turn-"));
    try {
      const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
        "-c", "commit.gpgsign=false", ...args], { cwd: checkout, encoding: "utf8" }).trim();
      git("init", "-q");
      writeFileSync(join(checkout, "change.txt"), "Ordinary turn output\n");
      git("add", "change.txt");
      git("commit", "-qm", "Fixture change");
      await store.writeHistory(w.id, { messages: { chatId, rows: [{ msgId: "tool-result", kind: "text", createdAt: 1,
        payload: JSON.stringify({ role: "assistant", text: `Committed ${git("rev-parse", "HEAD")}` }) }] } });
    } finally { rmSync(checkout, { recursive: true, force: true }); }
    expect((await store.prompts.outcome(token, boot, { userMessageId, dispatchId, state: "completed" })).state).toBe("completed");
    expect(await targets(from)).toEqual([]);
  });

  it("replays creation from the account stream without a pre-existing workspace subscription", async () => {
    expect(await hints()).toEqual([expect.objectContaining({ kind: "organization.data_changed", organizationId: org, workspaceId: null,
      payload: { resource: "cloud_workspace", workspaceId: workspace.id, change: "created" } })]);
  });

  it.each([
    ["title", "UPDATE cloud_v2_workspaces SET title='New title' WHERE id=$1", "document"],
    ["name", "UPDATE cloud_v2_workspaces SET name='Renamed' WHERE id=$1", "document"],
    ["state", "UPDATE cloud_v2_workspaces SET state='stopped' WHERE id=$1", "lifecycle"],
    ["route condition", "UPDATE cloud_v2_workspaces SET error_code='live_connection_unavailable' WHERE id=$1", "lifecycle"],
    ["archive", "UPDATE cloud_v2_workspaces SET archived_at=clock_timestamp() WHERE id=$1", "document"],
    ["setup", "UPDATE cloud_v2_workspaces SET setup_status='{\"state\":\"succeeded\"}' WHERE id=$1", "document"],
    ["follower", "INSERT INTO cloud_v2_workspace_followers(workspace_id,org_id,user_id) SELECT id,org_id,creator_user_id FROM cloud_v2_workspaces WHERE id=$1", "document"],
    ["pin", "INSERT INTO cloud_v2_workspace_pins(workspace_id,org_id,user_id) SELECT id,org_id,creator_user_id FROM cloud_v2_workspaces WHERE id=$1", "document"],
  ])("covers an N-1 %s writer without application-side emission", async (_name, sql, change) => {
    const cursor = (await getSecuritySnapshot(pool, user)).cursor;
    await pool.query(sql!, [workspace.id]);
    expect(await hints(cursor)).toEqual([expect.objectContaining({ payload: { resource: "cloud_workspace", workspaceId: workspace.id, change } })]);
  });

  it("with catalogScope, hints a pin only to its pinner, and keeps every member's hint without it", async () => {
    const id = randomUUID();
    const teammate = await ensureUser(pool, { provider: "workos", providerSubject: `user_teammate_${id}`,
      email: `teammate-${id}@example.test`, displayName: "Teammate fixture" });
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'member')", [org, teammate.id]);
    const from = await cursor();
    const seen = async (reader: AuthedUser, catalogScope?: boolean) => (await listSecurityEvents(pool, reader, from, catalogScope ? { catalogScope } : {}))
      .filter(event => event.payload.resource === "cloud_workspace").map(event => event.payload.change);
    await pool.query("INSERT INTO cloud_v2_workspace_pins(workspace_id,org_id,user_id) VALUES($1,$2,$3)", [workspace.id, org, user.id]);
    await pool.query("DELETE FROM cloud_v2_workspace_pins WHERE workspace_id=$1 AND user_id=$2", [workspace.id, user.id]);
    expect(await seen(user, true)).toEqual(["document", "document"]);
    expect(await seen(teammate, true)).toEqual([]);
    expect(await seen(teammate)).toEqual(["document", "document"]);
    // A title change is everyone's, and a pinner's account deletion still removes its pin.
    await pool.query("INSERT INTO cloud_v2_workspace_pins(workspace_id,org_id,user_id) VALUES($1,$2,$3)", [workspace.id, org, teammate.id]);
    await pool.query("UPDATE cloud_v2_workspaces SET title='Shared' WHERE id=$1", [workspace.id]);
    expect(await seen(user, true)).toEqual(["document", "document", "document"]);
    await pool.query("DELETE FROM organizations WHERE created_by=$1", [teammate.id]);
    await pool.query("DELETE FROM users WHERE id=$1", [teammate.id]);
    expect(await pool.query("SELECT 1 FROM cloud_v2_workspace_pins WHERE user_id=$1", [teammate.id])).toMatchObject({ rowCount: 0 });
  });

  it("with catalogScope, marks a hint for an upstream-only move as needing no detail read", async () => {
    await pool.query("INSERT INTO cloud_v2_github_workspaces(workspace_id,repository_id,canonical_repository) VALUES($1,42,'fixture/project')", [workspace.id]);
    let from = await cursor();
    await pool.query("UPDATE cloud_v2_github_workspaces SET upstream_sha=repeat('a',40) WHERE workspace_id=$1", [workspace.id]);
    const upstream = { resource: "cloud_workspace", workspaceId: workspace.id, change: "pull_request" };
    expect((await listSecurityEvents(pool, user, from, { catalogScope: true })).map(event => event.payload)).toEqual([{ ...upstream, detail: false }]);
    expect((await hints(from)).map(event => event.payload)).toEqual([upstream]);
    from = await cursor();
    await pool.query("UPDATE cloud_v2_github_workspaces SET upstream_sha=repeat('b',40),head_sha=repeat('b',40) WHERE workspace_id=$1", [workspace.id]);
    expect((await listSecurityEvents(pool, user, from, { catalogScope: true })).map(event => event.payload)).toEqual([upstream, { ...upstream, detail: false }]);
  });

  it("covers an N-1 ownership writer without application-side emission", async () => {
    const id = randomUUID();
    const successor = await ensureUser(pool, { provider: "workos", providerSubject: `user_successor_${id}`,
      email: `successor-${id}@example.test`, displayName: "Successor fixture" });
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'member')", [org, successor.id]);
    const cursor = (await getSecuritySnapshot(pool, user)).cursor;
    await pool.query("UPDATE cloud_v2_workspaces SET creator_user_id=$2 WHERE id=$1", [workspace.id, successor.id]);
    expect(await hints(cursor)).toEqual([expect.objectContaining({
      payload: { resource: "cloud_workspace", workspaceId: workspace.id, change: "document" },
    })]);
  });

  it("keeps a deleted workspace's invalidation replayable", async () => {
    const cursor = (await getSecuritySnapshot(pool, user)).cursor;
    await pool.query("DELETE FROM cloud_v2_workspaces WHERE id=$1", [workspace.id]);
    expect(await hints(cursor)).toEqual([expect.objectContaining({ workspaceId: null, payload: { resource: "cloud_workspace", workspaceId: workspace.id, change: "deleted" } })]);
  });

  it("emits pull-request and checkout changes but ignores provider check timestamps", async () => {
    await pool.query("INSERT INTO cloud_v2_github_workspaces(workspace_id,repository_id,canonical_repository) VALUES($1,42,'fixture/project')", [workspace.id]);
    let cursor = (await getSecuritySnapshot(pool, user)).cursor;
    await pool.query("UPDATE cloud_v2_github_workspaces SET pr_number=7,pr_state='ready',pr_url='https://github.com/fixture/project/pull/7' WHERE workspace_id=$1", [workspace.id]);
    expect(await hints(cursor)).toEqual([expect.objectContaining({ payload: { resource: "cloud_workspace", workspaceId: workspace.id, change: "pull_request" } })]);
    cursor = (await getSecuritySnapshot(pool, user)).cursor;
    await pool.query("UPDATE cloud_v2_github_workspaces SET updated_at=clock_timestamp(),repository_observed_at=clock_timestamp() WHERE workspace_id=$1", [workspace.id]);
    expect(await hints(cursor)).toEqual([]);
  });

  it("does not turn transcript delivery or internal bookkeeping into catalog refreshes", async () => {
    const cursor = (await getSecuritySnapshot(pool, user)).cursor;
    await pool.query("INSERT INTO cloud_v2_chats(workspace_id,chat_id,row) VALUES($1,'chat','{}')", [workspace.id]);
    await pool.query("INSERT INTO cloud_v2_messages(workspace_id,chat_id,msg_id,kind,payload,created_at_ms) VALUES($1,'chat','item','text','text',1)", [workspace.id]);
    await pool.query("UPDATE cloud_v2_workspaces SET updated_at=clock_timestamp(),attempts=attempts+1,boat_sandbox_id='bx_catalog' WHERE id=$1", [workspace.id]);
    expect(await hints(cursor)).toEqual([]);
  });

  it("does not turn 30-second activity updates into catalog refreshes", async () => {
    const cursor = (await getSecuritySnapshot(pool, user)).cursor;
    for (let beat = 0; beat < 3; beat++)
      await pool.query("UPDATE cloud_v2_workspaces SET active_at=clock_timestamp()+$2*interval '30 seconds' WHERE id=$1", [workspace.id, beat]);
    expect(await hints(cursor)).toEqual([]);
  });

  it("leaves cost-only changes to the next catalog read", async () => {
    const cursor = (await getSecuritySnapshot(pool, user)).cursor;
    await store.writeHistory(workspace.id, { messages: { chatId: "cost-chat", rows: [{ msgId: "cost", kind: "text", createdAt: 1,
      payload: JSON.stringify({ role: "user", turnSummary: { usage: { totalCostUsd: 2, costKind: "estimated" } } }) }] } });
    expect((await store.get(workspace.id, user.id)).agentCost).toEqual({ totalUsd: 2, estimated: true });
    expect(await hints(cursor)).toEqual([]);
  });

  it("emits no catalog hint when a history replacement preserves the final cost", async () => {
    const messages = { chatId: "cost-chat", rows: [{ msgId: "cost", kind: "text", createdAt: 1,
      payload: JSON.stringify({ role: "user", turnSummary: { usage: { totalCostUsd: 2, costKind: "reported" } } }) }] };
    await store.writeHistory(workspace.id, { messages });
    const cursor = (await getSecuritySnapshot(pool, user)).cursor;
    await store.writeHistory(workspace.id, { messages: { ...messages, replace: true } });
    expect((await store.get(workspace.id, user.id)).agentCost).toEqual({ totalUsd: 2, estimated: false });
    expect(await hints(cursor)).toEqual([]);
  });

  it.each(["checkout_boot_id", "pr_connection_generation"])("publishes a %s visibility change", async field => {
    await pool.query("INSERT INTO cloud_v2_github_workspaces(workspace_id,repository_id,canonical_repository) VALUES($1,42,'fixture/project')", [workspace.id]);
    const cursor = (await getSecuritySnapshot(pool, user)).cursor;
    await pool.query(`UPDATE cloud_v2_github_workspaces SET ${field}=$2 WHERE workspace_id=$1`, [workspace.id, randomUUID()]);
    expect(await hints(cursor)).toEqual([expect.objectContaining({
      payload: { resource: "cloud_workspace", workspaceId: workspace.id, change: "pull_request" },
    })]);
  });

  it("publishes only committed changes and preserves current membership filtering", async () => {
    const cursor = (await getSecuritySnapshot(pool, user)).cursor, writer = await pool.connect();
    try {
      await writer.query("BEGIN");
      await writer.query("UPDATE cloud_v2_workspaces SET title='Uncommitted' WHERE id=$1", [workspace.id]);
      expect(await hints(cursor)).toEqual([]);
      await writer.query("ROLLBACK");
      expect(await hints(cursor)).toEqual([]);
      await pool.query("UPDATE cloud_v2_workspaces SET title='Committed' WHERE id=$1", [workspace.id]);
      expect(await hints(cursor)).toHaveLength(1);
      await pool.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [org, user.id]);
      expect(await hints(cursor)).toEqual([]);
    } finally { await writer.query("ROLLBACK"); writer.release(); }
  });

  it("keeps catalog changes off the authority channel while retaining authority wakeups", async () => {
    const listener = await pool.connect(), channels: string[] = [];
    const received = (message: pg.Notification) => channels.push(message.channel);
    listener.on("notification", received);
    try {
      await listener.query("LISTEN zeros_cloud_v2_catalog;LISTEN zeros_security_event");
      await pool.query("UPDATE cloud_v2_workspaces SET title='Updated' WHERE id=$1", [workspace.id]);
      await vi.waitFor(() => expect(channels).toContain("zeros_cloud_v2_catalog"));
      expect(channels).not.toContain("zeros_security_event");
      await pool.query("INSERT INTO security_events(kind,org_id) VALUES('organization.authorization_changed',$1)", [org]);
      await vi.waitFor(() => expect(channels).toContain("zeros_security_event"));
    } finally { await listener.query("UNLISTEN *"); listener.off("notification", received); listener.release(); }
  });

  it("does not prevent an organization cascade when its catalog becomes inaccessible", async () => {
    await pool.query("DELETE FROM organizations WHERE id=$1", [org]);
    expect(await hints()).toEqual([]);
  });

  it("installs as a non-superuser owner and emits under the runtime role without custom function settings", async () => {
    const tx = await pool.connect(), owner = `catalog_owner_${randomUUID().replaceAll("-", "")}`;
    try {
      await tx.query("BEGIN");
      await tx.query(`CREATE ROLE ${owner} NOLOGIN NOSUPERUSER NOBYPASSRLS`);
      await tx.query(`GRANT USAGE,CREATE ON SCHEMA public TO ${owner}`);
      await tx.query("DROP FUNCTION notify_cloud_v2_catalog_row() CASCADE");
      await tx.query("ALTER TABLE local_command_devices DROP COLUMN liveness_instance_id,DROP COLUMN liveness_stream_id");
      for (const table of ["local_command_devices", "cloud_v2_workspaces", "cloud_v2_github_workspaces",
        "cloud_v2_workspace_followers", "cloud_v2_workspace_pins"]) await tx.query(`ALTER TABLE ${table} OWNER TO ${owner}`);
      await tx.query(`ALTER FUNCTION notify_security_event() OWNER TO ${owner}`);
      await tx.query(`SET LOCAL ROLE ${owner}`);
      expect((await tx.query("SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user")).rows)
        .toEqual([{ rolsuper: false, rolbypassrls: false }]);
      await tx.query(readFileSync(new URL("../../migrations/0248_cloud_push_signals.sql", import.meta.url), "utf8"));
      expect((await tx.query("SELECT prosecdef,proconfig FROM pg_proc WHERE oid='notify_cloud_v2_catalog_row()'::regprocedure")).rows)
        .toEqual([{ prosecdef: false, proconfig: ["search_path=pg_catalog, public, pg_temp"] }]);
      await tx.query("SET LOCAL ROLE zeros_app");
      await tx.query("SELECT set_config('app.system','on',true)");
      expect((await tx.query("UPDATE cloud_v2_workspaces SET title='Runtime role' WHERE id=$1", [workspace.id])).rowCount).toBe(1);
      expect((await tx.query("SELECT count(*)::int AS count FROM security_events WHERE org_id=$1 AND payload->>'change'='document'", [org])).rows)
        .toEqual([{ count: 1 }]);
    } finally { await tx.query("ROLLBACK"); tx.release(); }
  });
});
