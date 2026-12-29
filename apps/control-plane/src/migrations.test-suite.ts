// ──────────────────────────────────────────────────────────
// The migration ladder, actually executed.
//
// `check:control-plane-migrations` proves the ladder is append-only, but it never
// runs a line of SQL. This file does — and it exists because migration 0006
// (a destructive, irreversible rename of every tenant table) reached review
// having never executed anywhere but a developer's laptop: CI had no Postgres,
// so the whole DB suite self-skipped.
//
// What makes this worth more than "does it apply to an empty database":
// production is never empty. Hosted APIs verify the migration ledger at boot;
// a separately authorized one-shot migrator owns DDL. Development boot may
// apply the ladder. The upgrade-path test models existing data, independently
// of which deployment process applies the migrations.
//
// Loaded through src/migrations-1..8.test.ts, each running one eighth of the ladder.
//
// Runs only when TEST_DATABASE_URL points at a THROWAWAY Postgres — every test
// drops the public schema. CI provides one (preflight.yml `control-plane` job);
// locally:
//   docker run -d -p 5433:5432 -e POSTGRES_PASSWORD=t postgres:16
//   TEST_DATABASE_URL=postgres://postgres:t@localhost:5433/postgres pnpm test
// ──────────────────────────────────────────────────────────

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  vi,
} from "vitest";
// Each src/migrations-N.test.ts part registers every eighth ladder test; see migrations-part.ts.
import { firstPart, it, partitioned } from "./migrations-part.js";
import { readdirSync, readFileSync } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import {withSystemTx,withUserTx} from "./db.js";
import { sealCloudAgentCredential, openCloudAgentCredential } from "./agent-credentials/agent-credential-envelope.js";
import { syntheticCodexCache } from "./agent-credentials/codex-auth-test-fixture.js";
import { parseCodexNativeCache, sealCodexNativeCache } from "./agent-credentials/codex-auth-cache.js";
import { rememberCodexRefreshSeed } from "./agent-credentials/codex-auth-renewal.js";
import { seedCredentialOwner } from "./agent-credentials/test-fixtures.js";
import { migrationPhase } from "./migration-phase.js";
import { withPlanOperator } from "./test-organization-plan.js";
import { sealMcpMaterial, openMcpMaterial } from "./mcp/envelope.js";
import {
  migrationChecksum,
  renamedMigrationAliasesFor,
  runMigrations,
  runServiceBootMigrations,
  verifyMigrations,
} from "./migrate.js";

const url = process.env.TEST_DATABASE_URL;
const d = url ? describe : describe.skip;

const MIGRATIONS_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "migrations",
);

/** Same filter + order migrate.ts uses, so the tests see the real ladder. */
const LADDER = readdirSync(MIGRATIONS_DIR)
  .filter((f) => /^\d{4}_.+\.sql$/.test(f))
  .sort();

function migrationSource(file: string): string {
  return readFileSync(path.join(MIGRATIONS_DIR, file), "utf8");
}

firstPart(describe)("cloud migration regression contracts", () => {
  it("places temporary schemas last in every pg_catalog/public function path", () => {
    const unsafePaths = LADDER.filter((file) => file >= "0020_").flatMap(
      (file) =>
        migrationSource(file)
          .split("\n")
          .map((line, index) => ({ file, line: index + 1, sql: line.trim() }))
          .filter(
            ({ sql }) =>
              /^SET search_path\s*=\s*pg_catalog\s*,\s*public\b/iu.test(sql) &&
              !/^SET search_path\s*=\s*pg_catalog\s*,\s*public\s*,\s*pg_temp(?:\s+AS\s+\$[a-z0-9_]*\$)?\s*;?$/iu.test(
                sql,
              ),
          ),
    );

    expect(unsafePaths).toEqual([]);
  });

  it("case-folds both sides of the legacy repository identity backfill", () => {
    const sql = migrationSource(
      "0026_cloud_workspace_identity_and_entitlements.sql",
    );
    expect(sql).toContain(
      "lower(repository.owner_name) = lower(cw.repository_owner)",
    );
    expect(sql).toContain(
      "lower(repository.repository_name) = lower(cw.repository_name)",
    );
  });

  it("suspends the append-only trigger only around the usage backfill", () => {
    const sql = migrationSource(
      "0029_cloud_workspace_production_operations.sql",
    );
    const disabled = sql.indexOf(
      "DISABLE TRIGGER cloud_workspace_usage_append_only",
    );
    const backfill = sql.indexOf("UPDATE cloud_workspace_usage_events usage");
    const enabled = sql.indexOf(
      "ENABLE TRIGGER cloud_workspace_usage_append_only",
    );
    expect(disabled).toBeGreaterThan(-1);
    expect(backfill).toBeGreaterThan(disabled);
    expect(enabled).toBeGreaterThan(backfill);
  });

  it("keeps recovery grants bound to a mutable setup run without foreign-keying its fence", () => {
    const sql = migrationSource(
      "0030_cloud_workspace_recovery_and_replica_authority.sql",
    );
    const foreignKey = sql.match(
      /FOREIGN KEY \(\s*setup_run_id[\s\S]*?\)\s+REFERENCES cloud_workspace_setup_runs\([\s\S]*?\) ON DELETE CASCADE/,
    )?.[0];
    expect(foreignKey).toBeDefined();
    expect(foreignKey).not.toContain("setup_execution_fence");
    expect(foreignKey).not.toContain("execution_fence");
  });

  it("revokes issuing and active tunnel grants when their device is revoked", () => {
    expect(
      migrationSource("0040_cloud_workspace_port_forward_authority.sql"),
    ).toContain("access.state IN ('issuing', 'active')");
  });

  it.each([
    [
      "0054_cloud_workspace_quota_operations.sql",
      [
        "previous_max_workspaces IS NOT NULL",
        "previous_max_running_workspaces IS NOT NULL",
        "previous_max_cpu_millicores IS NOT NULL",
        "previous_max_memory_mib IS NOT NULL",
        "previous_max_storage_mib IS NOT NULL",
      ],
    ],
    [
      "0055_cloud_workspace_object_storage_admission.sql",
      [
        "previous_organization_bytes IS NOT NULL",
        "previous_workspace_bytes IS NOT NULL",
      ],
    ],
  ] as const)("requires complete previous snapshots in %s", (file, fields) => {
    const sql = migrationSource(file);
    for (const field of fields) expect(sql).toContain(field);
  });

  it("binds durable record batches to the engine tenant and generation", () => {
    const sql = migrationSource("0028_cloud_workspace_durable_record.sql");
    expect(sql).toContain(
      "FOREIGN KEY (engine_instance_id, workspace_id, generation, org_id)",
    );
    expect(sql).toContain(
      "REFERENCES cloud_workspace_engine_instances(\n      id, workspace_id, generation, org_id\n    )",
    );
  });

  it("binds each port-forward device to the session user", () => {
    const sql = migrationSource(
      "0027_cloud_workspace_settings_providers_and_replicas.sql",
    );
    expect(sql).toContain("FOREIGN KEY (device_id, user_id)");
    expect(sql).toContain("REFERENCES devices(id, user_id) ON DELETE CASCADE");
  });

  it("lets one workspace cascade delete both sides of a lifecycle relationship", () => {
    const sql = migrationSource(
      "0023_cloud_workspace_generation_transitions.sql",
    );
    expect(sql.match(/ON DELETE NO ACTION/g)).toHaveLength(3);
    expect(sql).not.toMatch(
      /(?:drain_intent_id|provision_intent_id|generation_transition_id)[\s\S]{0,220}ON DELETE RESTRICT/,
    );
  });
});

// Every case resets the schema and replays the whole ladder, which outgrew the
// default 5 s on loaded CI runners. Give each case the same bounded 30 s budget
// the intermediate-revision cases already use.
partitioned(d)("migration ladder", { timeout: 30_000 }, () => {
  let pool: pg.Pool;

  beforeAll(() => {
    pool = new pg.Pool({ connectionString: url, max: 3 });
  });
  afterAll(async () => {
    await pool.end();
  });

  /** A blank database. `CASCADE` also takes the RLS policies with the tables;
   *  the cluster-wide `zeros_app` role survives, which 0004 tolerates. */
  const reset = () =>
    pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");

  /** Apply the first `count` migrations exactly the way migrate.ts does —
   *  including recording them — so a later runMigrations() picks up cleanly
   *  from that point instead of re-running what's already there. This is how
   *  we reconstruct "a database at yesterday's revision". */
  const applyThrough = async (
    count: number,
    beforeCommit?: (client: pg.PoolClient, file: string) => Promise<void>,
  ) => {
    const client = await pool.connect();
    try {
      await client.query(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          name       text PRIMARY KEY,
          applied_at timestamptz NOT NULL DEFAULT now()
        )
      `);
      for (const file of LADDER.slice(0, count)) {
        const sql = readFileSync(path.join(MIGRATIONS_DIR, file), "utf8");
        await client.query("BEGIN");
        try {
          await client.query(sql);
          await client.query(
            "INSERT INTO schema_migrations (name) VALUES ($1)",
            [file],
          );
          await beforeCommit?.(client, file);
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        }
      }
    } finally {
      client.release();
    }
  };

  const applyAndRecord = async (file: string) => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(migrationSource(file));
      await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [
        file,
      ]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  };

  it("keeps queued messages when adding the sign-in template", async () => {
    await reset();
    const file = "0388_sign_in_notice.sql";
    const boundary = LADDER.indexOf(file);
    expect(boundary).toBeGreaterThan(0);
    await applyThrough(boundary);
    const insert = (template: string) => pool.query(
      "INSERT INTO security_notification_outbox (destination_email, template) VALUES ('person@example.test', $1)", [template]);
    await insert("sessions_revoked");
    await applyAndRecord(file);
    await insert("signed_in");
    expect((await pool.query("SELECT template FROM security_notification_outbox WHERE state='queued' ORDER BY template")).rows)
      .toEqual([{ template: "sessions_revoked" }, { template: "signed_in" }]);
    await expect(insert("unknown")).rejects.toMatchObject({ code: "23514" });
  });

  it("numbers existing cloud workspaces per organization in creation order and titles them from named chats", async () => {
    await reset();
    const boundary = LADDER.indexOf("0225_cloud_workspace_numbers.sql");
    expect(boundary).toBeGreaterThan(0);
    await applyThrough(boundary);
    const owner = await seedCredentialOwner(pool);
    const [older, newer, tied] = [randomUUID(), randomUUID(), randomUUID()].sort();
    const insert = (id: string, createdAt: string) => pool.query(
      `INSERT INTO cloud_v2_workspaces(id,org_id,creator_user_id,name,repository,branch,base_branch,state,created_at)
       VALUES($1,$2,$3,'repo','o/r',$4,'main','stopped',$5)`, [id, owner.organizationId, owner.userId, `b-${id}`, createdAt]);
    await insert(newer!, "2026-02-01T00:00:00Z");
    await insert(older!, "2026-01-01T00:00:00Z");
    await insert(tied!, "2026-02-01T00:00:00Z");
    const chat = (id: string, row: Record<string, unknown>, deleted = false) => pool.query(
      `INSERT INTO cloud_v2_chats(workspace_id,chat_id,row,deleted_at) VALUES($1,$2,$3,$4)`,
      [older, id, { id, ...row }, deleted ? new Date() : null]);
    await chat("untitled", { title: "Untitled", createdAt: 1 });
    await chat("terminal", { title: "zsh", kind: "terminal", createdAt: 2 });
    await chat("deleted", { title: "Removed chat", createdAt: 3 }, true);
    await chat("later", { title: "Second  idea", createdAt: 9 });
    await chat("first", { title: " First idea ", createdAt: 5 });
    await applyAndRecord(LADDER[boundary]!);
    const rows = (await pool.query("SELECT id, number, title FROM cloud_v2_workspaces ORDER BY number")).rows;
    // Same timestamp: the id breaks the tie, as the migration orders it.
    const tiedOrder = [newer!, tied!].sort();
    expect(rows).toEqual([
      { id: older, number: 1, title: "First idea" },
      { id: tiedOrder[0], number: 2, title: null },
      { id: tiedOrder[1], number: 3, title: null },
    ]);
    expect((await pool.query("SELECT last_number FROM cloud_v2_workspace_number_sequences WHERE org_id=$1", [owner.organizationId])).rows)
      .toEqual([{ last_number: 3 }]);
  });

  it("retains canonical repository metadata without inventing permission evidence during the availability upgrade", async () => {
    await reset();
    const boundary = LADDER.indexOf("0214_cloud_github_source_verifications.sql");
    expect(boundary).toBeGreaterThan(0);
    await applyThrough(boundary);
    const owner = await seedCredentialOwner(pool), workspace = randomUUID();
    await pool.query(`INSERT INTO cloud_v2_workspaces(id,org_id,creator_user_id,name,repository,branch,base_branch,state)
      VALUES($1,$2,$3,'Retained','former/project','work','main','stopped')`, [workspace, owner.organizationId, owner.userId]);
    await pool.query(`INSERT INTO cloud_v2_github_workspaces(workspace_id,repository_id,canonical_repository,repository_aliases)
      VALUES($1,42,'current/project',ARRAY['former/project','current/project'])`, [workspace]);
    const before = (await pool.query("SELECT to_jsonb(g) AS row FROM cloud_v2_github_workspaces g WHERE workspace_id=$1", [workspace])).rows[0].row;
    await applyAndRecord(LADDER[boundary]!);
    const after = (await pool.query("SELECT to_jsonb(g)-'repository_observed_at' AS row, repository_observed_at=updated_at AS ordered FROM cloud_v2_github_workspaces g WHERE workspace_id=$1", [workspace])).rows[0];
    expect(after.row).toEqual(before);
    expect(after.ordered).toBe(true);
    expect((await pool.query("SELECT * FROM cloud_github_source_verifications")).rowCount).toBe(0);
  });

  it("retains legacy MCP secrets without inventing repository identity during upgrade", async () => {
    await reset();
    const boundary = LADDER.indexOf("0213_mcp_repository_identities.sql");
    expect(boundary).toBeGreaterThan(0);
    await applyThrough(boundary);
    const owner = await seedCredentialOwner(pool), id = randomUUID();
    const keys = { currentKeyVersion: 1, keys: { 1: randomBytes(32).toString("base64url") } };
    const binding = { organizationId: owner.organizationId, ownerUserId: owner.userId, id, revision: 1, purpose: "config" as const };
    const envelope = sealMcpMaterial({ env: { KEY: "fixture-legacy-secret" } }, binding, keys);
    await pool.query(`INSERT INTO organization_extensions(id,org_id,owner_user_id,kind,repository,revision,config,secret_names,secret_envelope,oauth_binding)
      VALUES($1,$2,$3,'mcp','former/project',1,$4,$5,$6,$7)`, [id, owner.organizationId, owner.userId,
      { name: "legacy", transport: "stdio", command: "server", env: { KEY: "${zeros.secret}" } },
      { env: ["KEY"], headers: [], oauthClientSecret: false }, envelope, "ab".repeat(32)]);
    const before = (await pool.query("SELECT to_jsonb(e) AS row FROM organization_extensions e WHERE id=$1", [id])).rows[0].row;
    const privileges = (await pool.query("SELECT proname,proacl FROM pg_proc WHERE proname IN ('organization_mcp_changed','organization_mcp_sign_in_changed') ORDER BY proname")).rows;
    await applyAndRecord(LADDER[boundary]!);
    const after = (await pool.query("SELECT to_jsonb(e)-'repository_id'-'repository_identity_revision' AS row,repository_id,repository_identity_revision,secret_envelope FROM organization_extensions e WHERE id=$1", [id])).rows[0];
    expect(after.row).toEqual(before);
    expect(after.repository_id).toBeNull();
    expect(after.repository_identity_revision).toBeNull();
    expect(openMcpMaterial(after.secret_envelope, binding, keys)).toEqual({ env: { KEY: "fixture-legacy-secret" } });
    expect((await pool.query("SELECT proname,proacl FROM pg_proc WHERE proname IN ('organization_mcp_changed','organization_mcp_sign_in_changed') ORDER BY proname")).rows).toEqual(privileges);
    expect(await withUserTx(pool, owner.userId, tx => tx.query("SELECT id FROM organization_extensions WHERE id=$1", [id]))).toMatchObject({ rowCount: 0 });
  });

  it("turns every existing MCP sign-in into its member's Default account without ending a turn or reloading a computer", async () => {
    await reset();
    const boundary = LADDER.indexOf("0311_mcp_accounts.sql");
    expect(boundary).toBeGreaterThan(0);
    await applyThrough(boundary);
    const owner = await seedCredentialOwner(pool), other = await seedCredentialOwner(pool), id = randomUUID(), idle = randomUUID(), workspace = randomUUID();
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'member')", [owner.organizationId, other.userId]);
    const keys = { currentKeyVersion: 1, keys: { 1: randomBytes(32).toString("base64url") } };
    for (const extension of [id, idle]) await pool.query(`INSERT INTO organization_extensions(id,org_id,owner_user_id,kind,repository,revision,config,secret_names,secret_envelope,oauth_binding)
      VALUES($1,$2,NULL,'mcp',NULL,1,$3,$4,$5,$6)`, [extension, owner.organizationId,
      { name: extension === id ? "service" : "idle", transport: "http", url: "https://mcp.example.test/mcp", auth: "oauth" },
      { env: [], headers: [], oauthClientSecret: false }, {}, "ab".repeat(32)]);
    const binding = (user: string) => ({ organizationId: owner.organizationId, ownerUserId: user, id, revision: 3, purpose: "oauth" as const });
    for (const user of [owner.userId, other.userId]) await pool.query(`INSERT INTO organization_mcp_oauth(extension_id,owner_user_id,org_id,binding,revision,envelope,refreshable,sign_in_revision)
      VALUES($1,$2,$3,$4,3,$5,true,7)`, [id, user, owner.organizationId, "ab".repeat(32),
      sealMcpMaterial({ tokens: { access_token: `fixture-${user}`, token_type: "Bearer" } }, binding(user), keys)]);
    await pool.query(`INSERT INTO cloud_v2_workspaces(id,org_id,creator_user_id,name,repository,branch,base_branch,state)
      VALUES($1,$2,$3,'Fixture','org/project','work','main','stopped')`, [workspace, owner.organizationId, owner.userId]);
    // An active turn, inserted the way older fixtures do, past admission triggers.
    const turn = randomUUID(), seeder = await pool.connect();
    try {
      await seeder.query("BEGIN; SET LOCAL session_replication_role=replica");
      await seeder.query(`INSERT INTO cloud_v2_execution_contexts(id,workspace_id,org_id,user_id,kind,chat_id,user_message_id,dispatch_id,generation,chat_epoch,
      agent,selection,access_epoch,stop_generation,worker_boot_id,worker_token_hash,authority,expires_at)
      VALUES($1,$2,$3,$4,'turn','chat','message',gen_random_uuid(),1,0,'claude','{}',0,0,gen_random_uuid(),decode(repeat('ab',32),'hex'),'{}',now()+interval '1 hour')`,
      [turn, workspace, owner.organizationId, owner.userId]);
      await seeder.query("COMMIT");
    } finally { seeder.release(); }
    const grants = async () => (await pool.query("SELECT to_jsonb(g) AS row FROM organization_mcp_oauth g ORDER BY owner_user_id")).rows.map(row => row.row);
    const observed = async () => (await pool.query(`SELECT (SELECT login_revision::int FROM cloud_v2_workspaces WHERE id=$1) AS login_revision,
      (SELECT state FROM cloud_v2_execution_contexts WHERE id=$2) AS state`, [workspace, turn])).rows[0];
    const before = await grants(), beforeState = await observed();
    const listener = await pool.connect(), notices: string[] = [];
    try {
      listener.on("notification", message => notices.push(message.channel));
      await listener.query("LISTEN zeros_cloud_v2_logins");
      await applyAndRecord(LADDER[boundary]!);
      await listener.query("SELECT 1");
      expect(notices).toEqual([]);
      expect(await observed()).toEqual(beforeState);
      const after = await grants();
      expect(after.map(({ account_id, envelope_binding, ...row }) => row)).toEqual(before);
      expect(after.map(row => row.envelope_binding)).toEqual([1, 1]);
      const accounts = (await pool.query("SELECT id,extension_id,org_id,owner_user_id,is_default,label,identity FROM organization_mcp_accounts ORDER BY owner_user_id")).rows;
      expect(accounts).toEqual(after.map(row => ({ id: row.account_id, extension_id: id, org_id: owner.organizationId, owner_user_id: row.owner_user_id,
        is_default: true, label: null, identity: null })));
      for (const row of after) expect(openMcpMaterial(row.envelope, binding(row.owner_user_id), keys)).toEqual({ tokens: { access_token: `fixture-${row.owner_user_id}`, token_type: "Bearer" } });
      // Positive control: a real sign-in change still reloads and fences.
      await pool.query("UPDATE organization_mcp_oauth SET sign_in_revision=sign_in_revision+1 WHERE owner_user_id=$1", [owner.userId]);
      await listener.query("SELECT 1");
      expect(notices).toEqual(["zeros_cloud_v2_logins"]);
      expect(await observed()).toEqual({ login_revision: beforeState.login_revision + 1, state: "revoked" });
    } finally { listener.release(); }
    // A grant may only name its own member's account on the same server.
    const theirs = randomUUID();
    await pool.query("INSERT INTO organization_mcp_accounts(id,extension_id,org_id,owner_user_id,is_default) VALUES($1,$2,$3,$4,true)",
      [theirs, idle, owner.organizationId, other.userId]);
    await expect(pool.query("UPDATE organization_mcp_oauth SET account_id=$1 WHERE owner_user_id=$2", [theirs, owner.userId]))
      .rejects.toMatchObject({ code: "23503" });
    await expect(pool.query("INSERT INTO organization_mcp_accounts(id,extension_id,org_id,owner_user_id,is_default) VALUES($1,$2,$3,$4,true)",
      [randomUUID(), id, owner.organizationId, owner.userId])).rejects.toMatchObject({ code: "23505" });
    expect(await withUserTx(pool, owner.userId, tx => tx.query("SELECT id FROM organization_mcp_accounts"))).toMatchObject({ rowCount: 0 });
  });

  it("adds member MCP choices beside existing servers without rewriting them, ending a turn or reloading a computer", async () => {
    await reset();
    const boundary = LADDER.indexOf("0312_mcp_member_choices.sql");
    expect(boundary).toBeGreaterThan(0);
    await applyThrough(boundary);
    const owner = await seedCredentialOwner(pool), other = await seedCredentialOwner(pool), id = randomUUID(), workspace = randomUUID();
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'member')", [owner.organizationId, other.userId]);
    await pool.query(`INSERT INTO organization_extensions(id,org_id,owner_user_id,kind,repository,revision,config,secret_names,secret_envelope,oauth_binding)
      VALUES($1,$2,NULL,'mcp',NULL,1,$3,$4,'{}',$5)`, [id, owner.organizationId,
      { name: "service", transport: "http", url: "https://mcp.example.test/mcp", auth: "oauth" }, { env: [], headers: [], oauthClientSecret: false }, "ab".repeat(32)]);
    await pool.query(`INSERT INTO cloud_v2_workspaces(id,org_id,creator_user_id,name,repository,branch,base_branch,state)
      VALUES($1,$2,$3,'Fixture','org/project','work','main','stopped')`, [workspace, owner.organizationId, owner.userId]);
    const turn = randomUUID(), seeder = await pool.connect();
    try {
      await seeder.query("BEGIN; SET LOCAL session_replication_role=replica");
      await seeder.query(`INSERT INTO cloud_v2_execution_contexts(id,workspace_id,org_id,user_id,kind,chat_id,user_message_id,dispatch_id,generation,chat_epoch,
      agent,selection,access_epoch,stop_generation,worker_boot_id,worker_token_hash,authority,expires_at)
      VALUES($1,$2,$3,$4,'turn','chat','message',gen_random_uuid(),1,0,'claude','{}',0,0,gen_random_uuid(),decode(repeat('ab',32),'hex'),'{}',now()+interval '1 hour')`,
      [turn, workspace, owner.organizationId, owner.userId]);
      await seeder.query("COMMIT");
    } finally { seeder.release(); }
    const observed = async () => (await pool.query(`SELECT (SELECT to_jsonb(e) FROM organization_extensions e WHERE id=$1) AS server,
      (SELECT login_revision::int FROM cloud_v2_workspaces WHERE id=$2) AS login_revision,
      (SELECT state FROM cloud_v2_execution_contexts WHERE id=$3) AS state`, [id, workspace, turn])).rows[0];
    const before = await observed(), listener = await pool.connect(), notices: string[] = [], mine = randomUUID(), theirs = randomUUID();
    try {
      listener.on("notification", message => notices.push(message.channel));
      await listener.query("LISTEN zeros_cloud_v2_logins");
      await applyAndRecord(LADDER[boundary]!);
      // Choices are written to their own tables: no server row changes, so no turn ends and no computer reloads.
      await pool.query("INSERT INTO organization_mcp_accounts(id,extension_id,org_id,owner_user_id,is_default) VALUES($1,$3,$4,$5,true),($2,$3,$4,$6,true)",
        [mine, theirs, id, owner.organizationId, owner.userId, other.userId]);
      await pool.query("INSERT INTO organization_mcp_member_off(extension_id,org_id,user_id) VALUES($1,$2,$3)", [id, owner.organizationId, owner.userId]);
      await pool.query("INSERT INTO organization_mcp_repository_exclusions(extension_id,repository,repository_id) VALUES($1,'org/project',42)", [id]);
      await pool.query("INSERT INTO organization_mcp_account_repositories(extension_id,owner_user_id,repository,account_id) VALUES($1,$2,'org/project',$3)",
        [id, owner.userId, mine]);
      await listener.query("SELECT 1");
      expect(notices).toEqual([]);
      expect(await observed()).toEqual(before);
    } finally { listener.release(); }
    // A repository uses only the member's own account on the same server, by its lowercase name.
    await expect(pool.query("INSERT INTO organization_mcp_account_repositories(extension_id,owner_user_id,repository,account_id) VALUES($1,$2,'org/other',$3)",
      [id, owner.userId, theirs])).rejects.toMatchObject({ code: "23503" });
    await expect(pool.query("INSERT INTO organization_mcp_repository_exclusions(extension_id,repository) VALUES($1,'Org/Other')", [id]))
      .rejects.toMatchObject({ code: "23514" });
    // A different repository that takes a name keeps its own row; one repository, or one name without an ID, has one row.
    await pool.query("INSERT INTO organization_mcp_repository_exclusions(extension_id,repository,repository_id) VALUES($1,'org/project',99)", [id]);
    await expect(pool.query("INSERT INTO organization_mcp_repository_exclusions(extension_id,repository,repository_id) VALUES($1,'org/renamed',42)", [id]))
      .rejects.toMatchObject({ code: "23505" });
    await pool.query("INSERT INTO organization_mcp_repository_exclusions(extension_id,repository) VALUES($1,'org/local')", [id]);
    await expect(pool.query("INSERT INTO organization_mcp_repository_exclusions(extension_id,repository) VALUES($1,'org/local')", [id]))
      .rejects.toMatchObject({ code: "23505" });
    // Removing the account returns the repository to the Default; leaving the organization forgets a turn-off.
    await pool.query("DELETE FROM organization_mcp_accounts WHERE id=$1", [mine]);
    await pool.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [owner.organizationId, owner.userId]);
    expect((await pool.query(`SELECT (SELECT count(*) FROM organization_mcp_account_repositories)::int AS accounts,
      (SELECT count(*) FROM organization_mcp_member_off)::int AS off, (SELECT count(*) FROM organization_mcp_repository_exclusions)::int AS excluded`)).rows[0])
      .toEqual({ accounts: 0, off: 0, excluded: 3 });
    for (const table of ["organization_mcp_member_off", "organization_mcp_repository_exclusions", "organization_mcp_account_repositories"]) {
      expect((await pool.query("SELECT relrowsecurity AS rls, relforcerowsecurity AS forced FROM pg_class WHERE relname=$1", [table])).rows[0])
        .toEqual({ rls: true, forced: true });
      expect(await withUserTx(pool, other.userId, tx => tx.query(`SELECT 1 FROM ${table}`))).toMatchObject({ rowCount: 0 });
    }
  });

  it("adds required MCP servers beside existing servers without rewriting them, ending a turn or reloading a computer", async () => {
    await reset();
    const boundary = LADDER.indexOf("0314_mcp_required_servers.sql");
    expect(boundary).toBeGreaterThan(0);
    await applyThrough(boundary);
    const owner = await seedCredentialOwner(pool), other = await seedCredentialOwner(pool), id = randomUUID(), workspace = randomUUID();
    await pool.query(`INSERT INTO organization_extensions(id,org_id,owner_user_id,kind,repository,revision,config,secret_names,secret_envelope,oauth_binding)
      VALUES($1,$2,NULL,'mcp',NULL,1,$3,$4,'{}',$5)`, [id, owner.organizationId,
      { name: "service", transport: "stdio", command: "server" }, { env: [], headers: [], oauthClientSecret: false }, "ab".repeat(32)]);
    await pool.query(`INSERT INTO cloud_v2_workspaces(id,org_id,creator_user_id,name,repository,branch,base_branch,state)
      VALUES($1,$2,$3,'Fixture','org/project','work','main','stopped')`, [workspace, owner.organizationId, owner.userId]);
    await pool.query("INSERT INTO organization_mcp_member_off(extension_id,org_id,user_id) VALUES($1,$2,$3)", [id, owner.organizationId, owner.userId]);
    const observed = async () => (await pool.query(`SELECT (SELECT to_jsonb(e) FROM organization_extensions e WHERE id=$1) AS server,
      (SELECT login_revision::int FROM cloud_v2_workspaces WHERE id=$2) AS login_revision,
      (SELECT count(*)::int FROM organization_mcp_member_off) AS off`, [id, workspace])).rows[0];
    const before = await observed(), listener = await pool.connect(), notices: string[] = [];
    try {
      listener.on("notification", message => notices.push(message.channel));
      await listener.query("LISTEN zeros_cloud_v2_logins");
      await applyAndRecord(LADDER[boundary]!);
      // Requiring a server writes its own table: the server row, a turn-off and the computer stay as they are.
      await pool.query("INSERT INTO organization_mcp_required(extension_id) VALUES($1)", [id]);
      await listener.query("SELECT 1");
      expect(notices).toEqual([]);
      expect(await observed()).toEqual(before);
    } finally { listener.release(); }
    await expect(pool.query("INSERT INTO organization_mcp_required(extension_id) VALUES($1)", [id])).rejects.toMatchObject({ code: "23505" });
    await expect(pool.query("INSERT INTO organization_mcp_required(extension_id) VALUES($1)", [randomUUID()])).rejects.toMatchObject({ code: "23503" });
    expect((await pool.query("SELECT relrowsecurity AS rls, relforcerowsecurity AS forced FROM pg_class WHERE relname='organization_mcp_required'")).rows[0])
      .toEqual({ rls: true, forced: true });
    expect(await withUserTx(pool, other.userId, tx => tx.query("SELECT 1 FROM organization_mcp_required"))).toMatchObject({ rowCount: 0 });
    await pool.query("DELETE FROM organization_extensions WHERE id=$1", [id]);
    expect((await pool.query("SELECT count(*)::int AS n FROM organization_mcp_required")).rows[0].n).toBe(0);
  });

  it("records a turn's MCP accounts beside its material and an older workspace's kept servers in their own table", async () => {
    await reset();
    const boundary = LADDER.indexOf("0315_mcp_turn_accounts_and_kept_servers.sql");
    expect(boundary).toBeGreaterThan(0);
    await applyThrough(boundary);
    const owner = await seedCredentialOwner(pool), other = await seedCredentialOwner(pool), workspace = randomUUID();
    await pool.query(`INSERT INTO cloud_v2_workspaces(id,org_id,creator_user_id,name,repository,branch,base_branch,state)
      VALUES($1,$2,$3,'Fixture','org/project','work','main','stopped')`, [workspace, owner.organizationId, owner.userId]);
    const before = (await pool.query("SELECT to_jsonb(w) AS row FROM cloud_v2_workspaces w WHERE id=$1", [workspace])).rows[0].row;
    await applyAndRecord(LADDER[boundary]!);
    expect((await pool.query("SELECT to_jsonb(w) AS row FROM cloud_v2_workspaces w WHERE id=$1", [workspace])).rows[0].row).toEqual(before);
    expect((await pool.query(`SELECT data_type,is_nullable FROM information_schema.columns
      WHERE table_name='cloud_v2_execution_contexts' AND column_name='mcp_accounts'`)).rows).toEqual([{ data_type: "jsonb", is_nullable: "YES" }]);
    const server = randomUUID();
    await pool.query("INSERT INTO cloud_v2_workspace_mcp_servers(workspace_id,delivered) VALUES($1,$2)", [workspace, [server]]);
    expect((await pool.query("SELECT delivered::text[],kept::text[] FROM cloud_v2_workspace_mcp_servers")).rows).toEqual([{ delivered: [server], kept: [] }]);
    await expect(pool.query("INSERT INTO cloud_v2_workspace_mcp_servers(workspace_id) VALUES($1)", [randomUUID()])).rejects.toMatchObject({ code: "23503" });
    expect((await pool.query("SELECT relrowsecurity AS rls, relforcerowsecurity AS forced FROM pg_class WHERE relname='cloud_v2_workspace_mcp_servers'")).rows[0])
      .toEqual({ rls: true, forced: true });
    expect(await withUserTx(pool, other.userId, tx => tx.query("SELECT 1 FROM cloud_v2_workspace_mcp_servers"))).toMatchObject({ rowCount: 0 });
    await pool.query("DELETE FROM cloud_v2_workspaces WHERE id=$1", [workspace]);
    expect((await pool.query("SELECT count(*)::int AS n FROM cloud_v2_workspace_mcp_servers")).rows[0].n).toBe(0);
  });

  const runLegacyMigrations = async () => {
    await pool.query("CREATE TABLE IF NOT EXISTS schema_migrations(name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())");
    const applied = new Set((await pool.query<{name:string}>("SELECT name FROM schema_migrations")).rows.map(row=>row.name));
    const pending = LADDER.filter(file=>file < "0182_" && !applied.has(file));
    for (const file of pending) await applyAndRecord(file);
    return pending;
  };

  it("adds kept removed MCP servers beside existing ones without rewriting them, ending a turn or reloading a computer", async () => {
    await reset();
    const boundary = LADDER.indexOf("0316_mcp_removed_servers.sql");
    expect(boundary).toBeGreaterThan(0);
    await applyThrough(boundary);
    const owner = await seedCredentialOwner(pool), other = await seedCredentialOwner(pool), id = randomUUID(), workspace = randomUUID();
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'member')", [owner.organizationId, other.userId]);
    await pool.query(`INSERT INTO organization_extensions(id,org_id,owner_user_id,kind,repository,revision,config,secret_names,secret_envelope,oauth_binding)
      VALUES($1,$2,NULL,'mcp',NULL,1,$3,$4,'{}',$5)`, [id, owner.organizationId,
      { name: "service", transport: "http", url: "https://mcp.example.test/mcp", auth: "oauth" }, { env: [], headers: [], oauthClientSecret: false }, "ab".repeat(32)]);
    await pool.query("INSERT INTO organization_mcp_member_off(extension_id,org_id,user_id) VALUES($1,$2,$3)", [id, owner.organizationId, other.userId]);
    await pool.query(`INSERT INTO cloud_v2_workspaces(id,org_id,creator_user_id,name,repository,branch,base_branch,state)
      VALUES($1,$2,$3,'Fixture','org/project','work','main','stopped')`, [workspace, owner.organizationId, owner.userId]);
    const turn = randomUUID(), seeder = await pool.connect();
    try {
      await seeder.query("BEGIN; SET LOCAL session_replication_role=replica");
      await seeder.query(`INSERT INTO cloud_v2_execution_contexts(id,workspace_id,org_id,user_id,kind,chat_id,user_message_id,dispatch_id,generation,chat_epoch,
      agent,selection,access_epoch,stop_generation,worker_boot_id,worker_token_hash,authority,expires_at)
      VALUES($1,$2,$3,$4,'turn','chat','message',gen_random_uuid(),1,0,'claude','{}',0,0,gen_random_uuid(),decode(repeat('ab',32),'hex'),'{}',now()+interval '1 hour')`,
      [turn, workspace, owner.organizationId, owner.userId]);
      await seeder.query("COMMIT");
    } finally { seeder.release(); }
    const observed = async () => (await pool.query(`SELECT (SELECT to_jsonb(e) FROM organization_extensions e WHERE id=$1) AS server,
      (SELECT jsonb_agg(to_jsonb(o)) FROM organization_mcp_member_off o WHERE extension_id=$1) AS choices,
      (SELECT login_revision::int FROM cloud_v2_workspaces WHERE id=$2) AS login_revision,
      (SELECT state FROM cloud_v2_execution_contexts WHERE id=$3) AS state`, [id, workspace, turn])).rows[0];
    const before = await observed(), listener = await pool.connect(), notices: string[] = [], kept = randomUUID();
    try {
      listener.on("notification", message => notices.push(message.channel));
      await listener.query("LISTEN zeros_cloud_v2_logins");
      await applyAndRecord(LADDER[boundary]!);
      // Keeping a removed server writes only the new tables.
      await pool.query("INSERT INTO organization_mcp_removed(id,org_id,owner_user_id,server) VALUES($1,$2,NULL,'{}')", [kept, owner.organizationId]);
      await pool.query("INSERT INTO organization_mcp_removed_members(server_id,org_id,user_id) VALUES($1,$2,$3),($1,$2,$4)",
        [kept, owner.organizationId, owner.userId, other.userId]);
      await listener.query("SELECT 1");
      expect(notices).toEqual([]);
      expect(await observed()).toEqual(before);
    } finally { listener.release(); }
    for (const table of ["organization_mcp_removed", "organization_mcp_removed_members"]) {
      expect((await pool.query("SELECT relrowsecurity AS rls, relforcerowsecurity AS forced FROM pg_class WHERE relname=$1", [table])).rows[0])
        .toEqual({ rls: true, forced: true });
      expect((await pool.query(`SELECT count(*)::int AS count FROM ${table}`)).rows[0].count).toBeGreaterThan(0);
      expect(await withUserTx(pool, owner.userId, tx => tx.query(`SELECT 1 FROM ${table}`))).toMatchObject({ rowCount: 0 });
    }
    // Its owner must belong to the organization, and it keeps an object.
    await expect(pool.query("INSERT INTO organization_mcp_removed(id,org_id,owner_user_id,server) VALUES($1,$2,$3,'{}')",
      [randomUUID(), owner.organizationId, randomUUID()])).rejects.toMatchObject({ code: "23503" });
    await expect(pool.query("INSERT INTO organization_mcp_removed(id,org_id,server) VALUES($1,$2,'[]')", [randomUUID(), owner.organizationId]))
      .rejects.toMatchObject({ code: "23514" });
    // Leaving the organization forgets that member's kept sign-ins and choices; removing it forgets the server.
    await pool.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [owner.organizationId, other.userId]);
    expect((await pool.query("SELECT user_id FROM organization_mcp_removed_members")).rows).toEqual([{ user_id: owner.userId }]);
    await pool.query("DELETE FROM organization_mcp_removed WHERE id=$1", [kept]);
    expect((await pool.query("SELECT count(*)::int AS count FROM organization_mcp_removed_members")).rows[0].count).toBe(0);
  });

  it("adds MCP server authors without rewriting a server, ending a turn or reloading a computer", async () => {
    await reset();
    const boundary = LADDER.indexOf("0322_mcp_server_authors.sql");
    expect(boundary).toBeGreaterThan(0);
    await applyThrough(boundary);
    const owner = await seedCredentialOwner(pool), id = randomUUID(), workspace = randomUUID(), kept = randomUUID();
    await pool.query(`INSERT INTO organization_extensions(id,org_id,owner_user_id,kind,repository,revision,config,secret_names,secret_envelope,oauth_binding)
      VALUES($1,$2,NULL,'mcp',NULL,1,$3,$4,'{}',$5)`, [id, owner.organizationId,
      { name: "service", transport: "http", url: "https://mcp.example.test/mcp", auth: "oauth" }, { env: [], headers: [], oauthClientSecret: false }, "ab".repeat(32)]);
    await pool.query("INSERT INTO organization_mcp_removed(id,org_id,owner_user_id,server) VALUES($1,$2,NULL,'{}')", [kept, owner.organizationId]);
    await pool.query(`INSERT INTO cloud_v2_workspaces(id,org_id,creator_user_id,name,repository,branch,base_branch,state)
      VALUES($1,$2,$3,'Fixture','org/project','work','main','stopped')`, [workspace, owner.organizationId, owner.userId]);
    const turn = randomUUID(), seeder = await pool.connect();
    try {
      await seeder.query("BEGIN; SET LOCAL session_replication_role=replica");
      await seeder.query(`INSERT INTO cloud_v2_execution_contexts(id,workspace_id,org_id,user_id,kind,chat_id,user_message_id,dispatch_id,generation,chat_epoch,
      agent,selection,access_epoch,stop_generation,worker_boot_id,worker_token_hash,authority,expires_at)
      VALUES($1,$2,$3,$4,'turn','chat','message',gen_random_uuid(),1,0,'claude','{}',0,0,gen_random_uuid(),decode(repeat('ab',32),'hex'),'{}',now()+interval '1 hour')`,
      [turn, workspace, owner.organizationId, owner.userId]);
      await seeder.query("COMMIT");
    } finally { seeder.release(); }
    const observed = async () => (await pool.query(`SELECT (SELECT to_jsonb(e)-'created_by' FROM organization_extensions e WHERE id=$1) AS server,
      (SELECT xmin::text FROM organization_extensions WHERE id=$1) AS version,
      (SELECT xmin::text FROM organization_mcp_removed WHERE id=$4) AS removed_version,
      (SELECT login_revision::int FROM cloud_v2_workspaces WHERE id=$2) AS login_revision,
      (SELECT state FROM cloud_v2_execution_contexts WHERE id=$3) AS state`, [id, workspace, turn, kept])).rows[0];
    const before = await observed(), listener = await pool.connect(), notices: string[] = [];
    try {
      listener.on("notification", message => notices.push(message.channel));
      await listener.query("LISTEN zeros_cloud_v2_logins");
      await applyAndRecord(LADDER[boundary]!);
      await listener.query("SELECT 1");
      expect(notices).toEqual([]);
      // No row was written: the same row versions, the turn still running.
      expect(await observed()).toEqual(before);
    } finally { listener.release(); }
    expect((await pool.query("SELECT created_by FROM organization_extensions WHERE id=$1", [id])).rows).toEqual([{ created_by: null }]);
    expect((await pool.query("SELECT removed_by FROM organization_mcp_removed WHERE id=$1", [kept])).rows).toEqual([{ removed_by: null }]);
    expect((await pool.query(`SELECT table_name,data_type,is_nullable FROM information_schema.columns
      WHERE (table_name,column_name) IN (('organization_extensions','created_by'),('organization_mcp_removed','removed_by')) ORDER BY table_name`)).rows)
      .toEqual([{ table_name: "organization_extensions", data_type: "uuid", is_nullable: "YES" }, { table_name: "organization_mcp_removed", data_type: "uuid", is_nullable: "YES" }]);
    // No foreign key: deleting an author never writes a server row.
    expect((await pool.query(`SELECT count(*)::int AS count FROM pg_constraint c JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=ANY(c.conkey)
      WHERE c.contype='f' AND a.attname IN ('created_by','removed_by') AND c.conrelid IN ('organization_extensions'::regclass,'organization_mcp_removed'::regclass)`)).rows[0].count).toBe(0);
  });

  it("adds MCP connection checks beside existing servers without rewriting them, ending a turn or reloading a computer", async () => {
    await reset();
    const boundary = LADDER.indexOf("0323_mcp_server_checks.sql");
    expect(boundary).toBeGreaterThan(0);
    await applyThrough(boundary);
    const owner = await seedCredentialOwner(pool), other = await seedCredentialOwner(pool), id = randomUUID(), workspace = randomUUID();
    await pool.query(`INSERT INTO organization_extensions(id,org_id,owner_user_id,kind,repository,revision,config,secret_names,secret_envelope,oauth_binding)
      VALUES($1,$2,NULL,'mcp',NULL,1,$3,$4,'{}',$5)`, [id, owner.organizationId,
      { name: "service", transport: "http", url: "https://mcp.example.test/mcp" }, { env: [], headers: [], oauthClientSecret: false }, "ab".repeat(32)]);
    await pool.query(`INSERT INTO cloud_v2_workspaces(id,org_id,creator_user_id,name,repository,branch,base_branch,state)
      VALUES($1,$2,$3,'Fixture','org/project','work','main','stopped')`, [workspace, owner.organizationId, owner.userId]);
    const observed = async () => (await pool.query(`SELECT (SELECT to_jsonb(e) FROM organization_extensions e WHERE id=$1) AS server,
      (SELECT xmin::text FROM organization_extensions WHERE id=$1) AS version,
      (SELECT login_revision::int FROM cloud_v2_workspaces WHERE id=$2) AS login_revision`, [id, workspace])).rows[0];
    const before = await observed(), listener = await pool.connect(), notices: string[] = [];
    try {
      listener.on("notification", message => notices.push(message.channel));
      await listener.query("LISTEN zeros_cloud_v2_logins");
      await applyAndRecord(LADDER[boundary]!);
      // A check writes only its own table.
      await pool.query("INSERT INTO organization_mcp_checks(extension_id,org_id,user_id,revision,status,tool_count) VALUES($1,$2,$3,1,'connected',12)",
        [id, owner.organizationId, owner.userId]);
      await listener.query("SELECT 1");
      expect(notices).toEqual([]);
      expect(await observed()).toEqual(before);
    } finally { listener.release(); }
    expect((await pool.query("SELECT relrowsecurity AS rls, relforcerowsecurity AS forced FROM pg_class WHERE relname='organization_mcp_checks'")).rows[0])
      .toEqual({ rls: true, forced: true });
    expect(await withUserTx(pool, owner.userId, tx => tx.query("SELECT 1 FROM organization_mcp_checks"))).toMatchObject({ rowCount: 0 });
    // Only a member of the server's organization checks it, with a known status and a bounded count.
    await expect(pool.query("INSERT INTO organization_mcp_checks(extension_id,org_id,user_id,revision,status) VALUES($1,$2,$3,1,'failed')",
      [id, owner.organizationId, other.userId])).rejects.toMatchObject({ code: "23503" });
    await expect(pool.query("UPDATE organization_mcp_checks SET status='unknown'")).rejects.toMatchObject({ code: "23514" });
    await expect(pool.query("UPDATE organization_mcp_checks SET tool_count=5000")).rejects.toMatchObject({ code: "23514" });
    // Removing the server or leaving the organization forgets its checks.
    await pool.query("DELETE FROM organization_extensions WHERE id=$1", [id]);
    expect((await pool.query("SELECT count(*)::int AS n FROM organization_mcp_checks")).rows[0].n).toBe(0);
  });

  it("adds members' own MCP tool rules beside existing servers without rewriting them, ending a turn or reloading a computer", async () => {
    await reset();
    const boundary = LADDER.indexOf("0327_mcp_member_tool_rules.sql");
    expect(boundary).toBeGreaterThan(0);
    await applyThrough(boundary);
    const owner = await seedCredentialOwner(pool), other = await seedCredentialOwner(pool), id = randomUUID(), workspace = randomUUID(), kept = randomUUID();
    await pool.query(`INSERT INTO organization_extensions(id,org_id,owner_user_id,kind,repository,revision,config,secret_names,secret_envelope,oauth_binding)
      VALUES($1,$2,NULL,'mcp',NULL,1,$3,$4,'{}',$5)`, [id, owner.organizationId,
      { name: "service", transport: "http", url: "https://mcp.example.test/mcp" }, { env: [], headers: [], oauthClientSecret: false }, "ab".repeat(32)]);
    await pool.query(`INSERT INTO cloud_v2_workspaces(id,org_id,creator_user_id,name,repository,branch,base_branch,state)
      VALUES($1,$2,$3,'Fixture','org/project','work','main','stopped')`, [workspace, owner.organizationId, owner.userId]);
    await pool.query("INSERT INTO organization_mcp_removed(id,org_id,owner_user_id,server) VALUES($1,$2,NULL,'{}')", [kept, owner.organizationId]);
    await pool.query("INSERT INTO organization_mcp_removed_members(server_id,org_id,user_id) VALUES($1,$2,$3)", [kept, owner.organizationId, owner.userId]);
    const observed = async () => (await pool.query(`SELECT (SELECT to_jsonb(e) FROM organization_extensions e WHERE id=$1) AS server,
      (SELECT xmin::text FROM organization_extensions WHERE id=$1) AS version,
      (SELECT login_revision::int FROM cloud_v2_workspaces WHERE id=$2) AS login_revision`, [id, workspace])).rows[0];
    const before = await observed(), listener = await pool.connect(), notices: string[] = [];
    try {
      listener.on("notification", message => notices.push(message.channel));
      await listener.query("LISTEN zeros_cloud_v2_logins");
      await applyAndRecord(LADDER[boundary]!);
      // A member's rules write only their own table.
      await pool.query("INSERT INTO organization_mcp_member_tool_rules(extension_id,org_id,user_id,rules) VALUES($1,$2,$3,$4)",
        [id, owner.organizationId, owner.userId, { v: 1, tools: { write: "off" } }]);
      await listener.query("SELECT 1");
      expect(notices).toEqual([]);
      expect(await observed()).toEqual(before);
    } finally { listener.release(); }
    // A member kept before this migration keeps no rules.
    expect((await pool.query("SELECT member_tool_rules FROM organization_mcp_removed_members WHERE server_id=$1", [kept])).rows).toEqual([{ member_tool_rules: [] }]);
    await expect(pool.query("UPDATE organization_mcp_removed_members SET member_tool_rules='{}'")).rejects.toMatchObject({ code: "23514" });
    expect((await pool.query("SELECT relrowsecurity AS rls, relforcerowsecurity AS forced FROM pg_class WHERE relname='organization_mcp_member_tool_rules'")).rows[0])
      .toEqual({ rls: true, forced: true });
    expect(await withUserTx(pool, owner.userId, tx => tx.query("SELECT 1 FROM organization_mcp_member_tool_rules"))).toMatchObject({ rowCount: 0 });
    // Only a member of the server's organization keeps rules, one set each, of the stored shape.
    await expect(pool.query("INSERT INTO organization_mcp_member_tool_rules(extension_id,org_id,user_id,rules) VALUES($1,$2,$3,'{\"v\":1}')",
      [id, owner.organizationId, other.userId])).rejects.toMatchObject({ code: "23503" });
    await expect(pool.query("INSERT INTO organization_mcp_member_tool_rules(extension_id,org_id,user_id,rules) VALUES($1,$2,$3,'{\"v\":1}')",
      [id, owner.organizationId, owner.userId])).rejects.toMatchObject({ code: "23505" });
    for (const rules of ['[]', '{"v":2}', '{}'])
      await expect(pool.query("UPDATE organization_mcp_member_tool_rules SET rules=$1::jsonb", [rules])).rejects.toMatchObject({ code: "23514" });
    // Leaving the organization or removing the server forgets them.
    await pool.query("DELETE FROM organization_extensions WHERE id=$1", [id]);
    expect((await pool.query("SELECT count(*)::int AS n FROM organization_mcp_member_tool_rules")).rows[0].n).toBe(0);
  });

  it("adds chosen MCP server logos beside existing servers without rewriting them, ending a turn or reloading a computer", async () => {
    await reset();
    const boundary = LADDER.indexOf("0329_mcp_server_logos.sql");
    expect(boundary).toBeGreaterThan(0);
    await applyThrough(boundary);
    const owner = await seedCredentialOwner(pool), id = randomUUID(), workspace = randomUUID(), kept = randomUUID();
    await pool.query(`INSERT INTO organization_extensions(id,org_id,owner_user_id,kind,repository,revision,config,secret_names,secret_envelope,oauth_binding)
      VALUES($1,$2,NULL,'mcp',NULL,1,$3,$4,'{}',$5)`, [id, owner.organizationId,
      { name: "service", transport: "http", url: "https://mcp.example.test/mcp" }, { env: [], headers: [], oauthClientSecret: false }, "ab".repeat(32)]);
    await pool.query(`INSERT INTO cloud_v2_workspaces(id,org_id,creator_user_id,name,repository,branch,base_branch,state)
      VALUES($1,$2,$3,'Fixture','org/project','work','main','stopped')`, [workspace, owner.organizationId, owner.userId]);
    await pool.query("INSERT INTO organization_mcp_removed(id,org_id,owner_user_id,server) VALUES($1,$2,NULL,'{}')", [kept, owner.organizationId]);
    const logo = "data:image/png;base64,iVBORw0KGgo=";
    const observed = async () => (await pool.query(`SELECT (SELECT to_jsonb(e) FROM organization_extensions e WHERE id=$1) AS server,
      (SELECT xmin::text FROM organization_extensions WHERE id=$1) AS version,
      (SELECT login_revision::int FROM cloud_v2_workspaces WHERE id=$2) AS login_revision`, [id, workspace])).rows[0];
    const before = await observed(), listener = await pool.connect(), notices: string[] = [];
    try {
      listener.on("notification", message => notices.push(message.channel));
      await listener.query("LISTEN zeros_cloud_v2_logins");
      await applyAndRecord(LADDER[boundary]!);
      // A logo writes only its own table.
      await pool.query("INSERT INTO organization_mcp_logos(extension_id,org_id,logo,updated_by) VALUES($1,$2,$3,$4)", [id, owner.organizationId, logo, owner.userId]);
      await pool.query("UPDATE organization_mcp_logos SET logo=$2 WHERE extension_id=$1", [id, logo]);
      await listener.query("SELECT 1");
      expect(notices).toEqual([]);
      expect(await observed()).toEqual(before);
    } finally { listener.release(); }
    // A server removed before this migration kept no logo.
    expect((await pool.query("SELECT logo FROM organization_mcp_removed WHERE id=$1", [kept])).rows).toEqual([{ logo: null }]);
    expect((await pool.query("SELECT relrowsecurity AS rls, relforcerowsecurity AS forced FROM pg_class WHERE relname='organization_mcp_logos'")).rows[0])
      .toEqual({ rls: true, forced: true });
    expect(await withUserTx(pool, owner.userId, tx => tx.query("SELECT 1 FROM organization_mcp_logos"))).toMatchObject({ rowCount: 0 });
    // Only a PNG data URL within the size limit; never SVG or an address.
    for (const bad of [`data:image/svg+xml;base64,${Buffer.from("<svg/>").toString("base64")}`, "https://example.test/logo.png",
      `data:image/png;base64,${"A".repeat(32_768)}`])
      await expect(pool.query("UPDATE organization_mcp_logos SET logo=$1", [bad])).rejects.toMatchObject({ code: "23514" });
    // Removing the server forgets its logo.
    await pool.query("DELETE FROM organization_extensions WHERE id=$1", [id]);
    expect((await pool.query("SELECT count(*)::int AS n FROM organization_mcp_logos")).rows[0].n).toBe(0);
  });

  it("reads every existing Cloud Computer row unchanged once projects exist, and guards the new receipts", async () => {
    await reset();
    const boundary = LADDER.indexOf("0257_cloud_projects.sql");
    expect(boundary).toBeGreaterThan(0);
    await applyThrough(boundary);
    const user = randomUUID(), org = randomUUID(), build = randomUUID(), workspace = randomUUID();
    const recipe = { repositories: [{ repository: "former/project", setup: "echo fixture", commit: "a".repeat(40), branch: "main" }] };
    await pool.query("INSERT INTO users(id,email) VALUES($1,'migration-ready-copies@example.test')", [user]);
    await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed) VALUES($1,$2,'Migration ready copies',$3,false,true)", [org, `copies-${org}`, user]);
    await pool.query(`INSERT INTO cloud_v2_computer_builds(id,org_id,version,recipe,state,snapshot_id,created_by,source_policy_version)
      VALUES($1,$2,1,$3,'succeeded','retained-snapshot',$4,3)`, [build, org, JSON.stringify(recipe), user]);
    await pool.query("INSERT INTO cloud_v2_computers(org_id,active_build_id,snapshot_name,recipe_revision) VALUES($1,$2,'retained-snapshot',4)", [org, build]);
    await pool.query(`INSERT INTO cloud_v2_workspaces(id,org_id,creator_user_id,name,repository,branch,base_branch,state)
      VALUES($1,$2,$3,'Existing','former/project','zeros/existing','main','running')`, [workspace, org, user]);
    const previousBuild = (await pool.query("SELECT * FROM cloud_v2_computer_builds WHERE id=$1", [build])).rows[0];
    const previousComputer = (await pool.query("SELECT * FROM cloud_v2_computers WHERE org_id=$1", [org])).rows[0];
    const previousOrganization = (await pool.query("SELECT * FROM organizations WHERE id=$1", [org])).rows[0];
    const previousWorkspace = (await pool.query("SELECT * FROM cloud_v2_workspaces WHERE id=$1", [workspace])).rows[0];
    await applyAndRecord(LADDER[boundary]!);
    expect((await pool.query("SELECT * FROM cloud_v2_computer_builds WHERE id=$1", [build])).rows[0])
      .toEqual({ ...previousBuild, install_script: null, base_only: false, base_shared: false });
    expect((await pool.query("SELECT * FROM cloud_v2_computers WHERE org_id=$1", [org])).rows[0]).toEqual({ ...previousComputer, install_script: null });
    expect((await pool.query("SELECT * FROM organizations WHERE id=$1", [org])).rows[0]).toEqual({ ...previousOrganization, cloud_personal_projects_allowed: true });
    // Existing workspaces belong to no project and stay visible to the team.
    expect((await pool.query("SELECT * FROM cloud_v2_workspaces WHERE id=$1", [workspace])).rows[0])
      .toEqual({ ...previousWorkspace, private_owner_user_id: null, project_id: null });
    const project = randomUUID();
    await pool.query("INSERT INTO cloud_projects(id,org_id,name,level) VALUES($1,$2,'Project','organization')", [project, org]);
    // A personal project has its member; an organization project has none. Names are unique per level and member.
    await expect(pool.query("INSERT INTO cloud_projects(id,org_id,name,level) VALUES($1,$2,'Mine','personal')", [randomUUID(), org])).rejects.toThrow();
    await expect(pool.query("INSERT INTO cloud_projects(id,org_id,name,level) VALUES($1,$2,'project','organization')", [randomUUID(), org])).rejects.toThrow();
    await pool.query("INSERT INTO cloud_projects(id,org_id,name,level,owner_user_id) VALUES($1,$2,'project','personal',$3)", [randomUUID(), org, user]);
    await pool.query("INSERT INTO cloud_project_repositories(project_id,position,repository,repository_id) VALUES($1,0,'former/project','42')", [project]);
    await expect(pool.query("INSERT INTO cloud_project_repositories(project_id,position,repository,repository_id) VALUES($1,1,'Former/Other','43')", [project])).rejects.toThrow();
    const copy = (generation: number, state: string, projectId = project) => pool.query(
      `INSERT INTO cloud_v2_ready_copies(id,org_id,project_id,generation,state,idempotency_key) VALUES($1,$2,$3,$4,$5,$6)`,
      [randomUUID(), org, projectId, generation, state, `ready-copy:${randomUUID()}`]);
    await copy(1, "ready");
    // One ready and one building generation per project.
    await expect(copy(2, "ready")).rejects.toThrow();
    await copy(2, "building");
    await expect(copy(3, "building")).rejects.toThrow();
    for (const table of ["cloud_github_installations", "cloud_projects", "cloud_project_repositories", "cloud_v2_ready_copies", "cloud_v2_ready_copy_forks", "cloud_v2_ready_copy_secrets"])
      expect((await pool.query("SELECT relrowsecurity AS rls, relforcerowsecurity AS forced FROM pg_class WHERE relname=$1", [table])).rows[0])
        .toEqual({ rls: true, forced: true });
  });

  it("backfills each existing workspace as its first repository and keeps that row current for writers that know only the workspace", async () => {
    await reset();
    const boundary = LADDER.indexOf("0258_cloud_workspace_repositories.sql");
    expect(boundary).toBeGreaterThan(0);
    await applyThrough(boundary);
    const user = randomUUID(), org = randomUUID(), bound = randomUUID(), unbound = randomUUID();
    await pool.query("INSERT INTO users(id,email) VALUES($1,'migration-workspace-repositories@example.test')", [user]);
    await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed) VALUES($1,$2,'Repositories',$3,false,true)", [org, `repos-${org}`, user]);
    for (const [id, repository] of [[bound, "Withso/Zeros"], [unbound, "withso/web"]] as const)
      await pool.query(`INSERT INTO cloud_v2_workspaces(id,org_id,creator_user_id,name,repository,branch,base_branch,state,base_commit)
        VALUES($1,$2,$3,'w',$4,'zeros/w','main','running',$5)`, [id, org, user, repository, id === bound ? "a".repeat(40) : null]);
    await pool.query("INSERT INTO cloud_v2_github_sources(workspace_id,source_repository,repository_id) VALUES($1,'withso/zeros',42)", [bound]);
    const before = (await pool.query("SELECT * FROM cloud_v2_workspaces WHERE org_id=$1 ORDER BY id", [org])).rows;
    await applyAndRecord(LADDER[boundary]!);
    expect((await pool.query("SELECT * FROM cloud_v2_workspaces WHERE org_id=$1 ORDER BY id", [org])).rows).toEqual(before.map(row => ({ ...row, folder: null, checkout_path: null })));
    const rows = async () => (await pool.query(`SELECT workspace_id, position, repository, repository_id::text, folder, branch, base_branch, base_commit
      FROM cloud_v2_workspace_repositories ORDER BY workspace_id, position`)).rows;
    expect(await rows()).toEqual([
      { workspace_id: bound, position: 0, repository: "Withso/Zeros", repository_id: "42", folder: null, branch: "zeros/w", base_branch: "main", base_commit: "a".repeat(40) },
      { workspace_id: unbound, position: 0, repository: "withso/web", repository_id: null, folder: null, branch: "zeros/w", base_branch: "main", base_commit: null },
    ].sort((a, b) => a.workspace_id.localeCompare(b.workspace_id)));
    // The previous release only writes the workspace row; its first repository follows.
    const later = randomUUID();
    await pool.query(`INSERT INTO cloud_v2_workspaces(id,org_id,creator_user_id,name,repository,branch,base_branch,state)
      VALUES($1,$2,$3,'w','withso/api','zeros/a','main','creating')`, [later, org, user]);
    await pool.query("UPDATE cloud_v2_workspaces SET repository='withso/api-renamed', base_branch='next', base_commit=$2 WHERE id=$1", [later, "b".repeat(40)]);
    expect((await pool.query("SELECT repository, branch, base_branch, base_commit FROM cloud_v2_workspace_repositories WHERE workspace_id=$1", [later])).rows)
      .toEqual([{ repository: "withso/api-renamed", branch: "zeros/a", base_branch: "next", base_commit: "b".repeat(40) }]);
    // One repository once per workspace, by name and by folder.
    await expect(pool.query(`INSERT INTO cloud_v2_workspace_repositories(workspace_id,position,repository,branch,base_branch) VALUES($1,1,'WITHSO/API-RENAMED','b','main')`, [later]))
      .rejects.toThrow();
    for (const table of ["cloud_v2_workspace_repositories", "cloud_v2_github_workspace_repositories", "cloud_workspace_environment_repository_pins"])
      expect((await pool.query("SELECT relrowsecurity AS rls, relforcerowsecurity AS forced FROM pg_class WHERE relname=$1", [table])).rows[0])
        .toEqual({ rls: true, forced: true });
  });

  it("retains existing Computer logs and recipes without inventing source IDs during the provenance upgrade", async () => {
    const boundary = LADDER.indexOf("0212_cloud_computer_source_provenance.sql");
    await applyThrough(boundary);
    const user = randomUUID(), org = randomUUID(), build = randomUUID();
    const recipe = { repositories: [{ repository: "former/project", setup: "echo fixture", commit: "a".repeat(40) }] };
    await pool.query("INSERT INTO users(id,email) VALUES($1,'migration-provenance@example.test')", [user]);
    await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed) VALUES($1,$2,'Migration provenance',$3,false,true)", [org, `source-${org}`, user]);
    await pool.query(`INSERT INTO cloud_v2_computer_builds(id,org_id,version,recipe,state,snapshot_id,created_by,source_policy_version,log)
      VALUES($1,$2,1,$3,'succeeded','retained-snapshot',$4,2,'retained-source-canary')`, [build, org, JSON.stringify(recipe), user]);
    await pool.query("INSERT INTO cloud_v2_computers(org_id,active_build_id,snapshot_name,recipe,recipe_revision) VALUES($1,$2,'retained-snapshot',$3,7)", [org, build, JSON.stringify(recipe)]);
    const previousBuild = (await pool.query("SELECT * FROM cloud_v2_computer_builds WHERE id=$1", [build])).rows[0];
    const previousComputer = (await pool.query("SELECT * FROM cloud_v2_computers WHERE org_id=$1", [org])).rows[0];
    await applyAndRecord(LADDER[boundary]!);
    expect((await pool.query("SELECT * FROM cloud_v2_computer_builds WHERE id=$1", [build])).rows[0]).toEqual({ ...previousBuild, source_targets: null });
    expect((await pool.query("SELECT * FROM cloud_v2_computers WHERE org_id=$1", [org])).rows[0]).toEqual({ ...previousComputer, recipe_source_targets: null });
    await expect(pool.query("UPDATE cloud_v2_computer_builds SET source_targets=$2 WHERE id=$1", [build,
      JSON.stringify([{ repository: "former/project", repositoryId: "99" }])])).rejects.toThrow("source identities are immutable");
  });

  it("preserves every historical source on legacy disks and never promotes an old image to clean", async () => {
    await applyThrough(LADDER.indexOf("0206_github_authorization_generations.sql"));
    const user = randomUUID(), org = randomUUID(), old = randomUUID(), current = randomUUID(), pinned = randomUUID(), unknown = randomUUID();
    await pool.query("INSERT INTO users(id,email) VALUES($1,'migration-source@example.test')", [user]);
    await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed) VALUES($1,$2,'Migration source',$3,false,true)", [org, `source-${org}`, user]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner')", [org, user]);
    for (const [index, build, repository] of [[1, old, "Example/Removed"], [2, current, "example/selected"]] as const)
      await pool.query(`INSERT INTO cloud_v2_computer_builds(id,org_id,version,recipe,state,snapshot_id,created_by)
        VALUES($1,$2,$3,$4,'succeeded',$5,$6)`, [build, org, index, JSON.stringify({ repositories: [{ repository }] }), `legacy-${index}`, user]);
    await pool.query(`INSERT INTO cloud_v2_workspaces(id,org_id,creator_user_id,name,repository,branch,base_branch,state,computer_build_id)
      VALUES($1,$2,$3,'Pinned','example/selected','work','main','stopped',$4),
            ($5,$2,$3,'Unknown','example/selected','other','main','stopped',NULL)`, [pinned, org, user, current, unknown]);
    await runMigrations(pool);
    const rows = (await pool.query("SELECT id,source_repositories FROM cloud_v2_workspaces WHERE org_id=$1", [org])).rows;
    expect(rows.find(row => row.id === pinned).source_repositories).toEqual(["example/removed", "example/selected"]);
    expect(rows.find(row => row.id === unknown).source_repositories).toBeNull();
    expect((await pool.query("SELECT DISTINCT source_policy_version FROM cloud_v2_computer_builds WHERE org_id=$1", [org])).rows).toEqual([{ source_policy_version: 1 }]);
    await expect(pool.query("UPDATE cloud_v2_workspaces SET source_repositories=ARRAY['example/selected'] WHERE id=$1", [pinned])).rejects.toThrow("source scope is immutable");
    await pool.query("UPDATE cloud_v2_workspaces SET computer_build_id=$2 WHERE id=$1", [pinned, old]);
    expect((await pool.query("SELECT source_repositories FROM cloud_v2_workspaces WHERE id=$1", [pinned])).rows[0].source_repositories).toEqual(["example/removed", "example/selected"]);
  });

  const seedLegacyCloudTenant = async (input: {
    userId: string;
    organizationId: string;
    teamId: string;
    workspaces: Array<{
      id: string;
      repositoryOwner: string;
      repositoryName: string;
      generations?: number;
    }>;
  }) => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`INSERT INTO users (id, email) VALUES ($1, $2)`, [
        input.userId,
        `${input.userId}@example.test`,
      ]);
      await client.query(
        `INSERT INTO organizations (
           id, slug, name, created_by, is_personal, cloud_workspaces_allowed
         ) VALUES ($1, $2, 'Migration Regression', $3, false, true)`,
        [
          input.organizationId,
          `migration-${input.organizationId}`,
          input.userId,
        ],
      );
      await client.query(
        `INSERT INTO organization_members (org_id, user_id, role)
         VALUES ($1, $2, 'owner')`,
        [input.organizationId, input.userId],
      );
      await client.query(
        `INSERT INTO teams (
           id, org_id, slug, name, is_default, created_by
         ) VALUES ($1, $2, 'default', 'Default', true, $3)`,
        [input.teamId, input.organizationId, input.userId],
      );
      await client.query(
        `INSERT INTO team_members (team_id, org_id, user_id, role)
         VALUES ($1, $2, $3, 'maintainer')`,
        [input.teamId, input.organizationId, input.userId],
      );
      for (const workspace of input.workspaces) {
        await client.query(
          `INSERT INTO cloud_workspaces (
             id, org_id, team_id, created_by, display_name,
             repository_forge, repository_owner, repository_name,
             repository_revision, status, desired_state
           ) VALUES ($1, $2, $3, $4, 'Migration Regression', 'github.com',
                     $5, $6, 'main', 'requested', 'running')`,
          [
            workspace.id,
            input.organizationId,
            input.teamId,
            input.userId,
            workspace.repositoryOwner,
            workspace.repositoryName,
          ],
        );
        await client.query(
          `INSERT INTO cloud_workspace_generations (
             workspace_id, generation, org_id, provider, image_ref,
             architecture, cpu_millicores, memory_mib, storage_mib, created_by
           )
           SELECT $1, generation, $2, 'daytona', 'snapshot:test',
                  'linux/amd64', 2000, 4096, 20480, $3
           FROM generate_series(1, $4::integer) AS generation`,
          [
            workspace.id,
            input.organizationId,
            input.userId,
            workspace.generations ?? 1,
          ],
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  };

  const ledger = async () =>
    (
      await pool.query<{ name: string }>(
        "SELECT name FROM schema_migrations ORDER BY name",
      )
    ).rows.map((r) => r.name);

  beforeEach(reset);

  // Executes the full ladder before checking permissions. Use the same bounded
  // 30 s budget as the intermediate-revision cases, including database transit.
  it("lets the runtime verify but never rewrite the migration ledger",async()=>{
    await runMigrations(pool);
    expect((await withSystemTx(pool,tx=>tx.query("SELECT name FROM schema_migrations"))).rowCount).toBe(LADDER.length);
    for(const sql of ["UPDATE schema_migrations SET checksum=checksum WHERE false","DELETE FROM schema_migrations WHERE false",
      "INSERT INTO schema_migrations(name,checksum) VALUES('forged.sql','forged')","TRUNCATE schema_migrations"])
      await expect(withSystemTx(pool,tx=>tx.query(sql))).rejects.toMatchObject({code:"42501"});
    expect(await ledger()).toEqual(LADDER);
  },30_000);

  it("applies cleanly to an empty database (the fresh-install path)", async () => {
    const ran = await runMigrations(pool);
    expect(ran).toEqual(LADDER);
    expect(await ledger()).toEqual(LADDER);
  });

  it("upgrades main and the earlier session-records ledger without recreating records", async () => {
    const old = "0331_cloud_v2_session_records.sql";
    const current = "0333_cloud_v2_session_records.sql";
    const main = "0332_cli_mirror_devices.sql";
    const index = LADDER.indexOf(current);
    expect(index).toBe(LADDER.indexOf(main) + 1);
    await applyThrough(index);
    expect(await runMigrations(pool)).toEqual(LADDER.slice(index));
    await verifyMigrations(pool);

    await reset();
    const shared = LADDER.indexOf("0331_mcp_tool_loosening_keeps_turns.sql");
    await applyThrough(shared);
    await pool.query(migrationSource(current));
    await pool.query("ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum text");
    await pool.query("INSERT INTO schema_migrations(name,checksum,phase) VALUES($1,'invalid','expand')", [old]);
    await expect(runMigrations(pool)).rejects.toThrow(/session_records.sql checksum mismatch/);
    const checksum = migrationChecksum(migrationSource(current));
    await pool.query("UPDATE schema_migrations SET checksum=$1 WHERE name=$2", [checksum, old]);
    const table = () => pool.query("SELECT 'cloud_v2_session_records'::regclass::oid AS id");
    const before = await table();
    expect(await runMigrations(pool)).toEqual(LADDER.slice(shared).filter(file => file !== current));
    expect((await table()).rows).toEqual(before.rows);
    const aliases = await pool.query("SELECT checksum,phase FROM schema_migrations WHERE name IN ($1,$2)", [old,current]);
    expect(aliases.rows).toEqual([{ checksum, phase: "expand" }, { checksum, phase: "expand" }]);
    expect(await runMigrations(pool)).toEqual([]);
    await verifyMigrations(pool);
  });

  it("keeps temporary relations behind public in pinned function paths", async () => {
    await runMigrations(pool);

    const unsafeFunctions = await pool.query<{ name: string }>(
      `SELECT p.oid::regprocedure::text AS name
       FROM pg_proc p
       CROSS JOIN LATERAL unnest(coalesce(p.proconfig, ARRAY[]::text[])) setting
       WHERE p.pronamespace = 'public'::regnamespace
         AND setting = 'search_path=pg_catalog, public'`,
    );
    expect(unsafeFunctions.rows).toEqual([]);

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "CREATE TEMP TABLE cloud_agent_credentials (id uuid)",
      );
      await client.query("SET LOCAL search_path = pg_catalog, public, pg_temp");
      const resolved = await client.query<{ public_wins: boolean }>(
        `SELECT 'cloud_agent_credentials'::regclass =
                'public.cloud_agent_credentials'::regclass AS public_wins`,
      );
      expect(resolved.rows).toEqual([{ public_wins: true }]);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });



  it("defers the 0023 lifecycle-intent foreign-key scan to controlled 0025", async () => {
    const boundaryIndex = LADDER.indexOf(
      "0025_cloud_workspace_engine_authority.sql",
    );
    expect(boundaryIndex).toBeGreaterThan(0);
    await applyThrough(boundaryIndex);

    await expect(
      pool.query<{ validated: boolean }>(
        `SELECT convalidated AS validated
         FROM pg_constraint
         WHERE conname =
           'cloud_workspace_lifecycle_intents_transition_fkey'`,
      ),
    ).resolves.toMatchObject({ rows: [{ validated: false }] });

    await applyAndRecord(LADDER[boundaryIndex]!);
    await expect(
      pool.query<{ validated: boolean }>(
        `SELECT convalidated AS validated
         FROM pg_constraint
         WHERE conname =
           'cloud_workspace_lifecycle_intents_transition_fkey'`,
      ),
    ).resolves.toMatchObject({ rows: [{ validated: true }] });
  });

  it("upgrades case-aliased repository identities without leaving an unmatched workspace", async () => {
    const identityIndex = LADDER.indexOf(
      "0026_cloud_workspace_identity_and_entitlements.sql",
    );
    await applyThrough(identityIndex);
    await seedLegacyCloudTenant({
      userId: "11111111-1111-4111-8111-111111111101",
      organizationId: "22222222-2222-4222-8222-222222222201",
      teamId: "33333333-3333-4333-8333-333333333301",
      workspaces: [
        {
          id: "44444444-4444-4444-8444-444444444401",
          repositoryOwner: "Withso",
          repositoryName: "Zeros",
        },
        {
          id: "55555555-5555-4555-8555-555555555501",
          repositoryOwner: "wItHsO",
          repositoryName: "zErOs",
        },
      ],
    });

    await applyAndRecord(LADDER[identityIndex]!);

    await expect(
      pool.query(
        `SELECT count(*)::integer AS workspace_count,
                count(DISTINCT repository_id)::integer AS repository_count,
                count(*) FILTER (WHERE repository_id IS NULL)::integer AS unmatched
         FROM cloud_workspaces`,
      ),
    ).resolves.toMatchObject({
      rows: [{ workspace_count: 2, repository_count: 1, unmatched: 0 }],
    });
  });

  it("backfills populated append-only usage rows and restores their trigger", async () => {
    const identityIndex = LADDER.indexOf(
      "0026_cloud_workspace_identity_and_entitlements.sql",
    );
    const productionIndex = LADDER.indexOf(
      "0029_cloud_workspace_production_operations.sql",
    );
    await applyThrough(identityIndex);
    const userId = "11111111-1111-4111-8111-111111111102";
    const organizationId = "22222222-2222-4222-8222-222222222202";
    const workspaceId = "44444444-4444-4444-8444-444444444402";
    await seedLegacyCloudTenant({
      userId,
      organizationId,
      teamId: "33333333-3333-4333-8333-333333333302",
      workspaces: [
        {
          id: workspaceId,
          repositoryOwner: "withso",
          repositoryName: "zeros",
        },
      ],
    });
    for (const file of LADDER.slice(identityIndex, productionIndex)) {
      await applyAndRecord(file);
    }
    const usageId = "66666666-6666-4666-8666-666666666602";
    await pool.query(
      `INSERT INTO cloud_workspace_usage_events (
         id, org_id, workspace_id, generation, authority_epoch,
         actor_user_id, billing_owner_user_id, billing_epoch, provider,
         meter, quantity, source_idempotency_key, occurred_at
       ) VALUES ($1, $2, $3, 1, 1, $4, $4, 1, 'daytona',
                 'cpu_millisecond', 42, 'usage-before-0029', now())`,
      [usageId, organizationId, workspaceId, userId],
    );

    await applyAndRecord(LADDER[productionIndex]!);

    await expect(
      pool.query(
        `SELECT provider_connection_id IS NOT NULL AS connection_bound,
                provider_connection_version,
                octet_length(request_sha256) AS hash_bytes
         FROM cloud_workspace_usage_events WHERE id = $1`,
        [usageId],
      ),
    ).resolves.toMatchObject({
      rows: [
        {
          connection_bound: true,
          provider_connection_version: "1",
          hash_bytes: 32,
        },
      ],
    });
    await expect(
      pool.query(
        `UPDATE cloud_workspace_usage_events SET quantity = 43 WHERE id = $1`,
        [usageId],
      ),
    ).rejects.toMatchObject({ code: "55000" });
  });

  it("restores deletion verification that a later absent stop result cleared", async () => {
    const repairIndex = LADDER.indexOf("0100_cloud_deletion_verification_repair.sql");
    // Build historical rows at their original schema revision, then let the
    // intervening migrations backfill identity and provider bindings.
    const identityIndex = LADDER.indexOf("0026_cloud_workspace_identity_and_entitlements.sql");
    await applyThrough(identityIndex);
    const fixture = { workspaceId: randomUUID(), organizationId: randomUUID() };
    await seedLegacyCloudTenant({ userId: randomUUID(), organizationId: fixture.organizationId, teamId: randomUUID(),
      workspaces: [{ id: fixture.workspaceId, repositoryOwner: "example", repositoryName: "migration" }] });
    await pool.query(`INSERT INTO cloud_workspace_provider_bindings(workspace_id,generation,org_id,provider,observed_state)
      VALUES($1,1,$2,'daytona','absent')`, [fixture.workspaceId, fixture.organizationId]);
    for (const file of LADDER.slice(identityIndex, repairIndex)) await applyAndRecord(file);
    for (const generation of [2, 3, 4]) {
      await pool.query(`INSERT INTO cloud_workspace_generations(workspace_id,generation,org_id,provider,image_ref,architecture,cpu_millicores,memory_mib,storage_mib,
          provider_connection_id,provider_connection_version,retired_at)
        SELECT workspace_id,$2,org_id,provider,image_ref,architecture,cpu_millicores,memory_mib,storage_mib,
          provider_connection_id,provider_connection_version,now()
        FROM cloud_workspace_generations WHERE workspace_id=$1 AND generation=1`, [fixture.workspaceId, generation]);
      await pool.query(`INSERT INTO cloud_workspace_provider_bindings(workspace_id,generation,org_id,provider,observed_state)
        SELECT workspace_id,$2,org_id,provider,'absent' FROM cloud_workspace_provider_bindings WHERE workspace_id=$1 AND generation=1`,
      [fixture.workspaceId, generation]);
    }
    // Generations 2 and 3 had a succeeded cleanup delete; 3's journal still holds an allocation.
    for (const generation of [2, 3])
      await pool.query(`INSERT INTO cloud_workspace_lifecycle_intents(id,workspace_id,generation,org_id,operation,idempotency_key,request_sha256,state,affects_workspace,completed_at)
        VALUES($1,$2,$3,$4,'delete',$5,$6,'succeeded',false,now())`,
      [randomUUID(), fixture.workspaceId, generation, fixture.organizationId, randomUUID(), randomBytes(32)]);
    await pool.query(`INSERT INTO cloud_workspace_provider_operations(provider,account_scope,workspace_id,generation,org_id,idempotency_key,request_sha256,create_attempts_tracked,resource_id)
      VALUES ('daytona','repair-scope',$1,3,$2,$3,$4,true,'still-allocated')`,
    [fixture.workspaceId, fixture.organizationId, randomUUID(), "a".repeat(64)]);

    await applyAndRecord(LADDER[repairIndex]!);

    expect((await pool.query(`SELECT generation, observed_state, deletion_verified_at IS NOT NULL AS verified
      FROM cloud_workspace_provider_bindings WHERE workspace_id=$1 AND generation > 1 ORDER BY generation`, [fixture.workspaceId])).rows)
      .toEqual([
        { generation: 2, observed_state: "deleted", verified: true },
        { generation: 3, observed_state: "absent", verified: false },
        { generation: 4, observed_state: "absent", verified: false },
      ]);
  });

  it("cascades a workspace whose transition and lifecycle intent reference each other", async () => {
    const transitionIndex = LADDER.indexOf(
      "0023_cloud_workspace_generation_transitions.sql",
    );
    await applyThrough(transitionIndex + 1);
    const organizationId = "22222222-2222-4222-8222-222222222203";
    const workspaceId = "44444444-4444-4444-8444-444444444403";
    await seedLegacyCloudTenant({
      userId: "11111111-1111-4111-8111-111111111103",
      organizationId,
      teamId: "33333333-3333-4333-8333-333333333303",
      workspaces: [
        {
          id: workspaceId,
          repositoryOwner: "withso",
          repositoryName: "zeros",
          generations: 2,
        },
      ],
    });
    const intentId = "66666666-6666-4666-8666-666666666603";
    const transitionId = "77777777-7777-4777-8777-777777777703";
    await pool.query(
      `INSERT INTO cloud_workspace_lifecycle_intents (
         id, workspace_id, generation, org_id, operation,
         idempotency_key, request_sha256
       ) VALUES ($1, $2, 1, $3, 'stop', 'mutual-fk-intent',
                 decode(repeat('11', 32), 'hex'))`,
      [intentId, workspaceId, organizationId],
    );
    await pool.query(
      `INSERT INTO cloud_workspace_generation_transitions (
         id, workspace_id, org_id, operation, source_generation,
         template_generation, candidate_generation, state, drain_intent_id
       ) VALUES ($1, $2, $3, 'upgrade', 1, 1, 2, 'draining', $4)`,
      [transitionId, workspaceId, organizationId, intentId],
    );
    await pool.query(
      `UPDATE cloud_workspace_lifecycle_intents
       SET generation_transition_id = $1 WHERE id = $2`,
      [transitionId, intentId],
    );

    await expect(
      pool.query(`DELETE FROM cloud_workspaces WHERE id = $1`, [workspaceId]),
    ).resolves.toMatchObject({ rowCount: 1 });
    await expect(
      pool.query(
        `SELECT
           (SELECT count(*)::integer FROM cloud_workspace_lifecycle_intents) AS intents,
           (SELECT count(*)::integer FROM cloud_workspace_generation_transitions) AS transitions`,
      ),
    ).resolves.toMatchObject({ rows: [{ intents: 0, transitions: 0 }] });
  });

  it("retires workspaces after pgcrypto is relocated outside the pinned search path", async () => {
    const authorityIndex = LADDER.indexOf(
      "0025_cloud_workspace_engine_authority.sql",
    );
    await applyThrough(authorityIndex + 1);
    const organizationId = "22222222-2222-4222-8222-222222222204";
    const workspaceId = "44444444-4444-4444-8444-444444444404";
    await seedLegacyCloudTenant({
      userId: "11111111-1111-4111-8111-111111111104",
      organizationId,
      teamId: "33333333-3333-4333-8333-333333333304",
      workspaces: [
        {
          id: workspaceId,
          repositoryOwner: "withso",
          repositoryName: "zeros",
        },
      ],
    });
    await pool.query(
      "CREATE SCHEMA crypto; ALTER EXTENSION pgcrypto SET SCHEMA crypto",
    );
    try {
      await expect(
        pool.query(
          `UPDATE organizations SET deleted_at = now() WHERE id = $1`,
          [organizationId],
        ),
      ).resolves.toMatchObject({ rowCount: 1 });
      await expect(
        pool.query(
          `SELECT octet_length(request_sha256) AS hash_bytes
           FROM cloud_workspace_lifecycle_intents
           WHERE workspace_id = $1 AND operation = 'delete'`,
          [workspaceId],
        ),
      ).resolves.toMatchObject({ rows: [{ hash_bytes: 32 }] });
    } finally {
      await pool.query(
        "ALTER EXTENSION pgcrypto SET SCHEMA public; DROP SCHEMA crypto",
      );
    }
  });

  it("enforces the same 64 MiB file ceiling at every durable storage layer", async () => {
    await runLegacyMigrations();
    const constraints = await pool.query<{
      table_name: string;
      definition: string;
    }>(
      `SELECT conrelid::regclass::text AS table_name,
              pg_get_constraintdef(oid) AS definition
       FROM pg_constraint
       WHERE conname IN (
         'workspace_blobs_plaintext_bytes_check',
         'workspace_blobs_ciphertext_bytes_check',
         'workspace_file_events_size_bytes_check',
         'workspace_file_entries_size_bytes_check',
         'workspace_checkpoint_entries_size_bytes_check',
         'workspace_fork_import_entries_size_bytes_check'
       )
       ORDER BY conname`,
    );
    expect(constraints.rows).toHaveLength(6);
    for (const row of constraints.rows) {
      expect(row.definition, row.table_name).toContain("67108864");
      expect(row.definition, row.table_name).not.toContain("1073741824");
    }
  });

  it("enforces file modes and bounded symlink targets in every durable projection", async () => {
    await runLegacyMigrations();
    const constraints = await pool.query<{
      constraint_name: string;
      definition: string;
    }>(
      `SELECT conname AS constraint_name,
              pg_get_constraintdef(oid) AS definition
       FROM pg_constraint
       WHERE conname IN (
         'workspace_file_events_descriptor_check',
         'workspace_file_entries_descriptor_check',
         'workspace_checkpoint_entries_symlink_size_check',
         'workspace_fork_import_entries_symlink_size_check'
       )
       ORDER BY conname`,
    );
    expect(constraints.rows.map((row) => row.constraint_name)).toEqual([
      "workspace_checkpoint_entries_symlink_size_check",
      "workspace_file_entries_descriptor_check",
      "workspace_file_events_descriptor_check",
      "workspace_fork_import_entries_symlink_size_check",
    ]);
    for (const row of constraints.rows) {
      expect(row.definition, row.constraint_name).toContain("4096");
      expect(row.definition, row.constraint_name).toContain("symlink");
    }
    for (const row of constraints.rows.filter((row) =>
      row.constraint_name.includes("file_e"),
    )) {
      expect(row.definition, row.constraint_name).toContain("40960");
      expect(row.definition, row.constraint_name).toContain("33188");
      expect(row.definition, row.constraint_name).toContain("33261");
    }
  });

  it("indexes durable path pagination with database-independent byte ordering", async () => {
    await runLegacyMigrations();
    const indexes = await pool.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef
       FROM pg_indexes
       WHERE schemaname = 'public' AND indexname IN (
         'workspace_file_entries_canonical_path_idx',
         'workspace_checkpoint_entries_canonical_path_idx',
         'workspace_fork_import_entries_canonical_path_idx'
       )
       ORDER BY indexname`,
    );
    expect(indexes.rows.map((row) => row.indexname)).toEqual([
      "workspace_checkpoint_entries_canonical_path_idx",
      "workspace_file_entries_canonical_path_idx",
      "workspace_fork_import_entries_canonical_path_idx",
    ]);
    for (const row of indexes.rows) {
      expect(row.indexdef).toContain('COLLATE "C"');
    }
  });

  it("indexes object deletion foreign keys and previously uncovered worker claims", async () => {
    await runLegacyMigrations();
    const uncoveredBlobForeignKeys = await pool.query<{ conname: string }>(
      `SELECT constraint_row.conname
       FROM pg_constraint constraint_row
       WHERE constraint_row.contype = 'f'
         AND constraint_row.confrelid = 'workspace_blobs'::regclass
         AND NOT EXISTS (
           SELECT 1 FROM pg_index index_row
           WHERE index_row.indrelid = constraint_row.conrelid
             AND index_row.indisvalid AND index_row.indisready
             AND (index_row.indkey::smallint[])[0] = constraint_row.conkey[1]
         )
       ORDER BY constraint_row.conname`,
    );
    expect(uncoveredBlobForeignKeys.rows).toEqual([]);

    const indexes = await pool.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
       WHERE schemaname = 'public' AND indexname IN (
         'workspace_fork_intents_result_blob_fk_idx',
         'workspace_file_events_blob_fk_idx',
         'workspace_file_entries_blob_fk_idx',
         'workspace_checkpoints_artifact_blob_fk_idx',
         'workspace_checkpoints_manifest_blob_fk_idx',
         'workspace_exports_export_blob_fk_idx',
         'workspace_setup_recovery_artifact_blob_fk_idx',
         'workspace_setup_recovery_manifest_blob_fk_idx',
         'workspace_checkpoint_entries_blob_fk_idx',
         'workspace_fork_import_entries_blob_fk_idx',
         'workspace_deletion_blob_targets_blob_fk_idx',
         'workspace_blob_storage_reservations_blob_fk_idx',
         'workspace_blob_references_workspace_fk_idx',
         'workspace_blob_rotation_jobs_claim_idx',
         'workspace_blobs_pending_gc_claim_idx'
       ) ORDER BY indexname`,
    );
    expect(indexes.rows.map((row) => row.indexname)).toHaveLength(15);
  });

  it("lets retained projections outlive compacted journals without leaving export pins", async () => {
    await runLegacyMigrations();
    const columns = await pool.query<{
      table_name: string;
      column_name: string;
      is_nullable: string;
    }>(
      `SELECT table_name, column_name, is_nullable
       FROM information_schema.columns
       WHERE table_schema = 'public' AND (
         (table_name = 'cloud_workspaces' AND column_name = 'data_deleted_at')
         OR (table_name = 'workspace_retention_policies'
             AND column_name = 'last_applied_at')
         OR (table_name = 'workspace_deletion_jobs'
             AND column_name = 'next_attempt_at')
         OR (table_name = 'workspace_exports' AND column_name = 'checkpoint_id')
       )
       ORDER BY table_name, column_name`,
    );
    expect(columns.rows).toEqual([
      {
        table_name: "cloud_workspaces",
        column_name: "data_deleted_at",
        is_nullable: "YES",
      },
      {
        table_name: "workspace_deletion_jobs",
        column_name: "next_attempt_at",
        is_nullable: "NO",
      },
      {
        table_name: "workspace_exports",
        column_name: "checkpoint_id",
        is_nullable: "YES",
      },
      {
        table_name: "workspace_retention_policies",
        column_name: "last_applied_at",
        is_nullable: "YES",
      },
    ]);
    const projectionLinks = await pool.query<{ count: string }>(
      `SELECT count(*)::text AS count
       FROM pg_constraint
       WHERE conname IN (
         'workspace_record_entities_workspace_id_revision_fkey',
         'workspace_file_entries_workspace_id_revision_org_id_fkey'
       )`,
    );
    expect(projectionLinks.rows[0]).toEqual({ count: "0" });
    const defaults = await pool.query<{ count: string }>(
      `SELECT count(*)::text AS count
       FROM cloud_workspaces workspace
       LEFT JOIN workspace_retention_policies policy
         ON policy.workspace_id = workspace.id AND policy.org_id = workspace.org_id
       WHERE policy.workspace_id IS NULL`,
    );
    expect(defaults.rows[0]).toEqual({ count: "0" });
  });

  it("is idempotent — a redeploy re-runs nothing", async () => {
    await runMigrations(pool);
    // Railway restarts the container on every deploy, health-check retry, and
    // crash. Each one calls runMigrations again against the same database.
    expect(await runMigrations(pool)).toEqual([]);
    expect(await runMigrations(pool)).toEqual([]);
    expect(await ledger()).toEqual(LADDER);
  });

  it("serializes concurrent startup runners across the whole ladder", async () => {
    const results = await Promise.all([
      runMigrations(pool),
      runMigrations(pool),
    ]);
    expect(results.map((ran) => ran.length).sort((a, b) => a - b)).toEqual([
      0,
      LADDER.length,
    ]);
    expect(await ledger()).toEqual(LADDER);
  });

  it("backfills checksums on an existing filename-only ledger", async () => {
    await applyThrough(3);

    await runMigrations(pool);

    const checksums = await pool.query<{
      name: string;
      checksum: string | null;
    }>("SELECT name, checksum FROM schema_migrations ORDER BY name");
    expect(checksums.rows).toEqual(
      LADDER.map((name) => ({
        name,
        checksum: migrationChecksum(
          readFileSync(path.join(MIGRATIONS_DIR, name), "utf8"),
        ),
      })),
    );
  });

  it("refuses an applied migration whose durable checksum changed", async () => {
    await runMigrations(pool);
    await pool.query(
      `UPDATE schema_migrations
       SET checksum = $2
       WHERE name = $1`,
      ["0001_init.sql", `sha256:${"0".repeat(64)}`],
    );

    await expect(runMigrations(pool)).rejects.toThrow(
      /0001_init\.sql.*checksum mismatch/i,
    );
  });

  it("verifies a migrated database with a read-only connection", async () => {
    await runMigrations(pool);
    const readOnly = new pg.Pool({ connectionString: url, max: 1, options: "-c default_transaction_read_only=on" });
    try {
      await expect(verifyMigrations(readOnly)).resolves.toEqual({ ran: [], status: { state: "current" } });
    } finally { await readOnly.end(); }
  });

  it("verifies the ledger through zeros_app using a NOINHERIT runtime login", async () => {
    await runMigrations(pool);
    const password = randomBytes(24).toString("hex");
    await pool.query(`CREATE ROLE zeros_runtime_verifier LOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS PASSWORD '${password}'`);
    await pool.query("GRANT zeros_app TO zeros_runtime_verifier");
    const runtimeUrl = new URL(url!); runtimeUrl.username = "zeros_runtime_verifier";
    runtimeUrl.password = password;
    const runtime = new pg.Pool({ connectionString: runtimeUrl.toString(), max: 1 });
    try {
      await expect(runtime.query("SELECT name FROM public.schema_migrations")).rejects.toMatchObject({ code: "42501" });
      await expect(verifyMigrations(runtime)).resolves.toEqual({ ran: [], status: { state: "current" } });
    } finally { await runtime.end(); await pool.query("DROP ROLE zeros_runtime_verifier"); }
  });

  it("rejects a missing or mismatched ledger before read-only service boot", async () => {
    await runMigrations(pool);
    await pool.query("DELETE FROM schema_migrations WHERE name = $1", [LADDER.at(-1)]);
    await expect(verifyMigrations(pool)).rejects.toThrow(/pending/);
    await pool.query("INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)", [LADDER.at(-1), migrationChecksum(migrationSource(LADDER.at(-1)!))]);
    await pool.query("UPDATE schema_migrations SET checksum = $1 WHERE name = $2", ["sha256:changed", LADDER[0]]);
    await expect(verifyMigrations(pool)).rejects.toThrow(/checksum mismatch/);
  });

  it("refuses an older runtime when the database contains an unknown migration", async () => {
    await runMigrations(pool);
    await pool.query("INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)",
      ["9999_future_authority.sql", migrationChecksum("-- future release")]);
    await expect(verifyMigrations(pool)).rejects.toThrow(/unknown.*migration|migration.*unknown/i);
    await expect(runMigrations(pool)).rejects.toThrow(/unknown.*migration|migration.*unknown/i);
  });

  it("requires migration before boot when a controlled cloud suffix includes core-security changes", async () => {
    const boundary = "0025_cloud_workspace_engine_authority.sql";
    const boundaryIndex = LADDER.indexOf(boundary);
    expect(boundaryIndex).toBeGreaterThan(0);
    await applyThrough(boundaryIndex);
    await expect(
      pool.query<{ relation: string | null }>(
        `SELECT to_regclass(
           'public.workos_provider_erasure_fences'
         )::text AS relation`,
      ),
    ).resolves.toMatchObject({
      rows: [{ relation: null }],
    });

    await expect(runServiceBootMigrations(pool, {
      cloudWorkspacesEnabled: false,
      env: { NODE_ENV: "production" },
    })).rejects.toThrow(/0075_security_event_commit_order.*not covered/i);
    expect(await ledger()).toEqual(LADDER.slice(0, boundaryIndex));
    expect(
      (
        await pool.query<{ relation: string | null }>(
          "SELECT to_regclass('public.account_entitlements')::text AS relation",
        )
      ).rows[0]?.relation,
    ).toBeNull();

    await expect(
      runMigrations(pool, { env: { NODE_ENV: "production" } }),
    ).rejects.toThrow(
      /0025_cloud_workspace_engine_authority\.sql.*not approved/i,
    );
    expect(await ledger()).toEqual(LADDER.slice(0, boundaryIndex));
  });

  it("refuses deferred boot when any pre-boundary cloud resource exists", async () => {
    const boundary = "0025_cloud_workspace_engine_authority.sql";
    const boundaryIndex = LADDER.indexOf(boundary);
    await applyThrough(boundaryIndex);
    await pool.query(
      `INSERT INTO cloud_workspace_provider_orphans (
         provider, provider_resource_id
       ) VALUES ('daytona', 'sandbox-left-from-an-earlier-release')`,
    );

    await expect(
      runServiceBootMigrations(pool, {
        cloudWorkspacesEnabled: false,
        env: { NODE_ENV: "production" },
      }),
    ).rejects.toThrow(
      /cannot defer.*0025_cloud_workspace_engine_authority\.sql.*0075_security_event_commit_order/i,
    );
    expect(await ledger()).toEqual(LADDER.slice(0, boundaryIndex));
  });

  it("requires explicit approval for the full security upgrade from a populated 0059 ledger", async () => {
    const boundary = "0060_cloud_workspace_pending_blob_deletions.sql";
    const boundaryIndex = LADDER.indexOf(boundary);
    expect(boundaryIndex).toBeGreaterThan(0);
    await applyThrough(boundaryIndex);
    await pool.query(
      `INSERT INTO cloud_workspace_provider_orphans (
         provider, provider_resource_id
       ) VALUES ('daytona', 'sandbox-retained-at-0059')`,
    );

    await expect(runServiceBootMigrations(pool, {
      cloudWorkspacesEnabled: false,
      env: { NODE_ENV: "production", CONTROL_PLANE_MIGRATION_APPROVALS: boundary },
    })).rejects.toThrow(/0075_security_event_commit_order.*not covered/i);
    expect(await ledger()).toEqual(LADDER.slice(0, boundaryIndex));

    await expect(
      runMigrations(pool, { env: { NODE_ENV: "production" } }),
    ).rejects.toThrow(
      /0060_cloud_workspace_pending_blob_deletions\.sql.*not approved/i,
    );
    expect(await ledger()).toEqual(LADDER.slice(0, boundaryIndex));

    await expect(
      runMigrations(pool, {
        env: {
          NODE_ENV: "production",
          CONTROL_PLANE_MIGRATION_APPROVALS: [
            boundary,
            "0061_workos_provider_erasure_fences.sql",
            "0073_cloud_workspace_compute_leases.sql",
            ...LADDER.filter(file => file >= "0075_" && migrationSource(file).includes("-- zeros:requires-controlled-downtime")),
          ].join(","),
        },
      }),
    ).resolves.toEqual(LADDER.slice(boundaryIndex));
    expect(await ledger()).toEqual(LADDER);
  });

  it("upgrades databases that recorded the a80ac25 0013-0018 filenames", async () => {
    const authStart = LADDER.indexOf("0013_auth_lifecycle.sql");
    expect(authStart).toBe(12);
    await applyThrough(authStart);

    const historicalPairs = [
      [
        "0020_cloud_workspace_setup_worker.sql",
        "0013_cloud_workspace_setup_worker.sql",
      ],
      [
        "0021_cloud_workspace_setup_authority.sql",
        "0014_cloud_workspace_setup_authority.sql",
      ],
      [
        "0022_cloud_workspace_setup_materials.sql",
        "0015_cloud_workspace_setup_materials.sql",
      ],
      [
        "0023_cloud_workspace_generation_transitions.sql",
        "0016_cloud_workspace_generation_transitions.sql",
      ],
      [
        "0024_cloud_workspace_client_access.sql",
        "0017_cloud_workspace_client_access.sql",
      ],
      [
        "0025_cloud_workspace_engine_authority.sql",
        "0018_cloud_workspace_engine_authority.sql",
      ],
    ] as const;
    for (const [currentFile, historicalFile] of historicalPairs) {
      expect(renamedMigrationAliasesFor(currentFile)).toContain(historicalFile);
      const sql = readFileSync(path.join(MIGRATIONS_DIR, currentFile), "utf8");
      await pool.query("BEGIN");
      try {
        await pool.query(sql);
        await pool.query("INSERT INTO schema_migrations (name) VALUES ($1)", [
          historicalFile,
        ]);
        await pool.query("COMMIT");
      } catch (error) {
        await pool.query("ROLLBACK");
        throw error;
      }
    }

    const ran = await runMigrations(pool);
    const alreadyAppliedCurrentNames = new Set<string>(
      historicalPairs.map(([currentFile]) => currentFile),
    );
    expect(ran).toEqual(
      LADDER.slice(authStart).filter(
        (file) => !alreadyAppliedCurrentNames.has(file),
      ),
    );
    const recorded = await ledger();
    for (const file of LADDER) expect(recorded).toContain(file);
    await expect(
      pool.query<{ relation: string | null }>(
        `SELECT to_regclass(
           'public.workos_provider_erasure_fences'
         )::text AS relation`,
      ),
    ).resolves.toMatchObject({
      rows: [{ relation: "workos_provider_erasure_fences" }],
    });
  });

  it("upgrades databases that recorded the pre-merge cloud migration filenames", async () => {
    const firstMainCollision = LADDER.indexOf("0018_deletion_lifecycle.sql");
    expect(firstMainCollision).toBeGreaterThan(0);
    await applyThrough(firstMainCollision);

    const ownerId = "abababab-abab-4bab-8bab-abababababab";
    const personalOrgId = "cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd";
    await pool.query(
      `INSERT INTO users (id, email, display_name)
       VALUES ($1, 'legacy-cloud-owner@example.test', 'Legacy Owner')`,
      [ownerId],
    );
    await pool.query(
      `INSERT INTO organizations (
         id, slug, name, created_by, is_personal, cloud_workspaces_allowed
       ) VALUES ($1, 'legacy-personal', 'Legacy Personal', $2, true, false)`,
      [personalOrgId, ownerId],
    );

    const renamedCloudMigrations = LADDER.filter((file) => {
      const sequence = Number(file.slice(0, 4));
      return sequence >= 20 && sequence <= 52;
    });
    expect(renamedCloudMigrations).toHaveLength(33);
    for (const currentFile of renamedCloudMigrations) {
      const legacyFile = renamedMigrationAliasesFor(currentFile).at(-1);
      expect(legacyFile, currentFile).toBeDefined();
      const sql = readFileSync(path.join(MIGRATIONS_DIR, currentFile), "utf8");
      await pool.query("BEGIN");
      try {
        await pool.query(sql);
        await pool.query("INSERT INTO schema_migrations (name) VALUES ($1)", [
          legacyFile!,
        ]);
        await pool.query("COMMIT");
      } catch (error) {
        await pool.query("ROLLBACK");
        throw error;
      }
    }

    // The pre-merge 0024 migration removed this constraint and enabled the
    // coarse capability on Personal. Recreate those durable effects even
    // though the current 0026 file deliberately no longer does either.
    await pool.query(
      "ALTER TABLE organizations DROP CONSTRAINT personal_organizations_are_local_only",
    );
    await pool.query(
      `UPDATE organizations SET cloud_workspaces_allowed = true
       WHERE id = $1`,
      [personalOrgId],
    );

    await expect(runMigrations(pool)).resolves.toEqual([
      "0018_deletion_lifecycle.sql",
      "0019_resend_product_notifications.sql",
      "0053_cloud_workspace_personal_organization_invariant.sql",
      "0054_cloud_workspace_quota_operations.sql",
      "0055_cloud_workspace_object_storage_admission.sql",
      "0056_cloud_workspace_secret_verifiers.sql",
      "0057_cloud_workspace_storage_worker_indexes.sql",
      "0058_cloud_workspace_storage_invariants.sql",
      "0059_cloud_workspace_entitlement_activation.sql",
      "0060_cloud_workspace_pending_blob_deletions.sql",
      "0061_workos_provider_erasure_fences.sql",
      "0062_cloud_workspace_entitlement_operations.sql",
      "0063_cloud_workspace_compute_providers.sql",
      "0064_cloud_workspace_provider_operations.sql",
      "0065_cloud_workspace_engine_devices.sql",
      "0066_cloud_workspace_commands.sql",
      "0067_cloud_workspace_event_streams.sql",
      "0068_cloud_workspace_setup_retry_fences.sql",
      "0069_cloud_workspace_action_receipts.sql",
      "0070_cloud_workspace_checkpoint_recovery.sql",
      "0071_cloud_workspace_runtime_services.sql",
      "0072_cloud_workspace_compute_credits.sql",
      "0073_cloud_workspace_compute_leases.sql",
      "0074_cloud_workspace_drift_scheduling.sql",
      ...LADDER.slice(LADDER.indexOf("0075_security_event_commit_order.sql")),
    ]);
    await expect(
      pool.query(
        `SELECT cloud_workspaces_allowed
         FROM organizations WHERE id = $1`,
        [personalOrgId],
      ),
    ).resolves.toMatchObject({
      rows: [{ cloud_workspaces_allowed: false }],
    });
    const recorded = await ledger();
    for (const file of LADDER) expect(recorded).toContain(file);
  });

  it("keeps every contract migration below the shared lock budget", async () => {
    const measured: string[] = [];
    await applyThrough(LADDER.length, async (client, file) => {
      if (migrationPhase(file, migrationSource(file)).phase !== "contract") return;
      // Locks accumulate until COMMIT, including dependencies of CASCADE.
      // Small hosted clusters share this table with every other connection.
      const { rows } = await client.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM pg_locks WHERE pid = pg_backend_pid()",
      );
      expect(rows[0]!.count, `${file} holds ${rows[0]!.count} locks before commit`).toBeLessThanOrEqual(1_500);
      measured.push(file);
    });
    expect(measured).toContain("0182_retire_legacy_cloud.sql");
  });

  it("requires the remaining retirement approvals before committing its first batch", async () => {
    const beforeRetirement = LADDER.indexOf("0182_retire_legacy_cloud.sql");
    await applyThrough(beforeRetirement);
    await expect(runMigrations(pool, { env: {
      NODE_ENV: "production",
      CONTROL_PLANE_MIGRATION_APPROVALS: "0182_retire_legacy_cloud.sql",
    } })).rejects.toThrow(/0191_retire_legacy_cloud_02.sql.*not approved/);
    expect(await ledger()).toEqual(LADDER.slice(0, beforeRetirement));
  });

  it("refuses automatic boot during a partially completed retirement", async () => {
    const nextBatch = LADDER.indexOf("0191_retire_legacy_cloud_02.sql");
    await applyThrough(nextBatch);
    await expect(runServiceBootMigrations(pool, {
      cloudWorkspacesEnabled: false,
      env: { NODE_ENV: "production", CONTROL_PLANE_MIGRATION_APPROVALS: LADDER.slice(nextBatch).join(",") },
    })).rejects.toThrow(/0191_retire_legacy_cloud_02.sql.*not approved for automatic service boot/);
    expect(await ledger()).toEqual(LADDER.slice(0, nextBatch));
  });

  it("retires the old cloud graph while preserving the vault, Codex seeds, GitHub and v2 history", async () => {
    await applyThrough(LADDER.indexOf("0182_retire_legacy_cloud.sql"));
    const owner = await seedCredentialOwner(pool), credentialId = randomUUID(), workspaceId = randomUUID();
    const key = randomBytes(32).toString("base64url");
    const cache = syntheticCodexCache(), parsed = parseCodexNativeCache(cache);
    const identity = { credentialId, ownerUserId: owner.userId, kind: "codex-chatgpt" as const, version: 1, keyVersion: 1 };
    const encrypted = sealCloudAgentCredential(parsed.material, identity, key);
    const sealedCache = sealCodexNativeCache(cache, { credentialId, ownerUserId: owner.userId, revision: 1, version: 1, keyVersion: 1, runtimeVersion: "0.154.0" }, key);
    await pool.query("INSERT INTO cloud_agent_credentials(id,owner_user_id,kind,display_name,last_operation_id,last_request_sha256,connection_method) VALUES($1,$2,'codex-chatgpt','Retained', $3,$4,'account')",[credentialId,owner.userId,randomUUID(),randomBytes(32)]);
    await pool.query("INSERT INTO cloud_agent_credential_versions(credential_id,version,key_version,nonce,ciphertext,auth_tag,material_expires_at) VALUES($1,1,1,$2,$3,$4,now()+interval '1 hour')",[credentialId,encrypted.nonce,encrypted.ciphertext,encrypted.authTag]);
    await pool.query("INSERT INTO cloud_agent_credential_organizations(credential_id,owner_user_id,org_id) VALUES($1,$2,$3)",[credentialId,owner.userId,owner.organizationId]);
    await pool.query("INSERT INTO cloud_codex_auth_caches(credential_id,credential_revision,material_version,runtime_version,binding_sha256,key_version,nonce,ciphertext,auth_tag) VALUES($1,1,1,'0.154.0',$2,1,$3,$4,$5)",[credentialId,parsed.bindingSha256,sealedCache.nonce,sealedCache.ciphertext,sealedCache.authTag]);
    await withSystemTx(pool,tx=>rememberCodexRefreshSeed(tx,credentialId,cache.tokens.refresh_token,{currentKeyVersion:1,keys:{1:key},refreshFingerprints:{currentKeyVersion:1,keys:{1:randomBytes(32).toString("base64url")}}},true));
    await pool.query("INSERT INTO github_installations(org_id,github_installation_id,app_variant,account_login,account_type,target_type) VALUES($1,123456,'github.com','fixture','Organization','Organization')",[owner.organizationId]);
    await pool.query("INSERT INTO cloud_v2_workspaces(id,org_id,creator_user_id,name,repository,branch,base_branch,state) VALUES($1,$2,$3,'Retained','o/r','topic','main','stopped')",[workspaceId,owner.organizationId,owner.userId]);
    await pool.query("INSERT INTO cloud_v2_chats(workspace_id,chat_id,row) VALUES($1,'chat',$2)",[workspaceId,{id:"chat"}]);
    await pool.query("INSERT INTO cloud_v2_messages(workspace_id,chat_id,msg_id,kind,payload,created_at_ms) VALUES($1,'chat','message','text','retained transcript',1)",[workspaceId]);
    const tables = ["cloud_agent_credentials","cloud_agent_credential_versions","cloud_agent_credential_organizations","cloud_codex_auth_caches","cloud_codex_refresh_fingerprints","github_installations","cloud_v2_workspaces","cloud_v2_chats","cloud_v2_messages"];
    // Compare all columns that existed before retirement. Subsequent expand
    // migrations may add metadata without changing these retained values.
    const projections = await Promise.all(tables.map(async table =>
      (await pool.query(`SELECT * FROM ${table} LIMIT 0`)).fields
        .map(field => pg.escapeIdentifier(field.name)).join(", ")));
    const snapshot = async () => Promise.all(tables.map(async (table, index) =>
      JSON.stringify((await pool.query(`SELECT ${projections[index]} FROM ${table}`)).rows)));
    const before = await snapshot();
    expect(await runMigrations(pool)).toEqual(LADDER.slice(LADDER.indexOf("0182_retire_legacy_cloud.sql")));
    // Compare booleans so failures cannot print synthetic credential material.
    expect(JSON.stringify(await snapshot()) === JSON.stringify(before)).toBe(true);
    const material = (await pool.query("SELECT nonce,ciphertext,auth_tag FROM cloud_agent_credential_versions WHERE credential_id=$1",[credentialId])).rows[0];
    expect(openCloudAgentCredential({nonce:material.nonce,ciphertext:material.ciphertext,authTag:material.auth_tag},identity,{1:key}).kind).toBe("codex-chatgpt");
    expect((await pool.query("SELECT to_regclass('cloud_workspaces') AS workspace,to_regclass('cloud_agent_credential_delegations') AS delegation,to_regclass('provider_connections') AS provider,to_regclass('control_plane_jobs') AS jobs")).rows[0]).toEqual({workspace:null,delegation:null,provider:null,jobs:null});
    expect((await pool.query("SELECT 1 FROM pg_proc WHERE proname IN ('cloud_workspace_user_role','cloud_actor_staff_revision','notify_cloud_worker_available')")).rowCount).toBe(0);
    expect((await withUserTx(pool,owner.userId,tx=>tx.query("SELECT 1 FROM cloud_agent_credential_versions"))).rowCount).toBe(0);
    expect((await withSystemTx(pool,tx=>tx.query("SELECT 1 FROM cloud_agent_credential_versions"))).rowCount).toBe(1);
    await withSystemTx(pool,tx=>tx.query("UPDATE organization_members SET authorization_revision=authorization_revision+1 WHERE org_id=$1 AND user_id=$2",[owner.organizationId,owner.userId]));
  });

  it("adds a nullable archive flag without changing an existing v2 workspace", async () => {
    await applyThrough(LADDER.indexOf("0183_cloud_v2_workspace_archive.sql"));
    const owner = await seedCredentialOwner(pool), id = randomUUID();
    await pool.query(`INSERT INTO cloud_v2_workspaces(id,org_id,creator_user_id,name,repository,branch,base_branch,state)
      VALUES($1,$2,$3,'Existing','o/r','topic','main','stopped')`, [id, owner.organizationId, owner.userId]);
    const before = (await pool.query(`SELECT * FROM cloud_v2_workspaces WHERE id = $1`, [id])).rows[0];
    expect(await runMigrations(pool)).toContain("0183_cloud_v2_workspace_archive.sql");
    const { archived_at: archivedAt, ...after } = (await pool.query(`SELECT * FROM cloud_v2_workspaces WHERE id = $1`, [id])).rows[0];
    expect(archivedAt).toBeNull();
    expect(after).toMatchObject(before);
    expect((await pool.query(`SELECT data_type, is_nullable FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'cloud_v2_workspaces' AND column_name = 'archived_at'`)).rows)
      .toEqual([{ data_type: "timestamp with time zone", is_nullable: "YES" }]);
  });

  it("dates existing lapses when 0216 adds the Pro end, and records later ones for older writers", async () => {
    const file = "0216_pro_organization_seats.sql";
    await applyThrough(LADDER.indexOf(file));
    const [active, cancelled, free] = [randomUUID(), randomUUID(), randomUUID()];
    for (const id of [active, cancelled, free])
      await pool.query("INSERT INTO users(id,email,display_name) VALUES($1,$2,'U')", [id, `u-${id}@example.test`]);
    await pool.query(`INSERT INTO account_entitlements(user_id,plan,status,cloud_workspaces_allowed,source,valid_from,updated_at)
      VALUES ($1,'pro','active',true,'operator',now()-interval '10 days',now()-interval '10 days'),
             ($2,'pro','cancelled',false,'operator',now()-interval '10 days',now()-interval '3 days'),
             ($3,'free','active',false,'operator',now()-interval '10 days',now()-interval '10 days')`, [active, cancelled, free]);
    const ended = async () => Object.fromEntries((await pool.query<{ user_id: string; ended: boolean; at_update: boolean }>(
      `SELECT user_id, pro_ended_at IS NOT NULL AS ended, pro_ended_at = updated_at AS at_update
       FROM account_entitlements WHERE user_id = ANY($1)`, [[active, cancelled, free]])).rows
      .map((row) => [row.user_id, { ended: row.ended, atUpdate: row.at_update }]));
    expect(await runMigrations(pool)).toContain(file);
    expect(await ended()).toEqual({
      [active]: { ended: false, atUpdate: null },
      [cancelled]: { ended: true, atUpdate: true },
      [free]: { ended: false, atUpdate: null },
    });
    expect((await pool.query(`SELECT data_type, is_nullable FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'account_entitlements' AND column_name = 'pro_ended_at'`)).rows)
      .toEqual([{ data_type: "timestamp with time zone", is_nullable: "YES" }]);
    // A writer that predates the column, like the Pro operator, has the end
    // recorded for it and cannot set one itself.
    await pool.query(`UPDATE account_entitlements SET status = 'cancelled', cloud_workspaces_allowed = false,
      pro_ended_at = now() - interval '1 year' WHERE user_id = $1`, [active]);
    expect((await pool.query<{ recent: boolean }>(
      "SELECT pro_ended_at > now() - interval '1 minute' AS recent FROM account_entitlements WHERE user_id = $1",
      [active])).rows).toEqual([{ recent: true }]);
  });

  it("drops the unused Auth0 session tables in 0217, rows and references included", async () => {
    const file = "0217_drop_auth0_tables.sql";
    await applyThrough(LADDER.indexOf(file));
    const [browser, desktop, ticket] = [1, 2, 3].map((fill) => Buffer.alloc(32, fill));
    await pool.query("INSERT INTO auth0_browser_sessions(credential_hash,provider_sub,expires_at) VALUES($1,'auth0|example',now())", [browser]);
    await pool.query("INSERT INTO auth0_desktop_sessions(credential_hash,source_hash,expires_at) VALUES($1,$2,now())", [desktop, browser]);
    await pool.query("INSERT INTO auth0_handoff_tickets(ticket_hash,source_hash,challenge,expires_at) VALUES($1,$2,$3,now())", [ticket, browser, "c".repeat(43)]);
    await pool.query("INSERT INTO auth0_session_revocations(provider_sub,revoked_before) VALUES('auth0|example',now())");
    expect(await runMigrations(pool)).toContain(file);
    expect((await pool.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE 'auth0\\_%'")).rows).toEqual([]);
  });

  it("applies the NEWEST migration to a database at the previous revision", async () => {
    // The actual production upgrade path, and the one a fresh-install test
    // cannot see: DDL that is fine against an empty schema can still fail
    // against the schema the previous migration left behind. Generic over the
    // ladder, so it keeps testing whatever the newest migration is.
    await applyThrough(LADDER.length - 1);
    const ran = await runMigrations(pool);
    expect(ran).toEqual([LADDER[LADDER.length - 1]]);
  });

  it("preserves historical connect tickets as waking while allowing passive tickets", async () => {
    await applyThrough(LADDER.indexOf("0189_cloud_v2_session_signout.sql") + 1);
    const owner = await seedCredentialOwner(pool), id = randomUUID();
    await pool.query(`INSERT INTO cloud_v2_workspaces(id,org_id,creator_user_id,name,repository,branch,base_branch,state)
      VALUES($1,$2,$3,'Existing','o/r','topic','main','stopped')`, [id, owner.organizationId, owner.userId]);
    const insert = `INSERT INTO cloud_v2_tokens(token_hash,workspace_id,kind,user_id,expires_at)
      VALUES($1,$2,'connect',$3,now()+interval '1 minute')`;
    await pool.query(insert, [randomBytes(32), id, owner.userId]);
    const snapshot = async () => (await pool.query(`SELECT workspace_id,kind,user_id,expires_at,used_at,created_at
      FROM cloud_v2_tokens WHERE workspace_id=$1 ORDER BY created_at`, [id])).rows;
    const before = await snapshot();
    expect(await runMigrations(pool)).toContain("0190_cloud_v2_connect_wake.sql");
    expect(await snapshot()).toEqual(before);
    expect((await pool.query("SELECT wake_on_connect FROM cloud_v2_tokens WHERE workspace_id=$1", [id])).rows)
      .toEqual([{ wake_on_connect: true }]);
    // An older writer that omits the new column must retain waking admission.
    expect((await pool.query(`${insert} RETURNING wake_on_connect`, [randomBytes(32), id, owner.userId])).rows)
      .toEqual([{ wake_on_connect: true }]);
    expect((await pool.query(`INSERT INTO cloud_v2_tokens(token_hash,workspace_id,kind,user_id,expires_at,wake_on_connect)
      VALUES($1,$2,'connect',$3,now()+interval '1 minute',false) RETURNING wake_on_connect`, [randomBytes(32), id, owner.userId])).rows)
      .toEqual([{ wake_on_connect: false }]);
  });

  it("preserves existing tickets and scopes sign-out to the exact creator session", async () => {
    const file = "0201_cloud_v2_app_sessions.sql";
    await applyThrough(LADDER.indexOf(file));
    const owner = await seedCredentialOwner(pool), other = await seedCredentialOwner(pool), id = randomUUID();
    await pool.query(`INSERT INTO cloud_v2_workspaces(id,org_id,creator_user_id,name,repository,branch,base_branch,state,worker_token_hash)
      VALUES($1,$2,$3,'Existing','o/r','topic','main','running',$4)`, [id, owner.organizationId, owner.userId, randomBytes(32)]);
    await pool.query(`INSERT INTO cloud_v2_tokens(token_hash,workspace_id,kind,user_id,expires_at,wake_on_connect)
      VALUES($1,$2,'connect',$3,now()+interval '1 minute',false)`, [randomBytes(32), id, owner.userId]);
    const before = (await pool.query("SELECT * FROM cloud_v2_workspaces WHERE id=$1", [id])).rows;
    expect(await runMigrations(pool)).toContain(file);
    expect((await pool.query("SELECT provider_session_id,wake_on_connect FROM cloud_v2_tokens WHERE workspace_id=$1", [id])).rows)
      .toEqual([{ provider_session_id: null, wake_on_connect: false }]);
    expect((await pool.query(`SELECT data_type,is_nullable FROM information_schema.columns
      WHERE table_schema='public' AND table_name='cloud_v2_tokens' AND column_name='provider_session_id'`)).rows)
      .toEqual([{ data_type: "text", is_nullable: "YES" }]);
    for (const sid of ["session-a", "session-b"]) await pool.query(`INSERT INTO cloud_v2_tokens
      (token_hash,workspace_id,kind,user_id,expires_at,provider_session_id)
      VALUES($1,$2,'connect',$3,now()+interval '1 minute',$4)`, [randomBytes(32), id, owner.userId, sid]);
    await pool.query(`INSERT INTO cloud_v2_tokens(token_hash,workspace_id,kind,expires_at)
      VALUES($1,$2,'proxy',now()+interval '1 minute')`, [randomBytes(32), id]);
    const active = async () => (await pool.query(`SELECT kind,provider_session_id FROM cloud_v2_tokens
      WHERE workspace_id=$1 AND expires_at>clock_timestamp() ORDER BY kind,provider_session_id NULLS FIRST`, [id])).rows;
    const all = await active();
    // The event's user is part of the scope; a matching sid alone is not enough.
    await pool.query(`INSERT INTO security_events(kind,user_id,provider_session_id)
      VALUES('session.revoked',$1,'session-a')`, [other.userId]);
    expect(await active()).toEqual(all);
    await pool.query(`INSERT INTO security_events(kind,user_id,provider_session_id)
      VALUES('session.revoked',$1,'session-a')`, [owner.userId]);
    expect(await active()).toEqual([
      { kind: "connect", provider_session_id: null },
      { kind: "connect", provider_session_id: "session-b" },
      { kind: "proxy", provider_session_id: null },
    ]);
    // Later migrations may add columns; every value this row already had is unchanged.
    const after = (await pool.query("SELECT * FROM cloud_v2_workspaces WHERE id=$1", [id])).rows;
    expect(JSON.stringify(after.map(row => Object.fromEntries(Object.keys(before[0]).map(key => [key, row[key]]))))).toBe(JSON.stringify(before));
  });

  it("preserves issued security cursors even after every historical event was erased", async () => {
    await applyThrough(LADDER.indexOf("0075_security_event_commit_order.sql"));
    await pool.query("SELECT setval('security_events_sequence_seq', 200, true)");
    await runMigrations(pool);
    const next = await pool.query("SELECT nextval('security_event_delivery_sequence') AS cursor");
    expect(Number(next.rows[0].cursor)).toBe(201);
  });

  it("adds owner-only append-only Organization entitlement activation evidence", async () => {
    await runMigrations(pool);
    await expect(
      pool.query<{ relation: string | null }>(
        `SELECT to_regclass(
           'public.cloud_workspace_entitlement_changes'
         )::text AS relation`,
      ),
    ).resolves.toMatchObject({
      rows: [{ relation: "cloud_workspace_entitlement_changes" }],
    });
    await expect(
      pool.query(
        `SELECT has_table_privilege(
           'zeros_app', 'public.cloud_workspace_entitlement_changes', 'INSERT'
         ) AS can_insert`,
      ),
    ).resolves.toMatchObject({ rows: [{ can_insert: false }] });
  });

  it("backfills provider erasure fences but keeps incomplete historical purges unresolved", async () => {
    const fenceMigration = "0061_workos_provider_erasure_fences.sql";
    const fenceMigrationIndex = LADDER.indexOf(fenceMigration);
    expect(fenceMigrationIndex).toBeGreaterThan(0);
    await applyThrough(fenceMigrationIndex);

    const evidencedRequest = "71717171-7171-4171-8171-717171717171";
    const unresolvedRequest = "72727272-7272-4272-8272-727272727272";
    await pool.query(
      `INSERT INTO deletion_requests (
         id, public_code, target_kind, target_id, state, requested_at,
         purge_after, purge_started_at, purged_at
       ) VALUES
         ($1, 'ZD-HSTF-ENCD', 'account', $1, 'purged',
          '2025-01-01T00:00:00Z', '2025-01-31T00:00:00Z',
          '2025-01-31T00:00:00Z', '2025-01-31T00:01:00Z'),
         ($2, 'ZD-HSTN-OFNC', 'organization', $2, 'purged',
          '2025-02-01T00:00:00Z', '2025-03-03T00:00:00Z',
          '2025-03-03T00:00:00Z', '2025-03-03T00:01:00Z')`,
      [evidencedRequest, unresolvedRequest],
    );
    await pool.query(
      `INSERT INTO deletion_request_events (
         deletion_request_id, action, metadata
       ) VALUES ($1, 'purge.provider_erasure_fenced', $2::jsonb)`,
      [
        evidencedRequest,
        JSON.stringify({
          provider: "workos",
          workosSubjectHashes: ["a".repeat(64)],
        }),
      ],
    );

    await expect(runMigrations(pool)).resolves.toEqual([
      fenceMigration,
      "0062_cloud_workspace_entitlement_operations.sql",
      "0063_cloud_workspace_compute_providers.sql",
      "0064_cloud_workspace_provider_operations.sql",
      "0065_cloud_workspace_engine_devices.sql",
      "0066_cloud_workspace_commands.sql",
      "0067_cloud_workspace_event_streams.sql",
      "0068_cloud_workspace_setup_retry_fences.sql",
      "0069_cloud_workspace_action_receipts.sql",
      "0070_cloud_workspace_checkpoint_recovery.sql",
      "0071_cloud_workspace_runtime_services.sql",
      "0072_cloud_workspace_compute_credits.sql",
      "0073_cloud_workspace_compute_leases.sql",
      "0074_cloud_workspace_drift_scheduling.sql",
      ...LADDER.slice(LADDER.indexOf("0075_security_event_commit_order.sql")),
    ]);
    await expect(
      pool.query(
        `SELECT fence.provider, fence.subject_kind, fence.hash_version,
                fence.subject_hash, reconciliation.disposition
         FROM workos_provider_erasure_fences fence
         JOIN workos_provider_erasure_reconciliations reconciliation
           ON reconciliation.deletion_request_id = fence.deletion_request_id`,
      ),
    ).resolves.toMatchObject({
      rows: [
        {
          provider: "workos",
          subject_kind: "user",
          hash_version: 1,
          subject_hash: "a".repeat(64),
          disposition: "fenced",
        },
      ],
    });
    await expect(
      pool.query(
        `SELECT count(*)::integer AS unresolved
         FROM deletion_requests request
         WHERE request.state = 'purged'
           AND NOT EXISTS (
             SELECT 1
             FROM workos_provider_erasure_reconciliations reconciliation
             WHERE reconciliation.deletion_request_id = request.id
           )`,
      ),
    ).resolves.toMatchObject({ rows: [{ unresolved: 1 }] });
    await expect(
      pool.query(
        `UPDATE workos_provider_erasure_fences
         SET subject_hash = $1`,
        ["b".repeat(64)],
      ),
    ).rejects.toMatchObject({ code: "55000" });
  });

  it("moves pre-fence failed rotations into conservative target cleanup", async () => {
    const fenceMigration = "0060_cloud_workspace_pending_blob_deletions.sql";
    const fenceMigrationIndex = LADDER.indexOf(fenceMigration);
    expect(fenceMigrationIndex).toBeGreaterThan(0);
    await applyThrough(fenceMigrationIndex);

    const userId = "61616161-6161-4161-8161-616161616161";
    const organizationId = "62626262-6262-4262-8262-626262626262";
    const sourceBlobId = "63636363-6363-4363-8363-636363636363";
    const publishedBlobId = "64646464-6464-4464-8464-646464646464";
    const succeededBlobId = "65656565-6565-4565-8565-656565656565";
    const deletedBlobId = "66666666-6666-4666-8666-666666666666";
    const restoredBlobId = "67676767-6767-4767-8767-676767676767";
    const sourceKey = `workspace/v2/${organizationId}/${sourceBlobId}/k1`;
    const sourceTargetKey = `workspace/v2/${organizationId}/${sourceBlobId}/k2`;
    const publishedSourceKey = `workspace/v2/${organizationId}/${publishedBlobId}/k1`;
    const publishedTargetKey = `workspace/v2/${organizationId}/${publishedBlobId}/k2`;
    const succeededSourceKey = `workspace/v2/${organizationId}/${succeededBlobId}/k1`;
    const succeededTargetKey = `workspace/v2/${organizationId}/${succeededBlobId}/k2`;
    const deletedKey = `workspace/v2/${organizationId}/${deletedBlobId}/k1`;
    await pool.query(
      `INSERT INTO users (id, email)
       VALUES ($1, 'rotation-upgrade@example.test')`,
      [userId],
    );
    await pool.query(
      `INSERT INTO organizations (
         id, slug, name, created_by, is_personal, cloud_workspaces_allowed
       ) VALUES ($1, 'rotation-upgrade', 'Rotation Upgrade', $2, false, true)`,
      [organizationId, userId],
    );
    await pool.query(
      `INSERT INTO workspace_blobs (
         id, org_id, plaintext_sha256, ciphertext_sha256, plaintext_bytes,
         ciphertext_bytes, object_key, encryption_key_version, nonce, auth_tag,
         state, available_at, deleted_at
       ) VALUES
       ($1, $3, decode(repeat('11', 32), 'hex'),
        decode(repeat('12', 32), 'hex'), 5, 5, $4, 1,
        decode(repeat('13', 12), 'hex'), decode(repeat('14', 16), 'hex'),
        'available', now(), NULL),
       ($2, $3, decode(repeat('21', 32), 'hex'),
        decode(repeat('22', 32), 'hex'), 7, 7, $5, 2,
        decode(repeat('23', 12), 'hex'), decode(repeat('24', 16), 'hex'),
        'available', now(), NULL),
       ($6, $3, decode(repeat('31', 32), 'hex'),
        decode(repeat('32', 32), 'hex'), 9, 9, $7, 2,
        decode(repeat('33', 12), 'hex'), decode(repeat('34', 16), 'hex'),
        'available', now(), NULL),
       ($8, $3, decode(repeat('41', 32), 'hex'),
        decode(repeat('42', 32), 'hex'), 11, 11, $9, 1,
        decode(repeat('43', 12), 'hex'), decode(repeat('44', 16), 'hex'),
        'deleted', now(), now())`,
      [
        sourceBlobId,
        publishedBlobId,
        organizationId,
        sourceKey,
        publishedTargetKey,
        succeededBlobId,
        succeededTargetKey,
        deletedBlobId,
        deletedKey,
      ],
    );
    await pool.query(
      `INSERT INTO workspace_blob_rotation_jobs (
         blob_id, org_id, target_key_version, source_object_key,
         target_object_key, state, completed_at, reserved_bytes
       ) VALUES
       ($1, $3, 2, $4, $5, 'failed', now(), 0),
       ($2, $3, 2, $6, $7, 'failed', now(), 3),
       ($8, $3, 2, $9, $10, 'succeeded', now(), 0)`,
      [
        sourceBlobId,
        publishedBlobId,
        organizationId,
        sourceKey,
        sourceTargetKey,
        publishedSourceKey,
        publishedTargetKey,
        succeededBlobId,
        succeededSourceKey,
        succeededTargetKey,
      ],
    );

    await expect(runLegacyMigrations()).resolves.toEqual([
      fenceMigration,
      "0061_workos_provider_erasure_fences.sql",
      "0062_cloud_workspace_entitlement_operations.sql",
      "0063_cloud_workspace_compute_providers.sql",
      "0064_cloud_workspace_provider_operations.sql",
      "0065_cloud_workspace_engine_devices.sql",
      "0066_cloud_workspace_commands.sql",
      "0067_cloud_workspace_event_streams.sql",
      "0068_cloud_workspace_setup_retry_fences.sql",
      "0069_cloud_workspace_action_receipts.sql",
      "0070_cloud_workspace_checkpoint_recovery.sql",
      "0071_cloud_workspace_runtime_services.sql",
      "0072_cloud_workspace_compute_credits.sql",
      "0073_cloud_workspace_compute_leases.sql",
      "0074_cloud_workspace_drift_scheduling.sql",
      ...LADDER.filter(file=>file < "0182_").slice(LADDER.indexOf("0075_security_event_commit_order.sql")),
    ]);
    await expect(
      pool.query(
        `SELECT blob_id, state, reserved_bytes, completed_at
         FROM workspace_blob_rotation_jobs
         WHERE blob_id IN ($1, $2)
         ORDER BY blob_id`,
        [sourceBlobId, publishedBlobId],
      ),
    ).resolves.toMatchObject({
      rows: [
        {
          blob_id: sourceBlobId,
          state: "target_cleanup_pending",
          reserved_bytes: "5",
          completed_at: null,
        },
        {
          blob_id: publishedBlobId,
          state: "target_cleanup_pending",
          reserved_bytes: "7",
          completed_at: null,
        },
      ],
    });
    await expect(
      pool.query(
        `SELECT state, reserved_bytes FROM workspace_blob_rotation_jobs
         WHERE blob_id = $1`,
        [succeededBlobId],
      ),
    ).resolves.toMatchObject({
      rows: [{ state: "succeeded", reserved_bytes: "0" }],
    });
    await expect(
      pool.query(
        `SELECT blob_id, object_key, reserved_bytes, fenced_at
         FROM workspace_blob_object_deletions
         ORDER BY blob_id, object_key`,
      ),
    ).resolves.toMatchObject({
      rows: [
        {
          blob_id: succeededBlobId,
          object_key: succeededSourceKey,
          reserved_bytes: "9",
          fenced_at: null,
        },
        {
          blob_id: deletedBlobId,
          object_key: deletedKey,
          reserved_bytes: "11",
          fenced_at: null,
        },
      ],
    });
    await expect(
      pool.query(
        `INSERT INTO workspace_blobs (
           id, org_id, plaintext_sha256, plaintext_bytes, object_key,
           encryption_key_version, nonce
         ) VALUES ($1, $2, decode(repeat('41', 32), 'hex'), 11, $3, 2,
                   decode(repeat('45', 12), 'hex'))`,
        [
          restoredBlobId,
          organizationId,
          `workspace/v2/${organizationId}/${restoredBlobId}/k2`,
        ],
      ),
    ).resolves.toMatchObject({ rowCount: 1 });
    await expect(
      pool.query(
        `INSERT INTO workspace_blobs (
           id, org_id, plaintext_sha256, plaintext_bytes, object_key,
           encryption_key_version, nonce
         ) VALUES ($1, $2, decode(repeat('41', 32), 'hex'), 11, $3, 2,
                   decode(repeat('46', 12), 'hex'))`,
        [
          "68686868-6868-4868-8868-686868686868",
          organizationId,
          `workspace/v2/${organizationId}/68686868-6868-4868-8868-686868686868/k2`,
        ],
      ),
    ).rejects.toMatchObject({ code: "23505" });
  });

  it("removes legacy raw secret digests without invalidating encrypted rows", async () => {
    const verifierMigrationIndex = LADDER.indexOf(
      "0056_cloud_workspace_secret_verifiers.sql",
    );
    expect(verifierMigrationIndex).toBeGreaterThan(0);
    await applyThrough(verifierMigrationIndex);

    const userId = "10101010-1010-4010-8010-101010101010";
    const orgId = "20202020-2020-4020-8020-202020202020";
    const bindingId = "30303030-3030-4030-8030-303030303030";
    await pool.query("BEGIN");
    try {
      await pool.query(
        `INSERT INTO users (id, email)
         VALUES ($1, 'legacy-secret-upgrade@example.test')`,
        [userId],
      );
      await pool.query(
        `INSERT INTO organizations (
           id, slug, name, created_by, is_personal, cloud_workspaces_allowed
         ) VALUES ($1, 'legacy-secret-upgrade', 'Legacy Secret Upgrade',
                   $2, false, true)`,
        [orgId, userId],
      );
      await pool.query(
        `INSERT INTO secret_bindings (
           id, org_id, owner_kind, name, purpose, placement, created_at
         ) VALUES ($1, $2, 'organization', 'LEGACY_TOKEN', 'environment',
                   'cloud', now())`,
        [bindingId, orgId],
      );
      await pool.query(
        `INSERT INTO secret_binding_versions (
           binding_id, org_id, version, key_version, nonce, ciphertext,
           auth_tag, value_sha256, created_by
         ) VALUES (
           $1, $2, 1, 1, decode(repeat('11', 12), 'hex'),
           decode('aabbcc', 'hex'), decode(repeat('22', 16), 'hex'),
           decode(repeat('33', 32), 'hex'), $3
         )`,
        [bindingId, orgId, userId],
      );
      await pool.query("COMMIT");
    } catch (error) {
      await pool.query("ROLLBACK");
      throw error;
    }

    await runLegacyMigrations();
    const columns = await pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'secret_binding_versions'
         AND column_name IN ('value_sha256', 'value_verifier', 'verifier_scheme')
       ORDER BY column_name`,
    );
    expect(columns.rows.map((row) => row.column_name)).toEqual([
      "value_verifier",
      "verifier_scheme",
    ]);
    await expect(
      pool.query(
        `SELECT key_version, encode(nonce, 'hex') AS nonce,
                encode(ciphertext, 'hex') AS ciphertext,
                encode(auth_tag, 'hex') AS auth_tag,
                verifier_scheme, value_verifier
         FROM secret_binding_versions WHERE binding_id = $1`,
        [bindingId],
      ),
    ).resolves.toMatchObject({
      rows: [
        {
          key_version: 1,
          nonce: "111111111111111111111111",
          ciphertext: "aabbcc",
          auth_tag: "22222222222222222222222222222222",
          verifier_scheme: 0,
          value_verifier: null,
        },
      ],
    });
  });

  it.each(LADDER.map((_, revision) => revision))(
    "replays from intermediate revision %i",
    async (revision) => {
      // A deployment can be at ANY prior revision (a long-lived staging box, a
      // restored backup, a rollback). Every suffix of the ladder must apply to
      // the state its prefix leaves. This deliberately runs the full ladder once
      // per starting revision. Give each path its own bounded test so growing
      // the ladder cannot exhaust one shared timeout while SQL is progressing.
      await applyThrough(revision);
      const ran = await runMigrations(pool);
      expect(ran).toEqual(LADDER.slice(revision));
    },
    30_000,
  );

  // This populated upgrade also applies every migration, then verifies the
  // backfill and lease fences; it needs the intermediate-revision 30 s budget.
  it("backfills immutable setup inputs and safely requeues pre-lease running work", async () => {
    const setupMigrationIndex = LADDER.findIndex((file) =>
      file.endsWith("_cloud_workspace_setup_worker.sql"),
    );
    expect(setupMigrationIndex).toBeGreaterThan(0);
    await applyThrough(setupMigrationIndex);

    const userId = "11111111-1111-4111-8111-111111111111";
    const orgId = "22222222-2222-4222-8222-222222222222";
    const teamId = "33333333-3333-4333-8333-333333333333";
    const workspaceId = "44444444-4444-4444-8444-444444444444";
    await pool.query("BEGIN");
    try {
      await pool.query(
        `INSERT INTO users (id, email) VALUES ($1, 'setup-owner@example.test')`,
        [userId],
      );
      await pool.query(
        `INSERT INTO organizations (
           id, slug, name, created_by, is_personal, cloud_workspaces_allowed
         ) VALUES ($1, 'setup-upgrade', 'Setup Upgrade', $2, false, true)`,
        [orgId, userId],
      );
      await pool.query(
        `INSERT INTO teams (
           id, org_id, slug, name, is_default, created_by
         ) VALUES ($1, $2, 'default', 'Default', true, $3)`,
        [teamId, orgId, userId],
      );
      await pool.query(
        `INSERT INTO cloud_workspaces (
           id, org_id, team_id, created_by, display_name,
           repository_forge, repository_owner, repository_name,
           repository_revision, status, desired_state
         ) VALUES ($1, $2, $3, $4, 'Upgrade', 'github.com', 'withso',
                   'zeros', 'release/test', 'setting_up', 'running')`,
        [workspaceId, orgId, teamId, userId],
      );
      await pool.query(
        `INSERT INTO cloud_workspace_generations (
           workspace_id, generation, org_id, provider, image_ref,
           architecture, cpu_millicores, memory_mib, storage_mib, created_by
         ) VALUES ($1, 1, $2, 'daytona', 'snap-pinned', 'linux/amd64',
                   2000, 4096, 20480, $3)`,
        [workspaceId, orgId, userId],
      );
      await pool.query(
        `INSERT INTO cloud_workspace_setup_runs (
           workspace_id, generation, org_id, attempt, state, started_at
         ) VALUES ($1, 1, $2, 1, 'running', now())`,
        [workspaceId, orgId],
      );
      await pool.query("COMMIT");
    } catch (error) {
      await pool.query("ROLLBACK");
      throw error;
    }

    await runLegacyMigrations();
    const result = await pool.query(
      `SELECT ss.repository_forge, ss.repository_owner, ss.repository_name,
              ss.repository_revision, ss.settings_snapshot,
              ss.settings_snapshot_sha256 =
                digest(ss.settings_snapshot::text, 'sha256') AS valid_hash,
              sr.state, sr.error_code, sr.started_at, sr.claim_count,
              sr.execution_fence, sr.lease_owner, sr.lease_expires_at
       FROM cloud_workspace_setup_specs ss
       JOIN cloud_workspace_setup_runs sr
         ON sr.workspace_id = ss.workspace_id
        AND sr.generation = ss.generation
       WHERE ss.workspace_id = $1`,
      [workspaceId],
    );
    expect(result.rows[0]).toEqual({
      repository_forge: "github.com",
      repository_owner: "withso",
      repository_name: "zeros",
      repository_revision: "release/test",
      settings_snapshot: { schemaVersion: 1, values: {} },
      valid_hash: true,
      state: "queued",
      error_code: "setup_lease_upgrade_requeued",
      started_at: null,
      claim_count: 0,
      execution_fence: "0",
      lease_owner: null,
      lease_expires_at: null,
    });
  }, 30_000);

  it("retires setup grants that predate execution-fence authority", async () => {
    const authorityMigrationIndex = LADDER.findIndex((file) =>
      file.endsWith("_cloud_workspace_setup_authority.sql"),
    );
    expect(authorityMigrationIndex).toBeGreaterThan(0);
    await applyThrough(authorityMigrationIndex);

    const userId = "11111111-1111-4111-8111-111111111112";
    const orgId = "22222222-2222-4222-8222-222222222223";
    const teamId = "33333333-3333-4333-8333-333333333334";
    const workspaceId = "44444444-4444-4444-8444-444444444445";
    const grantId = "55555555-5555-4555-8555-555555555556";
    await pool.query("BEGIN");
    try {
      await pool.query(
        `INSERT INTO users (id, email)
         VALUES ($1, 'setup-authority-upgrade@example.test')`,
        [userId],
      );
      await pool.query(
        `INSERT INTO organizations (
           id, slug, name, created_by, is_personal, cloud_workspaces_allowed
         ) VALUES ($1, 'setup-authority-upgrade', 'Setup Authority Upgrade',
                   $2, false, true)`,
        [orgId, userId],
      );
      await pool.query(
        `INSERT INTO teams (
           id, org_id, slug, name, is_default, created_by
         ) VALUES ($1, $2, 'default', 'Default', true, $3)`,
        [teamId, orgId, userId],
      );
      await pool.query(
        `INSERT INTO cloud_workspaces (
           id, org_id, team_id, created_by, display_name,
           repository_forge, repository_owner, repository_name,
           repository_revision, status, desired_state
         ) VALUES ($1, $2, $3, $4, 'Authority Upgrade', 'github.com',
                   'withso', 'zeros', 'main', 'setting_up', 'running')`,
        [workspaceId, orgId, teamId, userId],
      );
      await pool.query(
        `INSERT INTO cloud_workspace_generations (
           workspace_id, generation, org_id, provider, image_ref,
           architecture, cpu_millicores, memory_mib, storage_mib,
           source_commit, created_by
         ) VALUES ($1, 1, $2, 'daytona', 'snap-pinned', 'linux/amd64',
                   2000, 4096, 20480,
                   '0123456789abcdef0123456789abcdef01234567', $3)`,
        [workspaceId, orgId, userId],
      );
      await pool.query(
        `INSERT INTO cloud_workspace_setup_specs (
           workspace_id, generation, org_id, repository_forge,
           repository_owner, repository_name, repository_revision,
           settings_snapshot, settings_snapshot_sha256
         ) VALUES ($1, 1, $2, 'github.com', 'withso', 'zeros', 'main',
                   '{"schemaVersion":1,"values":{}}'::jsonb,
                   digest('{"values": {}, "schemaVersion": 1}'::jsonb::text,
                          'sha256'))`,
        [workspaceId, orgId],
      );
      await pool.query(
        `INSERT INTO cloud_workspace_setup_runs (
           workspace_id, generation, org_id, attempt
         ) VALUES ($1, 1, $2, 1)`,
        [workspaceId, orgId],
      );
      await pool.query(
        `INSERT INTO cloud_workspace_endpoint_grants (
           id, workspace_id, generation, org_id, account_user_id, purpose,
           audience, token_hash, account_revision, authorization_revision,
           expires_at
         ) VALUES ($1, $2, 1, $3, $4, 'setup',
                   'https://control.example.test/', digest('legacy-token', 'sha256'), 1, 1,
                   now() + interval '5 minutes')`,
        [grantId, workspaceId, orgId, userId],
      );
      await pool.query("COMMIT");
    } catch (error) {
      await pool.query("ROLLBACK");
      throw error;
    }

    expect(await runLegacyMigrations()).toEqual(
      LADDER.filter(file=>file < "0182_").slice(authorityMigrationIndex),
    );
    const retired = await pool.query(
      `SELECT revoked_at IS NOT NULL AS revoked,
              setup_run_id, setup_execution_fence
       FROM cloud_workspace_endpoint_grants
       WHERE id = $1`,
      [grantId],
    );
    expect(retired.rows[0]).toEqual({
      revoked: true,
      setup_run_id: null,
      setup_execution_fence: null,
    });
    await expect(
      pool.query(
        `UPDATE cloud_workspace_endpoint_grants
         SET revoked_at = NULL WHERE id = $1`,
        [grantId],
      ),
    ).rejects.toThrow(/setup_binding_check|check constraint/i);
  });

  it("backfills deleted-account authority in workspace-before-grant lock order", async () => {
    const engineAuthorityIndex = LADDER.findIndex((file) =>
      file.endsWith("_cloud_workspace_engine_authority.sql"),
    );
    expect(engineAuthorityIndex).toBeGreaterThan(0);
    await applyThrough(engineAuthorityIndex);

    const userId = "11111111-1111-4111-8111-111111111118";
    const orgId = "22222222-2222-4222-8222-222222222228";
    const teamId = "33333333-3333-4333-8333-333333333338";
    const workspaceId = "44444444-4444-4444-8444-444444444448";
    const grantId = "55555555-5555-4555-8555-555555555558";
    await pool.query(
      `INSERT INTO users (id, email)
       VALUES ($1, 'deleted-owner-upgrade@example.test')`,
      [userId],
    );
    await pool.query(
      `INSERT INTO organizations (
         id, slug, name, created_by, is_personal, cloud_workspaces_allowed
       ) VALUES ($1, 'deleted-owner-upgrade', 'Deleted Owner Upgrade',
                 $2, false, true)`,
      [orgId, userId],
    );
    await pool.query(
      `INSERT INTO teams (
         id, org_id, slug, name, is_default, created_by
       ) VALUES ($1, $2, 'default', 'Default', true, $3)`,
      [teamId, orgId, userId],
    );
    const seed = await pool.connect();
    try {
      await seed.query("BEGIN");
      await seed.query(
        `INSERT INTO cloud_workspaces (
           id, org_id, team_id, created_by, display_name,
           repository_forge, repository_owner, repository_name,
           repository_revision, status, desired_state
         ) VALUES ($1, $2, $3, $4, 'Deleted Owner Upgrade', 'github.com',
                   'withso', 'zeros', 'main', 'ready', 'running')`,
        [workspaceId, orgId, teamId, userId],
      );
      await seed.query(
        `INSERT INTO cloud_workspace_generations (
           workspace_id, generation, org_id, provider, image_ref,
           architecture, cpu_millicores, memory_mib, storage_mib, created_by
         ) VALUES ($1, 1, $2, 'daytona', 'snap-pinned', 'linux/amd64',
                   2000, 4096, 20480, $3)`,
        [workspaceId, orgId, userId],
      );
      await seed.query(
        `INSERT INTO cloud_workspace_client_access_grants (
           id, workspace_id, generation, org_id, account_user_id, kind,
           provider_resource_id, provider_access_id, token_hash,
           idempotency_key, request_sha256, state, requested_expires_at,
           expires_at, issued_at
         ) VALUES ($1, $2, 1, $3, $4, 'ssh', 'sandbox-upgrade',
                   'provider-access-upgrade', digest('access-token', 'sha256'),
                   'upgrade-lock-order', digest('request', 'sha256'), 'active',
                   now() + interval '15 minutes',
                   now() + interval '15 minutes', now())`,
        [grantId, workspaceId, orgId, userId],
      );
      await seed.query("COMMIT");
    } catch (error) {
      await seed.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      seed.release();
    }
    await pool.query(`UPDATE users SET deleted_at = now() WHERE id = $1`, [
      userId,
    ]);

    const workspaceOwner = await pool.connect();
    let migration: ReturnType<typeof runMigrations> | null = null;
    try {
      await workspaceOwner.query("BEGIN");
      await workspaceOwner.query("SET LOCAL statement_timeout = '750ms'");
      await workspaceOwner.query(
        `SELECT 1 FROM cloud_workspaces WHERE id = $1 FOR UPDATE`,
        [workspaceId],
      );

      migration = runLegacyMigrations();
      await vi.waitFor(
        async () => {
          const waiting = await pool.query<{ count: number }>(
            `SELECT count(*)::int AS count
             FROM pg_stat_activity
             WHERE datname = current_database()
               AND pid <> pg_backend_pid()
               AND wait_event_type = 'Lock'
               AND query LIKE '%0025 — Engine membership retirement%'`,
          );
          expect(waiting.rows[0]!.count).toBeGreaterThan(0);
        },
        { timeout: 2_000, interval: 20 },
      );

      // The migration must wait for workspace authority before taking schema or
      // row locks on child tables. Otherwise its engine ALTER and/or credential
      // backfill forms the inverse edge and these ordinary workspace-first
      // mutations time out or deadlock.
      await expect(
        workspaceOwner.query(
          `UPDATE cloud_workspace_engine_instances
           SET updated_at = now() WHERE workspace_id = $1`,
          [workspaceId],
        ),
      ).resolves.toMatchObject({ rowCount: 0 });
      await expect(
        workspaceOwner.query(
          `UPDATE cloud_workspace_client_access_grants
           SET updated_at = now() WHERE id = $1`,
          [grantId],
        ),
      ).resolves.toMatchObject({ rowCount: 1 });
      await workspaceOwner.query("COMMIT");
      await expect(migration).resolves.toEqual(
        LADDER.filter(file=>file < "0182_").slice(engineAuthorityIndex),
      );
    } finally {
      await workspaceOwner.query("ROLLBACK").catch(() => undefined);
      if (migration) await migration.catch(() => undefined);
      workspaceOwner.release();
    }

    const retired = await pool.query(
      `SELECT desired_state, status
       FROM cloud_workspaces WHERE id = $1`,
      [workspaceId],
    );
    expect(retired.rows[0]).toEqual({
      desired_state: "deleted",
      status: "deleting",
    });
  });

  it("seeds awake time only from migration and keeps the earliest send without guessing first activity", async () => {
    const index = LADDER.findIndex(file => file.endsWith("_cloud_awake_periods.sql"));
    expect(index).toBeGreaterThan(0);
    await applyThrough(index);
    const user = randomUUID(), org = randomUUID(), running = randomUUID(), stopped = randomUUID();
    await pool.query("INSERT INTO users(id,email) VALUES($1,'creator@example.test')", [user]);
    await pool.query("INSERT INTO organizations(id,slug,name,created_by) VALUES($1,'example','Example',$2)", [org, user]);
    await pool.query(`INSERT INTO cloud_v2_workspaces(id,org_id,creator_user_id,name,repository,branch,base_branch,state,running_at,machine_person_activity_at)
      SELECT id,$1,$2,id::text,'example/project',id::text,'main',CASE WHEN id=$3 THEN 'running' ELSE 'stopped' END,
        now()-interval '1 day',now()-interval '1 hour' FROM unnest($4::uuid[]) u(id)`, [org, user, running, [running, stopped]]);
    await pool.query("INSERT INTO cloud_v2_prompt_chats(workspace_id,chat_id) VALUES($1,'chat')", [stopped]);
    const messages = await pool.query(`INSERT INTO cloud_v2_prompt_outbox
      (workspace_id,chat_id,user_message_id,creator_user_id,sequence,epoch,access_epoch,payload_hash,payload_bytes,receipt,created_at)
      SELECT $1,'chat',n::text,$2,n,0,0,repeat('a',64),0,'{}',now()-n*interval '1 minute' FROM generate_series(1,2) n
      RETURNING created_at`, [stopped, user]);
    const before = (await pool.query("SELECT clock_timestamp() AS at")).rows[0].at;
    await applyAndRecord(LADDER[index]!);
    expect((await pool.query("SELECT workspace_id,started_at >= $1 AS fresh,ended_at FROM cloud_awake_periods", [before])).rows)
      .toEqual([{ workspace_id: running, fresh: true, ended_at: null }]);
    expect((await pool.query("SELECT * FROM cloud_first_uses")).rows).toEqual([{
      org_id: org, workspace_id: stopped, first_message_at: messages.rows[1].created_at, first_person_activity_at: null,
    }]);
  });

  it("preserves account Pro, seats and Personal Cloud across organization plans", async () => {
    const index = LADDER.findIndex(file => file.endsWith("_organization_plans.sql"));
    expect(index).toBeGreaterThan(0);
    await applyThrough(index);
    const people = Array.from({ length: 7 }, () => randomUUID());
    const owner = people[0]!, org = randomUUID();
    await pool.query("INSERT INTO users(id,email) SELECT id,id::text||'@example.test' FROM unnest($1::uuid[]) u(id)", [people]);
    await pool.query(`INSERT INTO organizations(slug,name,created_by,is_personal,cloud_workspaces_allowed)
      SELECT 'personal-'||id::text,'Personal',id,true,false FROM unnest($1::uuid[]) u(id)`, [people]);
    await pool.query(`INSERT INTO organization_members(org_id,user_id,role)
      SELECT id,created_by,'owner' FROM organizations WHERE is_personal`);
    await pool.query(`INSERT INTO account_entitlements(user_id,plan,status,cloud_workspaces_allowed,source,valid_until)
      VALUES($1,'pro','active',true,'operator',now()+interval '1 day')`, [owner]);
    await pool.query("INSERT INTO organizations(id,slug,name,created_by) VALUES($1,'shared','Shared',$2)", [org, owner]);
    await pool.query(`INSERT INTO organization_members(org_id,user_id,role,created_at)
      SELECT $1,id,CASE WHEN n=1 THEN 'owner' ELSE 'member' END::organization_role,now()-interval '1 day'+n*interval '1 hour'
      FROM unnest($2::uuid[]) WITH ORDINALITY AS u(id,n)`, [org, people]);

    // This schema predates the current server. Exercise only the SQL available at this boundary.
    const snapshot = async () => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN READ ONLY; SET LOCAL app.system='on'; SET LOCAL app.cloud_personal='1'");
        return {
          organizations: (await client.query("SELECT to_jsonb(o) AS data, cloud_organization_enabled(o) AS cloud FROM organizations o ORDER BY id")).rows,
          members: (await client.query("SELECT to_jsonb(m) AS data, account_pro_active(user_id) AS pro FROM organization_members m ORDER BY org_id,user_id")).rows,
          entitlements: (await client.query("SELECT to_jsonb(e) AS data FROM account_entitlements e ORDER BY user_id")).rows,
          periods: (await client.query("SELECT * FROM organization_member_seat_periods ORDER BY org_id,user_id")).rows,
          seats: (await client.query(`SELECT o.id,s.user_id,s.seat FROM organizations o
            CROSS JOIN LATERAL organization_member_seats(o.id,10,5) s ORDER BY o.id,s.user_id`)).rows,
          holds: (await client.query(`SELECT org_id,user_id,organization_member_on_hold(org_id,user_id,10,5) AS held
            FROM organization_members ORDER BY org_id,user_id`)).rows,
        };
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    };
    const before = await snapshot();
    const shared = new Map(before.seats.filter(row => row.id === org).map(row => [row.user_id, row.seat]));
    expect(people.map(id => shared.get(id))).toEqual(["pro", "free", "free", "free", "free", "free", "hold"]);
    expect(before.periods).toHaveLength(14);
    expect(before.entitlements).toHaveLength(1);
    expect(before.members.filter(row => row.pro).map(row => row.data.user_id)).toEqual([owner, owner]);
    expect(before.organizations.filter(row => row.cloud).map(row => row.data.created_by)).toEqual([owner, owner]);
    await applyAndRecord(LADDER[index]!);
    expect((await pool.query("SELECT * FROM organization_plans")).rows).toEqual([]);
    expect(await snapshot()).toEqual(before);

    // A server from before the plan setting keeps running beside a new one. It gets the same answers, even with plans assigned.
    const access = LADDER.findIndex(file => file.endsWith("_organization_plan_access.sql"));
    expect(access).toBeGreaterThan(index);
    for (const file of LADDER.slice(index + 1, access + 1)) await applyAndRecord(file);
    await withPlanOperator(pool, owner, client => client.query(
      "INSERT INTO organization_plans(org_id,plan) SELECT id,CASE WHEN is_personal THEN 'max' ELSE 'free' END::organization_plan_id FROM organizations"));
    expect(await snapshot()).toEqual(before);
  });
});

// ── Per-migration data-preservation ──────────────────────
//
// Only migrations that TRANSFORM existing rows need one of these; most just add
// a table or column and the generic tests above cover them. 0006 renames every
// tenant table, moves a foreign key, and rewrites audit_log — so it gets one.
firstPart(d)("0006 org→team preserves existing data", () => {
  let pool: pg.Pool;
  const TEAM = "aaaaaaaa-0000-0000-0000-000000000001";
  const OWNER = "11111111-1111-1111-1111-111111111111";
  const MEMBER = "22222222-2222-2222-2222-222222222222";
  const SUBTEAM = "bbbbbbbb-0000-0000-0000-000000000002";

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, max: 3 });
    await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await pool.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    // Bring the database to the pre-rename revision (0005).
    for (const file of LADDER.filter((f) => f < "0006")) {
      await pool.query("BEGIN");
      await pool.query(readFileSync(path.join(MIGRATIONS_DIR, file), "utf8"));
      await pool.query("INSERT INTO schema_migrations (name) VALUES ($1)", [
        file,
      ]);
      await pool.query("COMMIT");
    }
    // Seed the org-era shape: a real org, two members, a NESTED sub-team, an
    // invitation pointing at that sub-team, settings, billing, and audit rows
    // in both the org.* and sub-team team.* namespaces.
    await pool.query(
      `INSERT INTO users (id, email) VALUES ($1,'owner@example.com'), ($2,'mate@example.com')`,
      [OWNER, MEMBER],
    );
    await pool.query(
      `INSERT INTO organizations (id, slug, name, logo, created_by)
       VALUES ($1,'acme','Acme','data:image/png;base64,iVBORw0KGgo=',$2)`,
      [TEAM, OWNER],
    );
    await pool.query(
      `INSERT INTO organization_members (org_id, user_id, role)
       VALUES ($1,$2,'owner'), ($1,$3,'member')`,
      [TEAM, OWNER, MEMBER],
    );
    await pool.query(
      `INSERT INTO teams (id, org_id, name, is_default)
       VALUES ('bbbbbbbb-0000-0000-0000-000000000001',$1,'Personal',true), ($2,$1,'Design',false)`,
      [TEAM, SUBTEAM],
    );
    await pool.query(
      `INSERT INTO invitations (org_id, email, token_hash, invited_by, team_id)
       VALUES ($1,'new@example.com','\\x00112233'::bytea,$2,$3)`,
      [TEAM, OWNER, SUBTEAM],
    );
    await pool.query(
      `INSERT INTO org_settings (org_id, scope, doc)
       VALUES ($1,'*','{"git":{"base_branch":"main"}}'::jsonb)`,
      [TEAM],
    );
    await pool.query(
      `INSERT INTO audit_log (org_id, actor_id, action)
       VALUES ($1,$2,'org.created'), ($1,$2,'org.renamed'),
              ($1,$2,'team.created'), ($1,$2,'member.invited')`,
      [TEAM, OWNER],
    );
    await pool.query(
      `INSERT INTO billing_customers (org_id, stripe_customer_id) VALUES ($1,'cus_123')`,
      [TEAM],
    );

    // Apply ONLY 0006. The ladder now continues by restoring the two-level
    // model in 0009; letting runMigrations apply every later file would make
    // this historical migration's assertions inspect the wrong revision.
    const file = LADDER.find((name) => name.startsWith("0006_"))!;
    await pool.query("BEGIN");
    await pool.query(readFileSync(path.join(MIGRATIONS_DIR, file), "utf8"));
    await pool.query("INSERT INTO schema_migrations (name) VALUES ($1)", [
      file,
    ]);
    await pool.query("COMMIT");
  });
  afterAll(async () => {
    await pool.end();
  });

  it("carries the org across as the team, identity and all", async () => {
    const { rows } = await pool.query(
      `SELECT id, slug, name, logo, created_by FROM teams`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: TEAM,
      slug: "acme",
      name: "Acme",
      created_by: OWNER,
    });
    expect(rows[0].logo).toContain("data:image/png");
  });

  it("keeps every membership and its role", async () => {
    // ORDER BY user_id, not role: `role` is the team_role ENUM, which sorts by
    // declaration order (owner, admin, member) rather than alphabetically.
    const { rows } = await pool.query(
      `SELECT user_id, role FROM team_members WHERE team_id = $1 ORDER BY user_id`,
      [TEAM],
    );
    expect(rows).toEqual([
      { user_id: OWNER, role: "owner" },
      { user_id: MEMBER, role: "member" },
    ]);
  });

  it("re-points invitations at the TENANT ROOT, not the deleted sub-team", async () => {
    // The subtle one. `invitations` had BOTH org_id and a sub-team team_id;
    // after the rename only one team_id survives and it must be the org's.
    // Getting this backwards would silently invite people into a dead row.
    const { rows } = await pool.query(`SELECT email, team_id FROM invitations`);
    expect(rows).toEqual([{ email: "new@example.com", team_id: TEAM }]);
  });

  it("separates the retired sub-team history from the tenant history", async () => {
    const { rows } = await pool.query<{ action: string; n: string }>(
      `SELECT action, count(*) n FROM audit_log GROUP BY action ORDER BY action`,
    );
    // org.created/org.renamed become team.*; the sub-team's own team.created
    // moves to subteam.* so the two never merge under one name.
    expect(rows.map((r) => r.action)).toEqual([
      "member.invited",
      "subteam.created",
      "team.created",
      "team.renamed",
    ]);
  });

  it("carries settings and billing over on the renamed key", async () => {
    const settings = await pool.query(`SELECT team_id, doc FROM team_settings`);
    expect(settings.rows[0]).toMatchObject({ team_id: TEAM });
    expect(settings.rows[0].doc).toEqual({ git: { base_branch: "main" } });
    const billing = await pool.query(`SELECT team_id FROM billing_customers`);
    expect(billing.rows[0]).toEqual({ team_id: TEAM });
  });

  it("leaves no org_* identifier anywhere in the schema", async () => {
    const { rows } = await pool.query<{ leftover: string }>(`
      SELECT 'table '  || table_name AS leftover FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name LIKE '%org%'
      UNION ALL
      SELECT 'column ' || table_name || '.' || column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND column_name LIKE '%org%'
      UNION ALL
      SELECT 'index '  || indexname FROM pg_indexes
        WHERE schemaname = 'public' AND indexname LIKE '%org%'
      UNION ALL
      SELECT 'policy ' || policyname FROM pg_policies
        WHERE schemaname = 'public' AND policyname LIKE '%org%'
      UNION ALL
      SELECT 'function ' || proname FROM pg_proc
        WHERE pronamespace = 'public'::regnamespace AND proname LIKE '%org%'
    `);
    expect(rows.map((r) => r.leftover)).toEqual([]);
  });

  it("still enforces tenant isolation under the unprivileged app role", async () => {
    // The migration recreates the SECURITY DEFINER helper every policy keys
    // on. If that recreate were wrong, RLS would fail OPEN and every team
    // would see every other team's rows — silently, since nothing errors.
    const asUser = async (userId: string, sql: string) => {
      const c = await pool.connect();
      try {
        await c.query("BEGIN");
        await c.query("SET LOCAL ROLE zeros_app");
        await c.query("SELECT set_config('app.user_id', $1, true)", [userId]);
        const r = await c.query(sql);
        await c.query("COMMIT");
        return r.rows[0];
      } finally {
        c.release();
      }
    };
    const STRANGER = "99999999-9999-9999-9999-999999999999";

    expect(await asUser(OWNER, "SELECT count(*)::int n FROM teams")).toEqual({
      n: 1,
    });
    expect(await asUser(STRANGER, "SELECT count(*)::int n FROM teams")).toEqual(
      { n: 0 },
    );
    expect(
      await asUser(STRANGER, "SELECT count(*)::int n FROM team_settings"),
    ).toEqual({ n: 0 });
    expect(
      await asUser(STRANGER, "SELECT count(*)::int n FROM audit_log"),
    ).toEqual({ n: 0 });
  });
});

firstPart(d)("0009 organization→team hierarchy preserves flat-Team data", () => {
  let pool: pg.Pool;
  const ORG = "aaaaaaaa-0000-0000-0000-000000000001";
  const OWNER = "11111111-1111-1111-1111-111111111111";
  const MEMBER = "22222222-2222-2222-2222-222222222222";
  const STRANGER = "33333333-3333-3333-3333-333333333333";
  const SQUAT = "aaaaaaaa-0000-0000-0000-000000000002";

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, max: 3 });
    await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await pool.query(`
      CREATE TABLE schema_migrations (
        name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    for (const file of LADDER.filter((name) => name < "0009")) {
      await pool.query("BEGIN");
      await pool.query(readFileSync(path.join(MIGRATIONS_DIR, file), "utf8"));
      await pool.query("INSERT INTO schema_migrations (name) VALUES ($1)", [
        file,
      ]);
      await pool.query("COMMIT");
    }

    await pool.query(
      `INSERT INTO users (id, email, display_name)
       VALUES ($1, 'owner@example.com', 'Ada'),
              ($2, 'member@example.com', NULL),
              ($3, 'stranger@example.com', 'Lin')`,
      [OWNER, MEMBER, STRANGER],
    );
    await pool.query(
      `INSERT INTO teams (id, slug, name, logo, created_by)
       VALUES ($1, 'acme', 'Acme', 'data:image/png;base64,iVBORw0KGgo=', $2),
              ($3, 'personal-33333333333333333333333333333333',
               'Legacy slug squatter', NULL, $2)`,
      [ORG, OWNER, SQUAT],
    );
    await pool.query(
      `INSERT INTO team_members (team_id, user_id, role)
       VALUES ($1, $2, 'owner'), ($1, $3, 'member')`,
      [ORG, OWNER, MEMBER],
    );
    await pool.query(
      `INSERT INTO invitations (team_id, email, token_hash, invited_by)
       VALUES ($1, 'invite@example.com', '\\x00112233'::bytea, $2)`,
      [ORG, OWNER],
    );
    await pool.query(
      `INSERT INTO team_settings (team_id, scope, doc)
       VALUES ($1, '*', '{"git":{"base_branch":"main"}}'::jsonb)`,
      [ORG],
    );
    await pool.query(
      `INSERT INTO billing_customers (team_id, stripe_customer_id)
       VALUES ($1, 'cus_123')`,
      [ORG],
    );
    await pool.query(
      `INSERT INTO billing_subscriptions (id, team_id, status, plan, seats)
       VALUES ('sub_123', $1, 'active', 'pro', 4)`,
      [ORG],
    );
    await pool.query(
      `INSERT INTO github_installations (
         github_installation_id, app_variant, team_id, account_login,
         account_type, target_type, all_repositories
       ) VALUES (9001, 'github.com', $1, 'acme', 'Organization',
                 'Organization', true)`,
      [ORG],
    );
    await pool.query(
      `INSERT INTO audit_log (team_id, actor_id, action)
       VALUES ($1, $2, 'team.created'), ($1, $2, 'subteam.created')`,
      [ORG, OWNER],
    );

    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it("promotes every flat-Team id to an organization without identity loss", async () => {
    const result = await pool.query(
      `SELECT id, slug, name, logo, created_by, is_personal,
              cloud_workspaces_allowed
       FROM organizations WHERE id = $1`,
      [ORG],
    );
    expect(result.rows[0]).toMatchObject({
      id: ORG,
      slug: "acme",
      name: "Acme",
      created_by: OWNER,
      is_personal: false,
      cloud_workspaces_allowed: true,
    });
    expect(result.rows[0].logo).toContain("data:image/png");
  });

  it("creates one default child team and mirrors organization members", async () => {
    const teams = await pool.query<{ id: string; org_id: string }>(
      `SELECT id, org_id FROM teams
       WHERE org_id = $1 AND is_default AND deleted_at IS NULL`,
      [ORG],
    );
    expect(teams.rows).toHaveLength(1);
    expect(teams.rows[0]!.id).not.toBe(ORG);
    const members = await pool.query(
      `SELECT user_id, role FROM team_members
       WHERE team_id = $1 ORDER BY user_id`,
      [teams.rows[0]!.id],
    );
    expect(members.rows).toEqual([
      { user_id: OWNER, role: "maintainer" },
      { user_id: MEMBER, role: "member" },
    ]);
  });

  it("allows a soft-deleted team slug to be recreated without reviving its identity", async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const original = await client.query<{ id: string }>(
        `UPDATE teams SET deleted_at = now()
         WHERE org_id = $1 AND is_default
         RETURNING id`,
        [ORG],
      );
      const replacement = await client.query<{ id: string }>(
        `INSERT INTO teams (org_id, slug, name, is_default, created_by)
         VALUES ($1, 'default', 'Default', true, $2)
         RETURNING id`,
        [ORG, OWNER],
      );
      expect(replacement.rows[0]!.id).not.toBe(original.rows[0]!.id);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("backfills one permanent, local-only Personal organization per user", async () => {
    const personal = await pool.query(
      `SELECT created_by, name, cloud_workspaces_allowed
       FROM organizations WHERE is_personal ORDER BY created_by`,
    );
    expect(personal.rows).toEqual([
      { created_by: OWNER, name: "Ada", cloud_workspaces_allowed: false },
      { created_by: MEMBER, name: "Personal", cloud_workspaces_allowed: false },
      { created_by: STRANGER, name: "Lin", cloud_workspaces_allowed: false },
    ]);
    const shells = await pool.query<{ n: number }>(`
      SELECT count(*)::int AS n
      FROM organizations o
      JOIN organization_members om
        ON om.org_id = o.id AND om.user_id = o.created_by AND om.role = 'owner'
      JOIN teams t ON t.org_id = o.id AND t.is_default
      JOIN team_members tm
        ON tm.team_id = t.id AND tm.user_id = o.created_by
       AND tm.role = 'maintainer'
      WHERE o.is_personal
    `);
    expect(shells.rows[0]!.n).toBe(3);
  });

  it("allocates Personal when a legacy organization already owns its preferred slug", async () => {
    const result = await pool.query<{ id: string; slug: string }>(
      `SELECT id, slug FROM organizations
       WHERE created_by = $1 AND is_personal`,
      [STRANGER],
    );
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]!.slug).toMatch(
      /^personal-33333333333333333333333333333333-[0-9a-f]{32}$/,
    );
    expect(
      await pool.query(`SELECT id FROM organizations WHERE id = $1`, [SQUAT]),
    ).toMatchObject({ rows: [{ id: SQUAT }] });
  });

  it("preserves invitation, settings, billing, and GitHub organization keys", async () => {
    expect((await pool.query(`SELECT org_id FROM invitations`)).rows).toEqual([
      { org_id: ORG },
    ]);
    expect(
      (await pool.query(`SELECT org_id, doc FROM organization_settings`))
        .rows[0],
    ).toMatchObject({ org_id: ORG, doc: { git: { base_branch: "main" } } });
    expect(
      (await pool.query(`SELECT org_id FROM billing_customers`)).rows,
    ).toEqual([{ org_id: ORG }]);
    expect(
      (await pool.query(`SELECT org_id FROM billing_subscriptions`)).rows,
    ).toEqual([{ org_id: ORG }]);
    expect(
      (await pool.query(`SELECT org_id FROM github_installations`)).rows,
    ).toEqual([{ org_id: ORG }]);
  });

  it("restores organization and team audit namespaces without merging them", async () => {
    const actions = await pool.query<{ action: string }>(
      `SELECT action FROM audit_log WHERE org_id = $1 ORDER BY action`,
      [ORG],
    );
    expect(actions.rows.map((row) => row.action)).toEqual([
      "organization.created",
      "team.created",
    ]);
  });

  it("enforces that every child-team member is already an organization member", async () => {
    const team = await pool.query<{ id: string }>(
      `SELECT id FROM teams WHERE org_id = $1 AND is_default`,
      [ORG],
    );
    await expect(
      pool.query(
        `INSERT INTO team_members (team_id, org_id, user_id, role)
         VALUES ($1, $2, $3, 'member')`,
        [team.rows[0]!.id, ORG, STRANGER],
      ),
    ).rejects.toThrow(/team_members_org_id_user_id_fkey|foreign key/i);
  });

  it("keeps RLS scoped by organization, including each user's Personal shell", async () => {
    const visible = async (userId: string) => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SET LOCAL ROLE zeros_app");
        await client.query("SELECT set_config('app.user_id', $1, true)", [
          userId,
        ]);
        const result = await client.query<{ id: string; is_personal: boolean }>(
          `SELECT id, is_personal FROM organizations ORDER BY id`,
        );
        await client.query("COMMIT");
        return result.rows;
      } finally {
        client.release();
      }
    };
    const ownerRows = await visible(OWNER);
    expect(ownerRows.some((row) => row.id === ORG)).toBe(true);
    expect(ownerRows.filter((row) => row.is_personal)).toHaveLength(1);
    const strangerRows = await visible(STRANGER);
    expect(strangerRows.some((row) => row.id === ORG)).toBe(false);
    expect(strangerRows.filter((row) => row.is_personal)).toHaveLength(1);
  });
});

firstPart(d)("0019 retires legacy provider backlog without losing audit rows", () => {
  let pool: pg.Pool;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, max: 3 });
    await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await pool.query(`
      CREATE TABLE schema_migrations (
        name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    for (const file of LADDER.filter((name) => name < "0019")) {
      await pool.query("BEGIN");
      await pool.query(readFileSync(path.join(MIGRATIONS_DIR, file), "utf8"));
      await pool.query("INSERT INTO schema_migrations (name) VALUES ($1)", [
        file,
      ]);
      await pool.query("COMMIT");
    }
    await pool.query(`
      INSERT INTO security_notification_outbox (
        destination_email, template, state, lease_owner, lease_expires_at,
        last_error_code, sent_at
      ) VALUES
        ('queued@example.com', 'sessions_revoked', 'queued', NULL, NULL,
         'zeptomail_429', NULL),
        ('sending@example.com', 'sessions_revoked', 'sending', 'old-worker',
         now() + interval '1 minute', NULL, NULL),
        ('sent@example.com', 'sessions_revoked', 'sent', NULL, NULL,
         NULL, now()),
        ('dead@example.com', 'sessions_revoked', 'dead', NULL, NULL,
         'zeptomail_400', NULL)
    `);
    const file = LADDER.find((name) => name.startsWith("0019_"))!;
    await pool.query("BEGIN");
    await pool.query(readFileSync(path.join(MIGRATIONS_DIR, file), "utf8"));
    await pool.query("INSERT INTO schema_migrations (name) VALUES ($1)", [
      file,
    ]);
    await pool.query("COMMIT");
  });

  afterAll(async () => {
    await pool.end();
  });

  it("preserves prior rows under an explicit legacy provider", async () => {
    const rows = await pool.query<{
      destination_email: string;
      state: string;
      delivery_provider: string;
      last_error_code: string | null;
      lease_owner: string | null;
    }>(`
      SELECT destination_email, state, delivery_provider, last_error_code,
             lease_owner
      FROM security_notification_outbox
      ORDER BY destination_email
    `);
    expect(rows.rows).toEqual([
      {
        destination_email: "dead@example.com",
        state: "dead",
        delivery_provider: "legacy_zeptomail",
        last_error_code: "zeptomail_400",
        lease_owner: null,
      },
      {
        destination_email: "queued@example.com",
        state: "dead",
        delivery_provider: "legacy_zeptomail",
        last_error_code: "provider_retired_zeptomail",
        lease_owner: null,
      },
      {
        destination_email: "sending@example.com",
        state: "dead",
        delivery_provider: "legacy_zeptomail",
        last_error_code: "provider_retired_zeptomail",
        lease_owner: null,
      },
      {
        destination_email: "sent@example.com",
        state: "sent",
        delivery_provider: "legacy_zeptomail",
        last_error_code: null,
        lease_owner: null,
      },
    ]);
  });

  it("defaults only newly-created notifications to Resend", async () => {
    const inserted = await pool.query<{
      delivery_provider: string;
      state: string;
    }>(`
      INSERT INTO security_notification_outbox (
        destination_email, template
      ) VALUES ('new@example.com', 'sessions_revoked')
      RETURNING delivery_provider, state
    `);
    expect(inserted.rows[0]).toEqual({
      delivery_provider: "resend",
      state: "queued",
    });
    await expect(
      pool.query(
        `UPDATE security_notification_outbox
         SET delivery_provider = 'legacy_zeptomail'
         WHERE destination_email = 'new@example.com'`,
      ),
    ).rejects.toThrow(/delivery provider is immutable/i);
  });
});
