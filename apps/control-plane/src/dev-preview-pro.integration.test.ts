import { randomUUID } from "node:crypto";
import pg from "pg";
import { expect, inject, it } from "vitest";
import { runDevPreviewPro, type ResolveDevProAuthority } from "./dev-preview-pro.js";
import { resetMigratedTestDatabase } from "./test-database.js";

const testUrl = process.env.TEST_DATABASE_URL;
const target = {
  organization: "offline-dev", database: "zeros-control-plane-alpha", branch: "zd-prodev01",
  branch_id: "branchSynthetic", migration_role_id: "roleSynthetic",
};
const fixture = { email: "zd-test-7291@zeros.build", workos_user_id: "user_SyntheticProA" };
const uuid = () => randomUUID();

it.skipIf(!testUrl)("binds the guarded Pro mutation and replay to the locked fixture and exact lease", async ({ skip }) => {
  const url = new URL(testUrl!);
  const endpoint = inject("migratedTestDatabaseEndpoint");
  if (!["postgres:", "postgresql:"].includes(url.protocol) ||
    !["", "127.0.0.1", "[::1]", "localhost"].includes(url.hostname) ||
    !/^\/(postgres|test|test_[a-z0-9_]+|[a-z0-9_]+_test)$/i.test(url.pathname) ||
    url.search || url.hash || !endpoint || !["127.0.0.1", "::1"].includes(endpoint.address))
    throw new Error("Dev Pro fixtures require a migrated disposable loopback TEST_DATABASE_URL");
  url.hostname = endpoint.address === "::1" ? "[::1]" : endpoint.address;
  url.port = String(endpoint.port);
  if (!url.username) url.username = new pg.Client().user;
  const setup = new pg.Pool({ connectionString: url.toString(), max: 2 });
  try {
    const database = (await setup.query(`SELECT current_database() AS name,
      current_setting('server_version_num')::int AS version, current_user AS principal`)).rows[0];
    expect(database.name).toBe(url.pathname.slice(1));
    if (database.version < 170000) {
      skip(true, "Dev Pro requires PostgreSQL 17 transaction_timeout");
      return;
    }
    await resetMigratedTestDatabase(setup);
    const actor = uuid(), tester = uuid(), gatewayActor = uuid();
    const expires = new Date(Date.now() + 120_000).toISOString();
    const validFrom = new Date(Date.now() - 10_000).toISOString();
    const scope = { preview_id: "prodev01", lease_generation: uuid(), actor_principal_id: gatewayActor,
      operation_id: uuid(), target, fixture };
    const authority = {
      scope, databaseUrl: url.toString(), migrationPrincipal: database.principal, operatorUserId: actor,
      validFrom, validUntil: expires,
    };
    await setup.query(`INSERT INTO users(id,email,staff_role) VALUES
       ($1,'synthetic-operator@example.test','platform_owner'),($2,$3,NULL)`, [actor, tester, fixture.email]);
    const insertIdentity = () => setup.query(`INSERT INTO user_identities
      (provider,provider_sub,user_id,email_at_link,email_verified_at) VALUES ('workos',$1,$2,$3,clock_timestamp())`,
    [fixture.workos_user_id, tester, fixture.email]);
    await insertIdentity();
    const dispatch = (change = {}, resolve: ResolveDevProAuthority = async () => authority, budget = 3800) =>
      runDevPreviewPro({ version: 2, grant: "pro", ...scope, ...change,
        deadline: new Date(Date.now() + budget).toISOString(), lease_expires_at: expires }, resolve);
    const plan = await dispatch();
    expect(plan.state).toBe("planned");
    if (plan.state !== "planned") throw Error("Fixture plan unavailable");

    await setup.query("DELETE FROM user_identities WHERE provider_sub=$1", [fixture.workos_user_id]);
    await expect(dispatch({ approval: plan.approval })).rejects.toThrow();
    await insertIdentity();
    await expect(dispatch({ approval: plan.approval })).rejects.toThrow();
    await expect(dispatch({ approval: plan.approval }, async () => undefined)).rejects.toThrow(/authority unavailable/);
    await expect(dispatch({ approval: plan.approval, fixture: { ...fixture, workos_user_id: "user_Other" } }))
      .rejects.toThrow(/authority unavailable/);
    expect((await setup.query("SELECT count(*)::int AS count FROM account_pro_entitlement_changes")).rows[0].count).toBe(0);

    const revised = await dispatch();
    expect(revised.state).toBe("planned");
    if (revised.state !== "planned") throw Error("Replacement fixture plan unavailable");
    const approved = { approval: revised.approval };
    const blocked = await setup.connect();
    try {
      await blocked.query("BEGIN");
      await blocked.query("SELECT id FROM users WHERE id=$1 FOR NO KEY UPDATE", [tester]);
      await expect(dispatch(approved, async () => authority, 400)).rejects.toThrow();
    } finally {
      await blocked.query("ROLLBACK");
      blocked.release();
    }
    expect((await setup.query("SELECT count(*)::int AS count FROM account_pro_entitlement_changes")).rows[0].count).toBe(0);
    const nextLease = uuid();
    await expect(dispatch({ ...approved, lease_generation: nextLease },
      async () => ({ ...authority, scope: { ...scope, lease_generation: nextLease } }))).rejects.toThrow();
    const nextTarget = { ...target, branch_id: "replacementBranch" };
    await expect(dispatch(approved)).resolves.toEqual({ state: "applied" });
    await expect(dispatch(approved)).resolves.toEqual({ state: "replayed" });
    await expect(dispatch({ ...approved, target: nextTarget },
      async () => ({ ...authority, scope: { ...scope, target: nextTarget } }))).rejects.toThrow();
    const output = await setup.query(`SELECT subject_user_id, actor_user_id, operation_id
      FROM account_pro_entitlement_changes`);
    expect(output.rows).toEqual([{ subject_user_id: tester, actor_user_id: actor, operation_id: scope.operation_id }]);
    expect((await setup.query("SELECT revision::int FROM account_entitlements WHERE user_id=$1", [tester])).rows)
      .toEqual([{ revision: 1 }]);
    expect((await setup.query(`SELECT count(*)::int AS count FROM security_events WHERE
      user_id=$1 AND payload->>'reason'='pro_entitlement_changed'`, [tester])).rows[0].count).toBe(1);
    await setup.query("DELETE FROM user_identities WHERE provider_sub=$1", [fixture.workos_user_id]);
    await expect(dispatch(approved)).rejects.toThrow(/identity is unavailable/);
  } finally {
    await setup.end();
  }
});
