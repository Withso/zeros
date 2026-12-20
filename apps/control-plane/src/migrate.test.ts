import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";
import type pg from "pg";

import {
  assertNoTopLevelTransactionControl,
  migrationChecksum,
  migrationFailureDiagnostic,
  MigrationOperatorError,
  renamedMigrationAliasesFor,
  runMigrations,
  runServiceBootMigrations,
} from "./migrate.js";

const MIGRATIONS_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "migrations",
);
const LADDER = readdirSync(MIGRATIONS_DIR)
  .filter((file) => /^\d{4}_.+\.sql$/.test(file))
  .sort();

const A80AC25_RENAMES = [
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

const C2B7418_RENAMES = [
  [
    "0020_cloud_workspace_setup_worker.sql",
    "0018_cloud_workspace_setup_worker.sql",
  ],
  [
    "0021_cloud_workspace_setup_authority.sql",
    "0019_cloud_workspace_setup_authority.sql",
  ],
  [
    "0022_cloud_workspace_setup_materials.sql",
    "0020_cloud_workspace_setup_materials.sql",
  ],
  [
    "0023_cloud_workspace_generation_transitions.sql",
    "0021_cloud_workspace_generation_transitions.sql",
  ],
  [
    "0024_cloud_workspace_client_access.sql",
    "0022_cloud_workspace_client_access.sql",
  ],
  [
    "0025_cloud_workspace_engine_authority.sql",
    "0023_cloud_workspace_engine_authority.sql",
  ],
  [
    "0026_cloud_workspace_identity_and_entitlements.sql",
    "0024_cloud_workspace_identity_and_entitlements.sql",
  ],
  [
    "0027_cloud_workspace_settings_providers_and_replicas.sql",
    "0025_cloud_workspace_settings_providers_and_replicas.sql",
  ],
  [
    "0028_cloud_workspace_durable_record.sql",
    "0026_cloud_workspace_durable_record.sql",
  ],
  [
    "0029_cloud_workspace_production_operations.sql",
    "0027_cloud_workspace_production_operations.sql",
  ],
  [
    "0030_cloud_workspace_recovery_and_replica_authority.sql",
    "0028_cloud_workspace_recovery_and_replica_authority.sql",
  ],
  [
    "0031_cloud_workspace_checkpoint_entries.sql",
    "0029_cloud_workspace_checkpoint_entries.sql",
  ],
  [
    "0032_cloud_workspace_forks_and_replica_delivery.sql",
    "0030_cloud_workspace_forks_and_replica_delivery.sql",
  ],
  [
    "0033_cloud_workspace_device_replica_protocol.sql",
    "0031_cloud_workspace_device_replica_protocol.sql",
  ],
  [
    "0034_cloud_workspace_replica_receipt_idempotency.sql",
    "0032_cloud_workspace_replica_receipt_idempotency.sql",
  ],
  [
    "0035_cloud_workspace_device_and_replica_commands.sql",
    "0033_cloud_workspace_device_and_replica_commands.sql",
  ],
  [
    "0036_cloud_workspace_object_size_contract.sql",
    "0034_cloud_workspace_object_size_contract.sql",
  ],
  [
    "0037_cloud_workspace_retention_and_deletion.sql",
    "0035_cloud_workspace_retention_and_deletion.sql",
  ],
  [
    "0038_cloud_workspace_fork_copy_integrity.sql",
    "0036_cloud_workspace_fork_copy_integrity.sql",
  ],
  [
    "0039_cloud_workspace_engine_connection_authority.sql",
    "0037_cloud_workspace_engine_connection_authority.sql",
  ],
  [
    "0040_cloud_workspace_port_forward_authority.sql",
    "0038_cloud_workspace_port_forward_authority.sql",
  ],
  [
    "0041_cloud_workspace_provider_connection_authority.sql",
    "0039_cloud_workspace_provider_connection_authority.sql",
  ],
  [
    "0042_cloud_workspace_secret_authority.sql",
    "0040_cloud_workspace_secret_authority.sql",
  ],
  [
    "0043_cloud_workspace_profile_default_authority.sql",
    "0041_cloud_workspace_profile_default_authority.sql",
  ],
  [
    "0044_cloud_workspace_managed_policy_authority.sql",
    "0042_cloud_workspace_managed_policy_authority.sql",
  ],
  [
    "0045_cloud_workspace_execution_projection.sql",
    "0043_cloud_workspace_execution_projection.sql",
  ],
  [
    "0046_cloud_workspace_paid_authority_checks.sql",
    "0044_cloud_workspace_paid_authority_checks.sql",
  ],
  [
    "0047_cloud_workspace_provider_version_authority.sql",
    "0045_cloud_workspace_provider_version_authority.sql",
  ],
  [
    "0048_cloud_workspace_fork_deadlines.sql",
    "0046_cloud_workspace_fork_deadlines.sql",
  ],
  [
    "0049_cloud_workspace_replica_command_responses.sql",
    "0047_cloud_workspace_replica_command_responses.sql",
  ],
  [
    "0050_cloud_workspace_path_hierarchy.sql",
    "0048_cloud_workspace_path_hierarchy.sql",
  ],
  [
    "0051_cloud_workspace_fork_identity.sql",
    "0049_cloud_workspace_fork_identity.sql",
  ],
  [
    "0052_cloud_workspace_canonical_path_order.sql",
    "0050_cloud_workspace_canonical_path_order.sql",
  ],
] as const;

describe("migration SQL transaction guard", () => {
  it.each([
    "BEGIN; SELECT 1;",
    "START TRANSACTION; SELECT 1;",
    "SELECT 1; COMMIT WORK;",
    "SELECT 1; ROLLBACK;",
    "SAVEPOINT before_change; SELECT 1;",
    "PREPARE TRANSACTION 'migration';",
  ])("rejects top-level transaction control in %s", (sql) => {
    expect(() =>
      assertNoTopLevelTransactionControl("0001_example.sql", sql),
    ).toThrow(/0001_example\.sql.*top-level transaction control/i);
  });

  it("ignores transaction words in comments, strings, and dollar-quoted bodies", () => {
    const sql = `
-- BEGIN; COMMIT;
CREATE TABLE example (value text DEFAULT 'ROLLBACK;');
/* START TRANSACTION; */
CREATE FUNCTION example_trigger() RETURNS trigger
LANGUAGE plpgsql AS $function$
BEGIN
  NEW.value := 'COMMIT;';
  RETURN NEW;
END
$function$;
`;

    expect(() =>
      assertNoTopLevelTransactionControl("0001_example.sql", sql),
    ).not.toThrow();
  });

  it.each([
    "SELECT '\\'; COMMIT;",
    'CREATE TABLE "quoted\\" (id integer); COMMIT;',
  ])(
    "does not let a backslash hide top-level transaction control in %s",
    (sql) => {
      expect(() =>
        assertNoTopLevelTransactionControl("0001_example.sql", sql),
      ).toThrow(/0001_example\.sql.*top-level transaction control COMMIT/i);
    },
  );

  it("keeps backslash escapes scoped to PostgreSQL escape strings", () => {
    expect(() =>
      assertNoTopLevelTransactionControl(
        "0001_example.sql",
        String.raw`SELECT E'escaped\' COMMIT'; SELECT 1;`,
      ),
    ).not.toThrow();
  });
});

describe("historical migration filename compatibility", () => {
  it("uses the explicit a80ac25 0013-0018 mapping", () => {
    for (const [current, historical] of A80AC25_RENAMES) {
      expect(renamedMigrationAliasesFor(current)).toContain(historical);
    }
  });

  it("uses the explicit c2b7418 0018-0050 mapping", () => {
    for (const [current, historical] of C2B7418_RENAMES) {
      expect(renamedMigrationAliasesFor(current)).toContain(historical);
    }
  });

  it("does not infer aliases for later similarly named migrations", () => {
    expect(
      renamedMigrationAliasesFor(
        "0053_cloud_workspace_personal_organization_invariant.sql",
      ),
    ).toEqual([]);
    expect(
      renamedMigrationAliasesFor("0999_cloud_workspace_future.sql"),
    ).toEqual([]);
  });
});

describe("the 0281 collision between #1478 and #1492", () => {
  // Both PRs took 0281 on main; repository behavior moved to 0282. A database that applied it as 0281 records 0282
  // from that row instead of running CREATE TABLE again.
  it("maps 0282 repository behavior to its released 0281 name", () => {
    expect(renamedMigrationAliasesFor("0282_cloud_repository_behavior.sql")).toEqual(["0281_cloud_repository_behavior.sql"]);
  });

  it("keeps the dev chat write migration at 0281 with no alias", () => {
    expect(renamedMigrationAliasesFor("0281_dev_chat_write_observations.sql")).toEqual([]);
  });
});

describe("the 0302 collision between #1811 and #1810", () => {
  // Both PRs took 0302 on main; execution due hints moved to 0304 (0303 was already taken). A database that applied
  // them as 0302 records 0304 from that row instead of running them again.
  it("maps 0304 execution due hints to their released 0302 name", () => {
    expect(renamedMigrationAliasesFor("0304_cloud_v2_execution_due_hints.sql")).toEqual(["0302_cloud_v2_execution_due_hints.sql"]);
  });

  it("keeps the control-plane leases migration at 0302 with no alias", () => {
    expect(renamedMigrationAliasesFor("0302_cloud_control_plane_leases.sql")).toEqual([]);
  });
});

describe("a patch release's revocation fix (0255 there, 0270 here)", () => {
  // A patch on the 0.1.30 line carries the revocation fix as 0255_cloud_v2_security_revoke_tokens.sql (its next number);
  // main carries the same function as 0270. A database that took the patch must boot on main, apply main's own 0255 to
  // 0269 after it, and record 0270 as applied without running it again.
  const PATCH = "0255_cloud_v2_security_revoke_tokens.sql", MAIN = "0270_cloud_v2_security_revoke_tokens.sql";
  const patchedLedger = () => {
    const released = LADDER.filter(name => Number(name.slice(0, 4)) <= 254);
    const { pool, calls } = poolWithAppliedMigrations(released);
    // The patched ledger row: its file is not here, only its alias.
    const client = (pool as unknown as { connect(): Promise<{ query: ReturnType<typeof vi.fn> }> });
    return { pool, calls, client, released };
  };

  it("maps main's 0270 to the patch's 0255", () => {
    expect(renamedMigrationAliasesFor(MAIN)).toEqual([PATCH]);
  });

  it("boots on a ledger holding the patch, applies main's 0255 to 0269 in order, and records 0270 without running it", async () => {
    const { pool, calls, client } = patchedLedger();
    const connected = await client.connect();
    const answer = connected.query.getMockImplementation()!;
    connected.query.mockImplementation(async (query: string | { text: string }, values?: unknown[]) => {
      const text = typeof query === "string" ? query : query.text;
      const result = await answer(query, values);
      if (/SELECT\s+name,\s*checksum\s+FROM\s+schema_migrations/i.test(text))
        return { rows: [...result.rows, { name: PATCH, checksum: "sha256:" + "0".repeat(64) }], rowCount: result.rowCount + 1 };
      if (/AS phase_supported/.test(text)) return { rows: [{ phase_supported: true }], rowCount: 1 };
      return result;
    });
    await runMigrations(pool, { env: {} });
    const recorded = calls.filter(({ text }) => /INSERT\s+INTO\s+schema_migrations/i.test(text)).map(({ values }) => values[0]);
    // main's own 0255 onwards in order: 0270 from the patch's row, every later migration applied as usual.
    expect(recorded).toEqual(LADDER.filter(name => Number(name.slice(0, 4)) >= 255));
    expect(recorded.indexOf(MAIN)).toBe(recorded.indexOf("0269_cloud_v2_archive_guard.sql") + 1);
    // 0270 is recorded from the patch's row (the alias), and its body never runs here.
    const aliasRow = calls.find(({ text, values }) => /INSERT\s+INTO\s+schema_migrations/i.test(text) && values[0] === MAIN)!;
    expect(aliasRow.values[2]).toBe(PATCH);
    const body = readFileSync(path.join(MIGRATIONS_DIR, MAIN), "utf8");
    expect(calls.some(({ text }) => text.includes(body.slice(body.indexOf("CREATE OR REPLACE FUNCTION"))))).toBe(false);
    // Nothing main applies around the patch (its own 0255 to 0269) replaces the fixed function or the token trigger it
    // works around. Later migrations run on every database, patched or not, after the fix.
    const around = new Set(LADDER.filter(name => Number(name.slice(0, 4)) >= 255 && Number(name.slice(0, 4)) < 270)
      .map(name => readFileSync(path.join(MIGRATIONS_DIR, name), "utf8")));
    const applied = calls.filter(({ text }) => around.has(text)).map(({ text }) => text);
    expect(applied).toHaveLength(around.size);
    expect(applied.join("\n")).not.toMatch(/revoke_cloud_v2_security_access|fence_cloud_api_tokens|cloud_api_token_lifetime/);
  });

  it("keeps the fix in every later replacement of the function: only its notification payloads may change", () => {
    // A later file may mention the function once, and only as its full definition: an ALTER, a second definition or a
    // change to its trigger (cloud_v2_security_access, a substring of the function's name) is a second mention. A payload ends at its own call's `);`, so a suffix such as
    // `WHERE false` changes the comparison.
    const DEFINITION = /create\s+or\s+replace\s+function\s+(?:public\.)?revoke_cloud_v2_security_access\s*\(\)[\s\S]*?\n\$\$;/i;
    const definition = (sql: string) => {
      const mentions = [...sql.matchAll(/cloud_v2_security_access/gi)], match = DEFINITION.exec(sql);
      expect(mentions).toHaveLength(1);
      expect(match).not.toBeNull();
      expect(mentions[0]!.index).toBeGreaterThanOrEqual(match!.index);
      expect(mentions[0]!.index).toBeLessThan(match!.index + match![0].length);
      return match![0].replace(/PERFORM pg_notify\('zeros_security_event', [^;]*?\);/g, "PERFORM pg_notify('zeros_security_event', <payload>);");
    };
    const fixed = definition(readFileSync(path.join(MIGRATIONS_DIR, MAIN), "utf8"));
    expect(fixed).toContain("UPDATE public.cloud_v2_tokens");
    expect(fixed.match(/<payload>/g)).toHaveLength(2);
    const later = LADDER.filter(name => Number(name.slice(0, 4)) > 270)
      .map(name => readFileSync(path.join(MIGRATIONS_DIR, name), "utf8"))
      .filter(sql => /cloud_v2_security_access/i.test(sql));
    expect(later.length).toBeGreaterThan(0);
    for (const sql of later) expect(definition(sql)).toBe(fixed);
  });
});

describe("migration checksums", () => {
  it("uses a stable, algorithm-qualified digest of exact file content", () => {
    expect(migrationChecksum("SELECT 1;\n")).toBe(
      "sha256:b4e0497804e46e0a0b0b8c31975b062152d551bac49c3c2e80932567b4085dcd",
    );
    expect(migrationChecksum("SELECT 1;")).not.toBe(
      migrationChecksum("SELECT 1;\n"),
    );
  });
});

describe("migration runner connection boundary", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ["180006", "180006", "accepted"],
    ["160000", "160000", "accepted"],
    ["150010", "150010", "refused"],
    [null, "unknown", "refused"],
    ["private-version-detail\n180006", "unknown", "refused"],
    ["1.8e5", "unknown", "refused"],
    ["9007199254740992", "unknown", "refused"],
  ])("records only the safe measured PostgreSQL version (%s)", async (version, measured, result) => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { pool, calls } = poolWithAppliedMigrations(LADDER, version);
    const failure = await runMigrations(pool).catch((error: unknown) => error);
    expect(log).toHaveBeenCalledWith(`[migrate] server_version_num=${measured} minimum=160000 ${result}`);
    expect(JSON.stringify(log.mock.calls)).not.toContain("private-version-detail");
    if (result === "refused") {
      expect(failure).toBeInstanceOf(Error);
      expect(calls.map(call => call.text)).toEqual(["SHOW server_version_num"]);
    }
  });

  it("records an unknown version without echoing a failed SHOW diagnostic", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { pool, calls } = poolWithAppliedMigrations(LADDER);
    const client = await pool.connect();
    vi.mocked(client.query).mockRejectedValueOnce(new Error("private-driver-detail"));
    const failure = await runMigrations(pool).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(log).toHaveBeenCalledWith("[migrate] server_version_num=unknown minimum=160000 refused");
    expect(JSON.stringify(log.mock.calls)).not.toContain("private-driver-detail");
    expect(calls).toEqual([]);
    expect(client.release).toHaveBeenCalledWith(true);
  });

  it("reports the exact guard measurement before schema work through a release recorder", async () => {
    const { pool, calls } = poolWithAppliedMigrations(LADDER);
    const record = vi.fn((version: number | null) => {
      expect(version).toBe(180006);
      expect(calls.map(call => call.text)).toEqual(["SHOW server_version_num"]);
    });
    await runMigrations(pool, { onServerVersion: record });
    expect(record).toHaveBeenCalledOnce();
  });

  it.each(["150010", "not-a-version", null])("rejects an unsupported PostgreSQL version before migration work (%s)", async version => {
    const { pool, calls } = poolWithAppliedMigrations(LADDER, version);
    const client = await pool.connect();
    const error = await runMigrations(pool).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(Error);
    expect(migrationFailureDiagnostic(error)).toContain("PostgreSQL 16 or newer");
    expect(calls.map(call => call.text)).toEqual(["SHOW server_version_num"]);
    expect(client.release).toHaveBeenCalledWith(true);
  });

  it.each(["160000", "160011", "180006"])("accepts PostgreSQL version %s before migration work", async version => {
    const { pool, calls } = poolWithAppliedMigrations(LADDER, version);
    await expect(runMigrations(pool)).resolves.toEqual([]);
    expect(calls[0]?.text).toBe("SHOW server_version_num");
  });

  it("rejects a pre-16 service-boot migrator before it touches the schema", async () => {
    const { pool, calls } = poolWithAppliedMigrations(LADDER, "150010");
    await expect(runServiceBootMigrations(pool, { cloudWorkspacesEnabled: true })).rejects.toThrow("PostgreSQL 16 or newer");
    expect(calls.map(call => call.text)).toEqual(["SHOW server_version_num"]);
  });

  it("reports safe driver codes without logging driver messages or objects", () => {
    const secret = "private-database-row-or-url";
    const driverError = Object.assign(new Error(secret), { code: "23514", detail: secret });
    expect(migrationFailureDiagnostic(driverError)).toContain("SQLSTATE 23514");
    expect(migrationFailureDiagnostic(driverError)).not.toContain(secret);
    expect(migrationFailureDiagnostic({ code: secret, detail: secret })).not.toContain(secret);
    expect(migrationFailureDiagnostic(new Error(secret))).not.toContain(secret);
  });
  // 2026-11-30: a Zeros Dev preview's migrator crashed with only the generic
  // line, which could not tell DNS, TLS, timeout and configuration apart.
  it.each([
    [Object.assign(new Error("getaddrinfo ENOTFOUND host.example"), { code: "ENOTFOUND" }), "code ENOTFOUND"],
    [Object.assign(new Error("write EPIPE"), { code: "EPIPE" }), "code EPIPE"],
    [Object.assign(new Error("self-signed certificate in certificate chain"), { code: "SELF_SIGNED_CERT_IN_CHAIN" }), "code SELF_SIGNED_CERT_IN_CHAIN"],
    [Object.assign(new Error("Hostname/IP does not match"), { code: "ERR_TLS_CERT_ALTNAME_INVALID" }), "code ERR_TLS_CERT_ALTNAME_INVALID"],
    [new Error("Connection terminated due to connection timeout"), "connection timeout"],
    [new Error("Connection terminated unexpectedly"), "connection closed"],
    [new Error("The server does not support SSL connections"), "server refused TLS"],
    [new Error("Invalid environment: DATABASE_URL must include a PlanetScale role and branch identifier"), "Invalid environment: DATABASE_URL"],
    [new Error("Invalid Zeros Dev preview environment; expected the exact preview contract"), "invalid preview contract"],
  ])("names a safe failure class for %s", (error, reason) => {
    expect(migrationFailureDiagnostic(error)).toBe(
      `Migration failed (${reason}). Check database connectivity and the migration configuration.`);
  });

  it("never reports codes or environment text that could carry a value", () => {
    const secret = "pscale_pw_SECRETVALUE";
    for (const error of [
      Object.assign(new Error(secret), { code: secret }),
      Object.assign(new Error(secret), { code: "SECRETVALUE" }),
      new Error(`Invalid environment: ${secret} is wrong`),
      new Error(`Invalid environment: DATABASE_URL ${secret}`),
    ]) {
      expect(migrationFailureDiagnostic(error)).not.toContain("SECRET");
      expect(migrationFailureDiagnostic(error)).toMatch(/^Migration failed(?: \((?:Invalid environment: DATABASE_URL)\))?\. Check/);
    }
  });

  it("names the concurrent prebuild, as fixed text, when the position index migration refuses to build it", async () => {
    const file = LADDER.find(name => name.endsWith("_cloud_v2_message_positions.sql"))!;
    const sentinel = "private-row-content-from-database";
    const fail = async (target: string, code: string) => {
      const { pool } = poolWithAppliedMigrations(LADDER.filter(name => name < target));
      const client = await pool.connect();
      const query = vi.mocked(client.query).getMockImplementation()!;
      const source = readFileSync(path.join(MIGRATIONS_DIR, target), "utf8");
      vi.spyOn(client, "query").mockImplementation(((sql: string, values?: unknown[]) => {
        if (sql === source) return Promise.reject(Object.assign(new Error(sentinel), { code, detail: sentinel, hint: sentinel }));
        return query(sql, values);
      }) as typeof client.query);
      return runMigrations(pool).then(() => { throw new Error("Expected migration failure"); }, (error: unknown) => error as Error);
    };
    const refused = await fail(file, "55000");
    expect(refused).toBeInstanceOf(MigrationOperatorError);
    expect(migrationFailureDiagnostic(refused)).toBe(refused.message);
    expect(refused.message).toBe(`Migration ${file} failed (SQLSTATE 55000). cloud_v2_messages is too large to index inside a migration, `
      + "or cloud_v2_messages_position is invalid or defined differently. Build it first without blocking writes, dropping a different "
      + "or invalid one with DROP INDEX CONCURRENTLY cloud_v2_messages_position: CREATE INDEX CONCURRENTLY IF NOT EXISTS "
      + "cloud_v2_messages_position ON cloud_v2_messages (workspace_id, chat_id, ord, msg_id); then run the migration again.");
    // Running out of time or being cancelled, usually behind another transaction's lock, has its own instruction.
    const contended = await fail(file, "55P03");
    expect(contended).toBeInstanceOf(MigrationOperatorError);
    expect(contended.message).toBe(`Migration ${file} failed (SQLSTATE 55P03). cloud_v2_messages_position was not checked and built `
      + "within 4 s, or was cancelled, most likely while waiting for another transaction's lock on cloud_v2_messages. Find and end "
      + "long-running transactions on that table (pg_stat_activity, pg_locks), then run the migration again. Only if it still runs "
      + "out of time on a large table, build the index first: CREATE INDEX CONCURRENTLY IF NOT EXISTS cloud_v2_messages_position ON "
      + "cloud_v2_messages (workspace_id, chat_id, ord, msg_id).");
    // Only that file's refusals carry one: another failure of the file, an inherited property name, or the same state from
    // another file stays bare.
    for (const [target, code] of [[file, "57014"], [file, "constructor"], [file, "toString"], [LADDER[0]!, "55000"], [LADDER[0]!, "55P03"]] as const) {
      const other = await fail(target, code);
      expect(other).not.toBeInstanceOf(MigrationOperatorError);
      expect(other.message).toBe(`Migration ${target} failed${/^[0-9A-Z]{5}$/.test(code) ? ` (SQLSTATE ${code})` : ""}.`);
    }
  });

  it("does not place driver data in a migration failure message", async () => {
    const { pool } = poolWithAppliedMigrations([]);
    const client = await pool.connect();
    const query = vi.mocked(client.query).getMockImplementation()!;
    const source = readFileSync(path.join(MIGRATIONS_DIR, LADDER[0]!), "utf8");
    const sentinel = "private-row-content-from-database";
    vi.spyOn(client, "query").mockImplementation(((sql: string, values?: unknown[]) => {
      if (sql === source) return Promise.reject(Object.assign(new Error(sentinel), { code: "23514", detail: sentinel }));
      return query(sql, values);
    }) as typeof client.query);
    try {
      await runMigrations(pool);
      throw new Error("Expected migration failure");
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain(`Migration ${LADDER[0]} failed`);
      expect((error as Error).message).not.toContain(sentinel);
    }
  });

  it("uses one client, disables its request timeout, and holds the stable lock", async () => {
    const calls: Array<{ text: string; values: readonly unknown[] }> = [];
    const ledger = LADDER.map((name) => ({
      name,
      checksum: migrationChecksum(
        readFileSync(path.join(MIGRATIONS_DIR, name), "utf8"),
      ),
    }));
    const release = vi.fn();
    const client = {
      query: vi.fn(
        async (
          query: string | { text: string; values?: unknown[] },
          values?: unknown[],
        ) => {
          const text = typeof query === "string" ? query : query.text;
          const parameters =
            values ?? (typeof query === "string" ? [] : (query.values ?? []));
          calls.push({ text, values: parameters });
          if (text === "SHOW server_version_num") {
            return { rows: [{ server_version_num: "180006" }], rowCount: 1 };
          }
          if (/SHOW\s+statement_timeout/i.test(text)) {
            return { rows: [{ statement_timeout: "30s" }], rowCount: 1 };
          }
          if (
            /SELECT\s+name,\s*checksum\s+FROM\s+schema_migrations/i.test(text)
          ) {
            return { rows: ledger, rowCount: ledger.length };
          }
          return { rows: [], rowCount: 0 };
        },
      ),
      release,
    };
    const poolQuery = vi.fn(() => {
      throw new Error("migration escaped its dedicated client");
    });
    const pool = {
      connect: vi.fn(async () => client),
      query: poolQuery,
    } as unknown as pg.Pool;

    await expect(runMigrations(pool)).resolves.toEqual([]);
    expect(poolQuery).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();

    const timeoutDisabledAt = calls.findIndex(({ text }) =>
      /SET\s+statement_timeout\s*=\s*0/i.test(text),
    );
    const lockedAt = calls.findIndex(({ text }) =>
      /pg_advisory_lock/i.test(text),
    );
    const unlockedAt = calls.findIndex(({ text }) =>
      /pg_advisory_unlock/i.test(text),
    );
    const timeoutRestoredAt = calls.findIndex(({ text }) =>
      /set_config\('statement_timeout'/i.test(text),
    );

    expect(timeoutDisabledAt).toBeGreaterThanOrEqual(0);
    expect(lockedAt).toBeGreaterThan(timeoutDisabledAt);
    expect(calls[lockedAt]?.values).toEqual([1514492495, 1296648018]);
    expect(unlockedAt).toBeGreaterThan(lockedAt);
    expect(timeoutRestoredAt).toBeGreaterThan(unlockedAt);
  });
});

function poolWithAppliedMigrations(appliedNames: readonly string[], serverVersion: string | null = "180006"): {
  pool: pg.Pool;
  calls: Array<{ text: string; values: readonly unknown[] }>;
} {
  const calls: Array<{ text: string; values: readonly unknown[] }> = [];
  const ledger = appliedNames.map((name) => ({
    name,
    checksum: migrationChecksum(
      readFileSync(path.join(MIGRATIONS_DIR, name), "utf8"),
    ),
  }));
  const client = {
    query: vi.fn(
      async (
        query: string | { text: string; values?: unknown[] },
        values?: unknown[],
      ) => {
        const text = typeof query === "string" ? query : query.text;
        const parameters =
          values ?? (typeof query === "string" ? [] : (query.values ?? []));
        calls.push({ text, values: parameters });
        if (text === "SHOW server_version_num") {
          return { rows: [{ server_version_num: serverVersion }], rowCount: 1 };
        }
        if (/SHOW\s+statement_timeout/i.test(text)) {
          return { rows: [{ statement_timeout: "30s" }], rowCount: 1 };
        }
        if (
          /SELECT\s+name,\s*checksum\s+FROM\s+schema_migrations/i.test(text)
        ) {
          return { rows: ledger, rowCount: ledger.length };
        }
        return { rows: [], rowCount: 0 };
      },
    ),
    release: vi.fn(),
  };
  return {
    calls,
    pool: {
      connect: vi.fn(async () => client),
      query: vi.fn(() => {
        throw new Error("migration escaped its dedicated client");
      }),
    } as unknown as pg.Pool,
  };
}

describe("automatic service-boot migration policy", () => {
  const controlledBoundary = "0025_cloud_workspace_engine_authority.sql";
  const objectFenceBoundary = "0060_cloud_workspace_pending_blob_deletions.sql";
  const providerErasureBoundary = "0061_workos_provider_erasure_fences.sql";
  const throughBeforeBoundary = LADDER.slice(
    0,
    LADDER.indexOf(controlledBoundary),
  );
  const throughBeforeObjectFence = LADDER.slice(
    0,
    LADDER.indexOf(objectFenceBoundary),
  );
  const productionWithoutApproval = { NODE_ENV: "production" };

  it("requires an explicit rollout when compute funding precedes the security cursor migration",async()=>{
    const boundary='0073_cloud_workspace_compute_leases.sql';
    const before=LADDER.slice(0,LADDER.indexOf(boundary));
    await expect(runServiceBootMigrations(poolWithAppliedMigrations(before).pool,{cloudWorkspacesEnabled:false,env:productionWithoutApproval})).rejects.toThrow(/0075_security_event_commit_order.*not covered/i);
    await expect(runServiceBootMigrations(poolWithAppliedMigrations(before).pool,{cloudWorkspacesEnabled:true,env:{...productionWithoutApproval,CONTROL_PLANE_MIGRATION_APPROVALS:boundary}})).rejects.toThrow(/0073.*not approved/i);
  });

  it("never defers the unapproved 0009 core-schema boundary", async () => {
    const coreBoundary = "0009_organization_team_hierarchy.sql";
    const { pool } = poolWithAppliedMigrations(
      LADDER.slice(0, LADDER.indexOf(coreBoundary)),
    );

    await expect(
      runServiceBootMigrations(pool, {
        cloudWorkspacesEnabled: false,
        env: productionWithoutApproval,
      }),
    ).rejects.toThrow(/0009_organization_team_hierarchy\.sql.*not approved/i);
  });

  it("requires the security cursor migration after stops at the unapproved boundary when cloud runtime is disabled", async () => {
    const { pool, calls } = poolWithAppliedMigrations(throughBeforeBoundary);

    await expect(
      runServiceBootMigrations(pool, {
        cloudWorkspacesEnabled: false,
        env: productionWithoutApproval,
      }),
    ).rejects.toThrow(/0075_security_event_commit_order.*not covered/i);

    const recordedNames = calls
      .filter(({ text }) => /INSERT\s+INTO\s+schema_migrations/i.test(text))
      .flatMap(({ values }) => values)
      .filter((value): value is string => typeof value === "string");
    expect(recordedNames).not.toContain(controlledBoundary);
    expect(recordedNames).not.toContain(
      "0026_cloud_workspace_identity_and_entitlements.sql",
    );
  });

  it("requires the security cursor migration after ignores a leaked 0025 approval at service boot and still leaves it pending", async () => {
    const { pool, calls } = poolWithAppliedMigrations(throughBeforeBoundary);

    await expect(
      runServiceBootMigrations(pool, {
        cloudWorkspacesEnabled: false,
        env: {
          NODE_ENV: "production",
          CONTROL_PLANE_MIGRATION_APPROVALS: controlledBoundary,
        },
      }),
    ).rejects.toThrow(/0075_security_event_commit_order.*not covered/i);

    const recordedNames = calls
      .filter(({ text }) => /INSERT\s+INTO\s+schema_migrations/i.test(text))
      .map(({ values }) => values[0]);
    expect(recordedNames).not.toContain(controlledBoundary);
    expect(recordedNames).not.toContain(
      "0026_cloud_workspace_identity_and_entitlements.sql",
    );
  });

  it("applies only the safe prefix before refusing a pending core-security migration", async () => {
    const cloudStart = LADDER.indexOf("0020_cloud_workspace_setup_worker.sql");
    const { pool, calls } = poolWithAppliedMigrations(
      LADDER.slice(0, cloudStart),
    );

    await expect(runServiceBootMigrations(pool, {
      cloudWorkspacesEnabled: false,
      env: productionWithoutApproval,
    })).rejects.toThrow(/0075_security_event_commit_order.*not covered/i);
    const recordedNames = calls
      .filter(({ text }) => /INSERT\s+INTO\s+schema_migrations/i.test(text))
      .map(({ values }) => values[0]);
    expect(recordedNames).toContain("0024_cloud_workspace_client_access.sql");
    expect(recordedNames).not.toContain(controlledBoundary);
    expect(recordedNames).not.toContain(
      "0026_cloud_workspace_identity_and_entitlements.sql",
    );
  });

  it("fails closed at the same boundary when cloud runtime is enabled", async () => {
    const { pool } = poolWithAppliedMigrations(throughBeforeBoundary);

    await expect(
      runServiceBootMigrations(pool, {
        cloudWorkspacesEnabled: true,
        env: productionWithoutApproval,
      }),
    ).rejects.toThrow(
      /0025_cloud_workspace_engine_authority\.sql.*not approved/i,
    );
  });

  it("requires the security cursor migration after stops before 0060 from a 0059 ledger even when older cloud state exists", async () => {
    const { pool, calls } = poolWithAppliedMigrations(throughBeforeObjectFence);

    await expect(
      runServiceBootMigrations(pool, {
        cloudWorkspacesEnabled: false,
        env: productionWithoutApproval,
      }),
    ).rejects.toThrow(/0075_security_event_commit_order.*not covered/i);

    expect(
      calls.some(({ text }) =>
        /SELECT\s+'cloud_workspace_quotas'\s+AS\s+relation/i.test(text),
      ),
    ).toBe(false);
    const recordedNames = calls
      .filter(({ text }) => /INSERT\s+INTO\s+schema_migrations/i.test(text))
      .map(({ values }) => values[0]);
    expect(recordedNames).not.toContain(objectFenceBoundary);
  });

  it("requires the security cursor migration after ignores a leaked 0060 approval at service boot", async () => {
    const { pool, calls } = poolWithAppliedMigrations(throughBeforeObjectFence);

    await expect(
      runServiceBootMigrations(pool, {
        cloudWorkspacesEnabled: false,
        env: {
          NODE_ENV: "production",
          CONTROL_PLANE_MIGRATION_APPROVALS: objectFenceBoundary,
        },
      }),
    ).rejects.toThrow(/0075_security_event_commit_order.*not covered/i);

    const recordedNames = calls
      .filter(({ text }) => /INSERT\s+INTO\s+schema_migrations/i.test(text))
      .map(({ values }) => values[0]);
    expect(recordedNames).not.toContain(objectFenceBoundary);
  });

  it("requires the security cursor migration after pauses the deletion lifecycle before 0061 while known WorkOS auth can continue", async () => {
    const beforeProviderErasure = LADDER.slice(
      0,
      LADDER.indexOf(providerErasureBoundary),
    );
    const { pool, calls } = poolWithAppliedMigrations(beforeProviderErasure);

    await expect(
      runServiceBootMigrations(pool, {
        cloudWorkspacesEnabled: false,
        env: productionWithoutApproval,
      }),
    ).rejects.toThrow(/0075_security_event_commit_order.*not covered/i);
    const recordedNames = calls
      .filter(({ text }) => /INSERT\s+INTO\s+schema_migrations/i.test(text))
      .map(({ values }) => values[0]);
    expect(recordedNames).not.toContain(providerErasureBoundary);
  });

  it("fails closed at 0060 when cloud runtime is enabled", async () => {
    const { pool } = poolWithAppliedMigrations(throughBeforeObjectFence);

    await expect(
      runServiceBootMigrations(pool, {
        cloudWorkspacesEnabled: true,
        env: productionWithoutApproval,
      }),
    ).rejects.toThrow(
      /0060_cloud_workspace_pending_blob_deletions\.sql.*not approved/i,
    );
  });

  it("requires the exact 0060 approval in strict mode from a 0059 ledger", async () => {
    const { pool } = poolWithAppliedMigrations(throughBeforeObjectFence);

    await expect(
      runMigrations(pool, { env: productionWithoutApproval }),
    ).rejects.toThrow(
      /0060_cloud_workspace_pending_blob_deletions\.sql.*not approved/i,
    );
  });

  it("keeps explicit migration strict and never skips the boundary", async () => {
    const { pool } = poolWithAppliedMigrations(throughBeforeBoundary);

    await expect(
      runMigrations(pool, { env: productionWithoutApproval }),
    ).rejects.toThrow(
      /0025_cloud_workspace_engine_authority\.sql.*not approved/i,
    );
  });

  it("rejects a ledger with a later migration recorded across a gap", async () => {
    const later = "0026_cloud_workspace_identity_and_entitlements.sql";
    const { pool } = poolWithAppliedMigrations([
      ...throughBeforeBoundary,
      later,
    ]);

    await expect(
      runServiceBootMigrations(pool, {
        cloudWorkspacesEnabled: false,
        env: productionWithoutApproval,
      }),
    ).rejects.toThrow(
      /migration ledger is out of order.*0026_cloud_workspace_identity_and_entitlements\.sql.*0025_cloud_workspace_engine_authority\.sql/i,
    );
  });
});

it('preflights every pending controlled approval before applying the strict migration prefix',async()=>{
  // Locate by number so a filename typo cannot silently select the full ladder.
  const prefix=LADDER.filter(name=>Number(name.slice(0,4))<=62);
  expect(prefix.length).toBe(62);
  const {pool,calls}=poolWithAppliedMigrations(prefix);
  await expect(runMigrations(pool,{env:{NODE_ENV:'production',CONTROL_PLANE_MIGRATION_APPROVALS:'0073_cloud_workspace_compute_leases.sql'}})).rejects.toThrow(/0075.*not approved/);
  expect(calls.filter(({text})=>/INSERT\s+INTO\s+schema_migrations/i.test(text))).toEqual([]);
});

it('keeps published full and retirement-only approval commands complete for their starting ledger',()=>{
  const controlled=LADDER.filter(name=>readFileSync(path.join(MIGRATIONS_DIR,name),'utf8').includes('-- zeros:requires-controlled-downtime'));
  const example=readFileSync(path.join(MIGRATIONS_DIR,'../.env.example'),'utf8');
  const commands=[...example.matchAll(/CONTROL_PLANE_MIGRATION_APPROVALS=([\w.,]+)/g)];
  expect(commands.map(command=>command[1]!.split(','))).toEqual([
    controlled,
    controlled.filter(file=>file>='0182_'),
  ]);
});
