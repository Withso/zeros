import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { openSqlite } from "../../db/sqlite";
import { hostMigrations } from "../host-db";

/** A host.db exactly as the first host schema left it: migration 1 only, with its ledger identity. */
export function hostDbAtVersion1(file: string, ledgerId = randomUUID(), createdAt = Date.now()): Database.Database {
  const db = openSqlite(file);
  db.exec(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL DEFAULT (datetime('now')));`);
  const [first] = hostMigrations();
  db.exec(first.sql);
  db.prepare("INSERT INTO schema_migrations (version, name) VALUES (?, ?)").run(first.version, first.name);
  db.prepare("INSERT INTO host_ledger_identity (singleton, ledger_id, created_at) VALUES (1, ?, ?)").run(ledgerId, createdAt);
  return db;
}

/**
 * Takes a host.db back to schema 7: host_transcript rebuilt with migration 6's
 * definition, every row kept. A refusal cannot exist at schema 7, so it refuses them.
 */
export function downgradeHostDbToVersion7(db: Database.Database): void {
  const refused = db.prepare("SELECT COUNT(*) AS n FROM host_transcript WHERE kind = 'refused'").get() as { n: number };
  if (refused.n) throw new Error("A schema 7 host.db holds no transcript refusals.");
  const scoped = db.prepare("SELECT 1 FROM schema_migrations WHERE version = 18").get();
  if (scoped && db.prepare("SELECT 1 FROM host_controllers WHERE workspace_scope <> 'repository'").get())
    throw new Error("A schema 7 host cannot preserve device workspace scope.");
  const preparing = db.prepare("SELECT 1 FROM schema_migrations WHERE version = 19").get();
  if (preparing && db.prepare("SELECT 1 FROM host_controllers WHERE preparation IS NOT NULL").get())
    throw new Error("A schema 7 host cannot preserve the preparation permission.");
  const personal = db.prepare("SELECT 1 FROM schema_migrations WHERE version = 22").get();
  if (personal && db.prepare("SELECT 1 FROM host_personal_projects").get())
    throw new Error("A schema 7 host cannot preserve a personal project grant.");
  const handed = db.prepare("SELECT 1 FROM schema_migrations WHERE version = 25").get();
  if (handed && db.prepare("SELECT 1 FROM host_handovers UNION ALL SELECT 1 FROM host_stopped_chats").get())
    throw new Error("A schema 7 host cannot preserve work that agents elsewhere handed over.");
  const chosen = db.prepare("SELECT 1 FROM schema_migrations WHERE version = 26").get();
  const wrote = db.prepare("SELECT 1 FROM schema_migrations WHERE version = 27").get();
  if (wrote && db.prepare("SELECT 1 FROM host_chat_people").get()) throw new Error("A schema 7 host cannot preserve when a person wrote.");
  if (chosen && db.prepare("SELECT 1 FROM host_automation").get()) throw new Error("A schema 7 host cannot preserve what a person let agents elsewhere do.");
  const passed = db.prepare("SELECT 1 FROM schema_migrations WHERE version = 28").get();
  if (passed && db.prepare("SELECT 1 FROM host_server_handovers").get()) throw new Error("A schema 7 host cannot preserve work handed over through Zeros.");
  const sent = db.prepare("SELECT 1 FROM schema_migrations WHERE version = 30").get();
  if (sent && db.prepare("SELECT 1 FROM host_sent_work").get()) throw new Error("A schema 7 host cannot preserve work handed to other computers.");
  const standing = db.prepare("SELECT 1 FROM schema_migrations WHERE version = 32").get();
  if (standing && db.prepare("SELECT 1 FROM host_github_standing").get()) throw new Error("A schema 7 host cannot preserve what a person let git and gh use.");
  const moded = db.prepare("SELECT 1 FROM schema_migrations WHERE version = 33").get();
  if (moded && db.prepare("SELECT 1 FROM host_person_modes").get()) throw new Error("A schema 7 host cannot preserve the modes that people chose.");
  const kept = db.prepare("SELECT 1 FROM schema_migrations WHERE version = 34").get();
  const rewound = db.prepare("SELECT 1 FROM schema_migrations WHERE version = 38").get();
  if (rewound && db.prepare("SELECT 1 FROM host_chat_rewinds").get()) throw new Error("A schema 7 host cannot preserve what people took back.");
  if (kept && db.prepare("SELECT 1 FROM host_kept_approvals").get()) throw new Error("A schema 7 host cannot preserve what people allowed for longer.");
  const told = db.prepare("SELECT 1 FROM schema_migrations WHERE version = 37").get();
  if (told && db.prepare("SELECT 1 FROM host_results_told").get()) throw new Error("A schema 7 host cannot preserve what a chat was told of its work elsewhere.");
  const brought = db.prepare("SELECT 1 FROM schema_migrations WHERE version = 39").get();
  if (brought && db.prepare("SELECT 1 FROM host_attachments").get()) throw new Error("A schema 7 host cannot preserve the files that came with a message.");
  const people = db.prepare("SELECT 1 FROM schema_migrations WHERE version = 21").get();
  if (people && db.prepare("SELECT 1 FROM host_directory UNION ALL SELECT 1 FROM host_prompt_states UNION ALL SELECT 1 FROM host_device_consents").get())
    throw new Error("A schema 7 host cannot preserve an enrollment, a waiting message or a device's consents.");
  db.exec(`
    BEGIN IMMEDIATE;
    ${brought ? "DROP TABLE host_prompt_attachments; DROP TABLE host_attachments;" : ""}
    ${standing ? "DROP TABLE host_github_standing;" : ""}
    ${told ? "DROP TABLE host_results_told;" : ""}
    ${rewound ? "DROP TABLE host_chat_rewinds;" : ""}
    ${kept ? "DROP TRIGGER host_kept_approvals_consent; DROP TRIGGER host_kept_approvals_workspace; DROP TRIGGER host_kept_approvals_repository; DROP TABLE host_kept_approvals;" : ""}
    ${moded ? "DROP TABLE host_person_modes;" : ""}
    ${sent ? "DROP TABLE host_sent_work;" : ""}
    ${passed ? "DROP TABLE host_server_handovers;" : ""}
    ${wrote ? "DROP TABLE host_chat_people;" : ""}
    ${chosen ? "DROP TABLE host_automation;" : ""}
    ${handed ? "DROP TABLE host_handovers; DROP TABLE host_stopped_chats;" : ""}
    ${personal ? `DROP TRIGGER host_personal_projects_follow; DROP TRIGGER host_personal_projects_listed;
      DROP TRIGGER host_personal_projects_release; DROP TABLE host_personal_projects;` : ""}
    ${people ? `DROP TRIGGER host_device_consents_follow;
      ${["host_clone_key", "host_device_consents", "host_workspace_refs", "remote_workspace_shares", "remote_workspace_access", "host_repository_projects",
        "host_repository_github", "host_people", "host_directory_devices", "host_directory", "host_transcript_senders", "host_turn_payers", "host_running", "host_prompt_pauses", "host_prompt_queue", "host_prompt_states"].map(name => `DROP TABLE ${name};`).join(" ")}` : ""}
    ${preparing ? `DROP TABLE host_repository_preparations; DROP TABLE host_repository_choices; DROP TABLE host_preparation_folder;
      DROP TRIGGER host_prepared_repositories_follow; DROP TABLE host_prepared_repositories;
      DROP TRIGGER host_controllers_epoch;
      CREATE TRIGGER host_controllers_epoch BEFORE UPDATE ON host_controllers WHEN NEW.grant_epoch <> OLD.grant_epoch + 1
        BEGIN SELECT RAISE(ABORT, 'A controller grant changes only by a new epoch'); END;
      ALTER TABLE host_controllers DROP COLUMN preparation;` : ""}
    ${scoped ? "DROP TRIGGER host_controller_workspace_scope_fixed; ALTER TABLE host_controllers DROP COLUMN workspace_scope;" : ""}
    DROP TABLE IF EXISTS remote_workspace_removals;
    DROP VIEW IF EXISTS active_remote_workspace_bindings;
    DROP TRIGGER IF EXISTS retired_binding_fixed;
    DROP TRIGGER IF EXISTS retired_binding_kept;
    DROP TABLE IF EXISTS remote_workspace_retirements;
    DROP TRIGGER IF EXISTS host_relay_controller_revoked;
    DROP TABLE IF EXISTS host_relay_routes;
    DROP TABLE IF EXISTS host_sealed_keys;
    DROP TABLE IF EXISTS host_relay_generations;
    DROP TRIGGER IF EXISTS remote_receipts_digest_redacted_only;
    DROP TRIGGER remote_receipts_identity_immutable;
    CREATE TRIGGER remote_receipts_identity_immutable
      BEFORE UPDATE OF operation_id, controller_id, host_id, profile_id, payload_digest, target_kind,
        repository_id, native_workspace_id, binding_generation, boot_id, accepted_at ON remote_receipts
      BEGIN SELECT RAISE(ABORT, 'A remote receipt''s identity cannot change'); END;
    DROP TRIGGER remote_receipts_final;
    CREATE TRIGGER remote_receipts_final
      BEFORE UPDATE ON remote_receipts
      WHEN OLD.state <> 'accepted'
      BEGIN SELECT RAISE(ABORT, 'A settled remote receipt cannot change'); END;
    DELETE FROM schema_migrations WHERE version >= 9;
    DROP TRIGGER host_transcript_appended; DROP TRIGGER host_transcript_fixed; DROP TRIGGER host_transcript_kept;
    ALTER TABLE host_transcript RENAME TO host_transcript_v8_old;
    CREATE TABLE host_transcript (
      workspace_id       TEXT NOT NULL,
      binding_generation INTEGER NOT NULL CHECK (binding_generation > 0),
      chat_id            TEXT NOT NULL,
      seq                INTEGER NOT NULL CHECK (seq > 0),
      turn_id            TEXT NOT NULL,
      kind               TEXT NOT NULL CHECK (kind IN ('user', 'text', 'done', 'gap')),
      body               TEXT NOT NULL CHECK (length(CAST(body AS BLOB)) <= 100000),
      recorded_at        INTEGER NOT NULL,
      PRIMARY KEY (workspace_id, chat_id, seq)
    ) WITHOUT ROWID;
    INSERT INTO host_transcript SELECT workspace_id, binding_generation, chat_id, seq, turn_id, kind, body, recorded_at FROM host_transcript_v8_old;
    DROP TABLE host_transcript_v8_old;
    CREATE TRIGGER host_transcript_appended
      BEFORE INSERT ON host_transcript
      WHEN EXISTS (SELECT 1 FROM host_transcript WHERE workspace_id = NEW.workspace_id AND chat_id = NEW.chat_id AND seq >= NEW.seq)
      BEGIN SELECT RAISE(ABORT, 'A transcript only grows at its end'); END;
    CREATE TRIGGER host_transcript_fixed
      BEFORE UPDATE ON host_transcript
      BEGIN SELECT RAISE(ABORT, 'A transcript entry cannot change'); END;
    CREATE TRIGGER host_transcript_kept
      BEFORE DELETE ON host_transcript
      BEGIN SELECT RAISE(ABORT, 'A transcript entry cannot be removed'); END;
    DELETE FROM schema_migrations WHERE version = 8;
    COMMIT;
  `);
}

/** Takes a host.db back to schema 6: approved repositories without a persistent identity, fixed except by retiring. */
export function downgradeHostDbToVersion6(db: Database.Database): void {
  if (db.prepare("SELECT 1 FROM schema_migrations WHERE version = 8").get()) downgradeHostDbToVersion7(db);
  db.exec(`
    BEGIN IMMEDIATE;
    DROP TRIGGER host_repositories_fixed;
    ALTER TABLE host_repositories DROP COLUMN git_birth;
    ALTER TABLE host_repositories DROP COLUMN volume_uuid;
    CREATE TRIGGER host_repositories_fixed
      BEFORE UPDATE ON host_repositories
      WHEN OLD.retired_at IS NOT NULL OR NEW.retired_at IS NULL
        OR NEW.repository_id IS NOT OLD.repository_id OR NEW.root IS NOT OLD.root
        OR NEW.git_dir IS NOT OLD.git_dir OR NEW.git_dev IS NOT OLD.git_dev OR NEW.git_ino IS NOT OLD.git_ino
        OR NEW.approved_at IS NOT OLD.approved_at
      BEGIN SELECT RAISE(ABORT, 'An approved repository only changes by being retired'); END;
    DELETE FROM schema_migrations WHERE version = 7;
    COMMIT;
  `);
}

/** Takes a host.db back to schema 5: no host-owned transcript and no fixture edit records. */
export function downgradeHostDbToVersion5(db: Database.Database): void {
  if (db.prepare("SELECT 1 FROM schema_migrations WHERE version = 7").get()) downgradeHostDbToVersion6(db);
  db.exec(`
    BEGIN IMMEDIATE;
    DROP TRIGGER host_transcript_appended; DROP TRIGGER host_transcript_fixed; DROP TRIGGER host_transcript_kept;
    DROP TABLE host_transcript;
    DROP TRIGGER host_fixture_edits_not_replaced; DROP TRIGGER host_fixture_edits_settle_once; DROP TRIGGER host_fixture_edits_kept;
    DROP TABLE host_fixture_edits;
    DROP TABLE host_transcript_turns;
    DELETE FROM schema_migrations WHERE version = 6;
    COMMIT;
  `);
}

/**
 * Takes a host.db back to schema 4, as a host from before device keys left it:
 * host_controllers rebuilt with migration 3's definition (fixture rows only)
 * and no host_device_key or its intent. Device rows cannot exist at schema 4, so it refuses them.
 */
export function downgradeHostDbToVersion4(db: Database.Database): void {
  const device = db.prepare("SELECT COUNT(*) AS n FROM host_controllers WHERE credential_kind <> 'fixture'").get() as { n: number };
  if (device.n) throw new Error("A schema 4 host.db holds no device controllers.");
  const v3 = hostMigrations().find(m => m.version === 3)!;
  if (db.prepare("SELECT 1 FROM schema_migrations WHERE version = 6").get()) downgradeHostDbToVersion5(db);
  db.exec("BEGIN IMMEDIATE");
  db.exec(`
    DROP TRIGGER host_controllers_epoch; DROP TRIGGER host_controllers_identity_fixed; DROP TRIGGER host_controllers_revoked_final;
    DROP TRIGGER host_controllers_kept; DROP TRIGGER host_controllers_not_replaced; DROP INDEX host_controllers_device_key;
    ALTER TABLE host_controllers RENAME TO host_controllers_v5_old;
  `);
  db.exec(v3.sql);
  db.exec(`
    INSERT INTO host_controllers
      (controller_id, host_id, profile_id, credential_kind, secret_hash, grant_epoch, repositories, issued_at, expires_at, revoked_at)
      SELECT controller_id, host_id, profile_id, credential_kind, secret_hash, grant_epoch, repositories, issued_at, expires_at, revoked_at
      FROM host_controllers_v5_old;
    DROP TABLE host_controllers_v5_old;
    DROP TRIGGER host_device_key_intent_inserted; DROP TRIGGER host_device_key_intent_updated; DROP TRIGGER host_device_key_intent_deleted;
    DROP TRIGGER host_device_key_intended;
    DROP TABLE host_device_key_intent;
    DROP TRIGGER host_device_key_once; DROP TRIGGER host_device_key_fixed; DROP TRIGGER host_device_key_kept;
    DROP TABLE host_device_key;
    DELETE FROM schema_migrations WHERE version = 5;
  `);
  db.exec("COMMIT");
}
