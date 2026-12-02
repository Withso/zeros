import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PreviewDevelopmentIdentity } from "../development-environment.js";
import { resetMigratedTestDatabase } from "../test-database.js";
import { grantTestPro } from "../test-pro.js";
import { DevChatWriteProbe } from "./dev-chat-write-probe.js";
import { CloudV2Store } from "./store.js";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const preview: PreviewDevelopmentIdentity = {
  kind: "preview", id: "a1b2c3d4", slot: "zd-1", lease: "0123456789ab", commit: "a".repeat(40),
};
const chatId = "exact-native-chat", session = "fixture-desktop-session";
const target = { chats: [{ id: chatId }] };

suite("Dev accepted history frame counts", () => {
  let pool: pg.Pool, store: CloudV2Store, probe: DevChatWriteProbe, actor: string, organizationId: string;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 3 }); });
  afterAll(async () => pool.end());
  beforeEach(async () => {
    await resetMigratedTestDatabase(pool);
    probe = new DevChatWriteProbe(pool, preview);
    store = new CloudV2Store(pool, undefined, probe);
    actor = randomUUID();
    organizationId = randomUUID();
    await pool.query("INSERT INTO users(id,email,display_name) VALUES($1,$2,'Fixture')", [actor, "zd-test-1@zeros.build"]);
    await grantTestPro(pool, actor);
    await pool.query(`INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed)
      VALUES($1,$2,$3,$4,false,true)`, [organizationId, `org-${organizationId}`, `ZD acceptance ${preview.lease} 01234567`, actor]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner')", [organizationId, actor]);
  });
  async function workspace() {
    const { id: workspaceId } = await store.createWorkspace({ id: randomUUID(), organizationId, creatorUserId: actor,
      repository: "Owner/Project", branch: "zeros/chat", baseBranch: "master", name: "Fixture", computerBuildId: null });
    await store.transition(workspaceId, ["creating"], "starting");
    const token = await store.rotateWorkerToken(workspaceId), bootId = randomUUID();
    await store.acceptWorkerHello(token, bootId);
    await pool.query("UPDATE cloud_v2_workspaces SET execution_mode='active' WHERE id=$1", [workspaceId]);
    return { scope: { workspaceId, organizationId, chatId }, token, bootId };
  }

  it("counts matching accepted frames once, including batch frames, and rolls them back with history", async () => {
    const f = await workspace();
    const other = await workspace();
    const { scope, token, bootId } = f;
    expect(await probe.start(scope, actor, session)).toBeNull();
    await store.writeWorkerHistory(token, bootId, 1, target);
    await store.writeWorkerHistory(other.token, other.bootId, 1, target);
    const opened = await probe.start(scope, actor, session);
    expect(opened).toEqual({ observationId: expect.any(String), writes: 0 });
    const observation = () => probe.read(scope, actor, session, opened!.observationId);

    const batch = [{ chats: [{ id: chatId }, { id: "noise" }, { id: chatId }] },
      { messages: { chatId, rows: [] } }, { chats: [{ id: "noise" }] }, target];
    await store.writeWorkerHistory(other.token, other.bootId, 2, target);
    await expect(store.writeWorkerHistoryBatch(token, bootId, 2, batch, false, async () => {
      throw new Error("rollback-end-of-batch");
    })).rejects.toThrow("rollback-end-of-batch");
    expect(await observation()).toEqual({ writes: 0 });
    await store.writeWorkerHistoryBatch(token, bootId, 2, batch);
    expect(await observation()).toEqual({ writes: 2 });
    await store.writeWorkerHistoryBatch(token, bootId, 2, batch);
    await expect(store.writeWorkerHistory(token, bootId, 5, { chats: [{ id: "noise" }] }))
      .rejects.toMatchObject({ code: "history_sequence_conflict" });
    await store.writeWorkerHistory(token, bootId, 6, target);
    expect(await observation()).toEqual({ writes: 3 });
  });

  it("audits successful starts and reads without recording the chat or session", async () => {
    const { scope, token, bootId } = await workspace();
    await store.writeWorkerHistory(token, bootId, 1, target);
    const opened = await probe.start(scope, actor, session);
    expect(await probe.read(scope, actor, "another-session", opened!.observationId)).toBeNull();
    expect(await probe.read(scope, actor, session, opened!.observationId)).toEqual({ writes: 0 });
    const { rows } = await pool.query(
      "SELECT action, actor_id, subject FROM audit_log WHERE org_id=$1 ORDER BY action", [organizationId]);
    expect(rows).toEqual(["read", "start"].map(action => ({
      action: `dev_acceptance.chat_writes_${action}`,
      actor_id: actor,
      subject: { workspaceId: scope.workspaceId, observationId: opened!.observationId },
    })));
  });

  it.each(["access epoch", "worker boot"])("refuses a changed %s and binds reads to session, chat, workspace and lease", async change => {
    const { scope, token, bootId } = await workspace();
    await store.writeWorkerHistory(token, bootId, 1, target);
    const opened = await probe.start(scope, actor, session);
    expect(opened).not.toBeNull();
    const { observationId } = opened!;
    expect(await probe.start(scope, actor, "another-session")).toBeNull();
    expect(await probe.read(scope, actor, "another-session", observationId)).toBeNull();
    expect(await probe.read(scope, randomUUID(), session, observationId)).toBeNull();
    expect(await probe.read({ ...scope, chatId: "noise" }, actor, session, observationId)).toBeNull();
    expect(await probe.read({ ...scope, workspaceId: randomUUID() }, actor, session, observationId)).toBeNull();
    expect(await probe.read(scope, actor, session, randomUUID())).toBeNull();
    const otherLease = new DevChatWriteProbe(pool, { ...preview, lease: "aaaaaaaaaaaa" });
    const otherPreview = new DevChatWriteProbe(pool, { ...preview, id: "zzzzzzzz" });
    expect(await otherLease.read(scope, actor, session, observationId)).toBeNull();
    expect(await otherPreview.read(scope, actor, session, observationId)).toBeNull();
    await new CloudV2Store(pool, undefined, otherLease).writeWorkerHistory(token, bootId, 2, target);
    expect(await probe.read(scope, actor, session, observationId)).toEqual({ writes: 0 });
    if (change === "worker boot") {
      await store.acceptWorkerHello(token, randomUUID());
    } else {
      await pool.query("UPDATE cloud_v2_workspaces SET access_epoch=access_epoch+1 WHERE id=$1", [scope.workspaceId]);
    }
    expect(await probe.read(scope, actor, session, observationId)).toBeNull();
  });

  it("requires a lease-named organization and active shared workspace and expires observations", async () => {
    const { scope, token, bootId } = await workspace();
    await store.writeWorkerHistory(token, bootId, 1, target);
    await pool.query("UPDATE organizations SET name='ordinary org' WHERE id=$1", [organizationId]);
    expect(await probe.start(scope, actor, session)).toBeNull();
    await pool.query("UPDATE organizations SET name=$2 WHERE id=$1", [organizationId, `ZD acceptance ${preview.lease} 01234567`]);
    await pool.query("UPDATE cloud_v2_workspaces SET private_owner_user_id=$2 WHERE id=$1", [scope.workspaceId, actor]);
    expect(await probe.start(scope, actor, session)).toBeNull();
    await pool.query("UPDATE cloud_v2_workspaces SET private_owner_user_id=NULL WHERE id=$1", [scope.workspaceId]);
    const opened = await probe.start(scope, actor, session);
    expect(opened).not.toBeNull();
    await pool.query("UPDATE dev_chat_write_observations SET expires_at=clock_timestamp() WHERE workspace_id=$1", [scope.workspaceId]);
    await store.writeWorkerHistory(token, bootId, 2, target);
    expect(await probe.read(scope, actor, session, opened!.observationId)).toBeNull();
    const next = await probe.start(scope, actor, session);
    expect(next).toEqual({ observationId: expect.any(String), writes: 0 });
    expect(next!.observationId).not.toBe(opened!.observationId);
  });
});
