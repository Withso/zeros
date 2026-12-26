import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { withSystemTx, withUserTx } from "../db.js";
import { resetMigratedTestDatabase } from "../test-database.js";
import { DatabaseCloudAgentCredentialService } from "./agent-credentials.js";
import { syntheticCodexCache } from "./codex-auth-test-fixture.js";
import { seedCredentialOwner } from "./test-fixtures.js";
import { deleteUnlinkedCredentials, startUnlinkedCredentialCleanup } from "./unlinked.js";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
suite("agent logins that no organization uses any more", () => {
  let pool: pg.Pool, service: DatabaseCloudAgentCredentialService, owner: Awaited<ReturnType<typeof seedCredentialOwner>>, other: typeof owner;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 6 }); });
  afterAll(async () => { await pool.end(); });
  beforeEach(async () => {
    await resetMigratedTestDatabase(pool);
    owner = await seedCredentialOwner(pool); other = await seedCredentialOwner(pool, { ownerUserId: owner.userId });
    const keys = { currentKeyVersion: 1, keys: { 1: randomBytes(32).toString("base64url") } };
    service = new DatabaseCloudAgentCredentialService(pool, { ...keys, refreshFingerprints: keys });
  });

  const base = (credentialId: string) => ({ ownerUserId: owner.userId, credentialId, operationId: randomUUID(), expectedRevision: 0, displayName: "Mine" });
  async function key(...organizations: string[]) {
    const credentialId = randomUUID();
    await service.put({ ...base(credentialId), organizationId: organizations[0], material: { kind: "cursor-api-key", apiKey: "synthetic-unlinked-key" } });
    for (const org of organizations.slice(1)) await pool.query("INSERT INTO cloud_agent_credential_organizations(org_id,owner_user_id,credential_id) VALUES($1,$2,$3)", [org, owner.userId, credentialId]);
    return credentialId;
  }
  /** What is stored of it: versions, Codex cache, and whether it still counts. */
  const stored = async (id: string) => {
    const { rows: [row] } = await pool.query(`SELECT (SELECT count(*)::int FROM cloud_agent_credential_versions WHERE credential_id=c.id) AS versions,
      (SELECT count(*)::int FROM cloud_codex_auth_caches WHERE credential_id=c.id) AS caches, c.revoked_at IS NULL AS live, c.revision::int AS revision FROM cloud_agent_credentials c WHERE c.id=$1`, [id]);
    return row as { versions: number; caches: number; live: boolean; revision: number };
  };
  const KEPT = { versions: 1, caches: 0, live: true, revision: 1 }, GONE = { versions: 0, caches: 0, live: false, revision: 2 };
  const remove = (organizationId: string, credentialId: string, expectedCredentialRevision = 1) => service.prepareRemoval(owner.userId, { version: 1, operationId: randomUUID(),
    target: { kind: "remove-organization-credential", organizationId, credentialId, expectedCredentialRevision } });
  const choose = (credentialId: string, expectedRevision = 0) => service.setOrganizationConnection(owner.userId, owner.organizationId, "cursor", { credentialId, credentialRevision: 1, expectedRevision, models: ["auto"] });
  const age = (id: string, interval: string) => pool.query("UPDATE cloud_agent_credentials SET updated_at=clock_timestamp()-$2::interval WHERE id=$1", [id, interval]);
  /** One that the database missed as its last link ended. */
  async function missed(interval = "2 days", id?: string) {
    const credentialId = id ?? await key(owner.organizationId);
    await withSystemTx(pool, async tx => {
      await tx.query("RESET ROLE"); await tx.query("SET LOCAL session_replication_role=replica");
      await tx.query("DELETE FROM cloud_agent_credential_organizations WHERE credential_id=$1", [credentialId]);
    });
    await age(credentialId, interval);
    return credentialId;
  }

  it("goes with the only organization's Remove, by both ways to it", async () => {
    const [first, second] = [await key(owner.organizationId), await key(owner.organizationId)];
    expect((await remove(owner.organizationId, first)).state).toBe("removed");
    await service.removeOrganizationCredential(owner.userId, owner.organizationId, second);
    expect([await stored(first), await stored(second)]).toEqual([GONE, GONE]);
    expect((await service.list(owner.userId)).credentials).toEqual([]);
  });

  it("stays while a second organization uses it, and goes with the second", async () => {
    const id = await key(owner.organizationId, other.organizationId);
    await remove(owner.organizationId, id);
    expect(await stored(id)).toEqual(KEPT);
    expect((await service.organizationConnections(owner.userId, other.organizationId)).credentials).toMatchObject([{ id }]);
    await remove(other.organizationId, id);
    expect(await stored(id)).toEqual(GONE);
  });

  it("goes when two organizations let it go at the same moment", async () => {
    const id = await key(owner.organizationId, other.organizationId), checked = Promise.withResolvers<void>(), open = Promise.withResolvers<void>();
    // Each looks before the other's end is there to see.
    const cut = (org: string, then: () => Promise<void>) => withSystemTx(pool, async tx => {
      await tx.query("DELETE FROM cloud_agent_credential_organizations WHERE org_id=$1 AND credential_id=$2", [org, id]);
      await tx.query("SET CONSTRAINTS ALL IMMEDIATE");
      await then();
    });
    const first = cut(owner.organizationId, () => { checked.resolve(); return open.promise; });
    await checked.promise;
    const second = cut(other.organizationId, async () => {});
    await vi.waitFor(async () => expect((await pool.query("SELECT 1 FROM pg_locks WHERE NOT granted")).rowCount).toBeGreaterThan(0), { timeout: 1_000 }).catch(() => {});
    open.resolve(); await Promise.all([first, second]);
    expect(await stored(id)).toEqual(GONE);
  });

  it("stays after Disconnect, where the person sees it as saved and can use it again", async () => {
    const id = await key(owner.organizationId); await choose(id);
    await service.prepareRemoval(owner.userId, { version: 1, operationId: randomUUID(), target: { kind: "disconnect-provider", organizationId: owner.organizationId, provider: "cursor", expectedConnectionRevision: 1 } });
    expect(await stored(id)).toEqual(KEPT);
    const seen = await service.organizationConnections(owner.userId, owner.organizationId);
    expect([seen.credentials.map(row => row.id), seen.connections[0]]).toMatchObject([[id], { credentialId: null, connected: false }]);
    await choose(id, 2);
    expect((await service.organizationConnections(owner.userId, owner.organizationId)).connections[0]).toMatchObject({ credentialId: id, connected: true });
  });

  it("goes when the person leaves or is taken out, whoever's statement ends the membership", async () => {
    const mine = await key(owner.organizationId), both = await key(owner.organizationId, other.organizationId); await choose(mine);
    const leader = await addOwner();
    await withUserTx(pool, leader, tx => tx.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [owner.organizationId, owner.userId]));
    expect((await pool.query("SELECT 1 FROM organization_members WHERE org_id=$1 AND user_id=$2", [owner.organizationId, owner.userId])).rowCount).toBe(0);
    expect([await stored(mine), await stored(both)]).toEqual([GONE, KEPT]);
    await withSystemTx(pool, tx => tx.query("DELETE FROM organization_members WHERE user_id=$1", [owner.userId]));
    expect(await stored(both)).toEqual(GONE);
  });
  async function addOwner() {
    const id = randomUUID();
    await pool.query("INSERT INTO users(id,email,display_name) VALUES($1,$2,'Second owner')", [id, `${id}@example.test`]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner')", [owner.organizationId, id]);
    return id;
  }

  it("stays while a deleted organization can still come back, and goes with its end", async () => {
    const id = await key(owner.organizationId);
    await pool.query("UPDATE organizations SET deleted_at=now() WHERE id=$1", [owner.organizationId]);
    expect(await stored(id)).toEqual(KEPT);
    await withSystemTx(pool, tx => tx.query("DELETE FROM organizations WHERE id=$1", [owner.organizationId]));
    expect(await stored(id)).toEqual(GONE);
  });

  it("takes a Codex sign-in's cache with it", async () => {
    const id = randomUUID();
    await service.importCodex({ ...base(id), organizationId: owner.organizationId, nativeCache: syntheticCodexCache() });
    expect(await stored(id)).toEqual({ ...KEPT, caches: 1 });
    await remove(owner.organizationId, id);
    expect(await stored(id)).toEqual(GONE);
  });

  it("looks at the end of the transaction, so a link that is set again never counts", async () => {
    const id = await key(owner.organizationId);
    await withSystemTx(pool, async tx => {
      await tx.query("DELETE FROM cloud_agent_credential_organizations WHERE credential_id=$1", [id]);
      await tx.query("INSERT INTO cloud_agent_credential_organizations(org_id,owner_user_id,credential_id) VALUES($1,$2,$3)", [other.organizationId, owner.userId, id]);
    });
    expect(await stored(id)).toEqual(KEPT);
  });

  it("never says removed while it's still there, and never keeps a member in", async () => {
    const id = await key(owner.organizationId), holder = await pool.connect();
    try {
      await holder.query("BEGIN"); await holder.query("SELECT 1 FROM cloud_agent_credentials WHERE id=$1 FOR UPDATE", [id]);
      const during = (statement: string) => withSystemTx(pool, async tx => { await tx.query("SET LOCAL lock_timeout='100ms'"); await tx.query(statement, [owner.organizationId, owner.userId]); });
      await expect(during("DELETE FROM cloud_agent_credential_organizations WHERE org_id=$1 AND owner_user_id=$2")).rejects.toThrow();
      expect((await pool.query("SELECT 1 FROM cloud_agent_credential_organizations WHERE credential_id=$1", [id])).rowCount).toBe(1);
      await during("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2");
      expect((await pool.query("SELECT 1 FROM organization_members WHERE org_id=$1 AND user_id=$2", [owner.organizationId, owner.userId])).rowCount).toBe(0);
    } finally { await holder.query("ROLLBACK"); holder.release(); }
    expect(await stored(id)).toEqual(KEPT);
    await age(id, "25 hours");
    expect(await deleteUnlinkedCredentials(pool)).toEqual({ deleted: 1, failed: 0 });
    expect(await stored(id)).toEqual(GONE);
  });

  it("deletes what was missed, in small steps, and nothing that is linked, new or kept in Dev", async () => {
    const codex = randomUUID();
    await service.importCodex({ ...base(codex), organizationId: owner.organizationId, nativeCache: syntheticCodexCache() });
    const all = [await missed(), await missed(), await missed("2 days", codex)], fresh = await missed("1 minute"), linked = await key(owner.organizationId);
    await age(linked, "90 days");
    const dev = await missed();
    await pool.query(`UPDATE cloud_agent_credential_versions SET material_mode='dev-reference',key_version=NULL,nonce=NULL,ciphertext=NULL,auth_tag=NULL,material_expires_at=now()+interval '1 day',dev_reference=$2 WHERE credential_id=$1`,
      [dev, { mode: "dev-reference", bindingId: dev, connectionId: randomUUID(), generationId: randomUUID(), organization: "org", revision: 1, consentRevision: 1 }]);
    expect(await deleteUnlinkedCredentials(pool, 1)).toEqual({ deleted: 3, failed: 0 });
    expect(await Promise.all(all.map(stored))).toEqual([GONE, GONE, GONE]);
    expect([await stored(fresh), await stored(linked), await stored(dev)]).toEqual([KEPT, KEPT, KEPT]);
    expect(await deleteUnlinkedCredentials(pool)).toEqual({ deleted: 0, failed: 0 });
  });

  it("never touches a key that is chosen, though its link is missing", async () => {
    const id = await key(owner.organizationId); await choose(id); await missed("90 days", id);
    expect((await pool.query("SELECT 1 FROM cloud_agent_organization_connections WHERE credential_id=$1", [id])).rowCount).toBe(1);
    expect(await deleteUnlinkedCredentials(pool)).toEqual({ deleted: 0, failed: 0 });
    await withSystemTx(pool, tx => tx.query("SELECT delete_unlinked_agent_credential($1)", [id]));
    expect(await stored(id)).toMatchObject({ versions: 1, live: true });
  });

  it("tells only how many", async () => {
    const id = await missed(), said = vi.spyOn(console, "log").mockImplementation(() => {}), stop = startUnlinkedCredentialCleanup(pool);
    try {
      await vi.waitFor(() => expect(said).toHaveBeenCalled());
      expect(said.mock.calls).toEqual([["[agent-credentials] unlinked_deleted 1"]]);
      expect(await stored(id)).toEqual(GONE);
    } finally { await stop(); said.mockRestore(); }
  });
});
