// Host-only state (operation receipts, workspace bindings) lives in its own
// database so the desktop's zeros.db schema and migration chain never change.

import type { Room } from "@zeros/protocol/relay/credentials";
import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { DatabaseCloseUncertainError, MigrationBackupRequiredError, UnsupportedDatabaseSchemaError } from "../db/database";
import { classifyDatabaseSchema, prepareMigrationBackup, type DatabaseSchema } from "../db/migration-backup";
import { openSqlite } from "../db/sqlite";

interface HostMigration {
  version: number;
  name: string;
  sql: string;
}

const HOST_MIGRATIONS: readonly Readonly<HostMigration>[] = Object.freeze([
  {
    version: 1,
    name: "remote receipts and workspace bindings",
    sql: `
      CREATE TABLE remote_receipts (
        operation_id        TEXT PRIMARY KEY CHECK (operation_id = lower(operation_id)),
        controller_id       TEXT NOT NULL CHECK (controller_id = lower(controller_id)),
        host_id             TEXT NOT NULL CHECK (host_id = lower(host_id)),
        profile_id          TEXT NOT NULL CHECK (profile_id = lower(profile_id)),
        payload_digest      TEXT NOT NULL,
        target_kind         TEXT NOT NULL CHECK (target_kind IN ('workspace', 'repository')),
        repository_id       TEXT NOT NULL,
        native_workspace_id TEXT,
        binding_generation  INTEGER,
        state               TEXT NOT NULL CHECK (state IN ('accepted', 'succeeded', 'failed', 'unknown')),
        boot_id             TEXT NOT NULL CHECK (boot_id = lower(boot_id)),
        outcome             TEXT,
        accepted_at         INTEGER NOT NULL,
        recorded_at         INTEGER NOT NULL,
        CHECK ((target_kind = 'workspace') = (native_workspace_id IS NOT NULL AND binding_generation IS NOT NULL))
      );
      CREATE INDEX remote_receipts_open ON remote_receipts (state, boot_id);
      CREATE TRIGGER remote_receipts_identity_immutable
        BEFORE UPDATE OF operation_id, controller_id, host_id, profile_id, payload_digest, target_kind,
          repository_id, native_workspace_id, binding_generation, boot_id, accepted_at ON remote_receipts
        BEGIN SELECT RAISE(ABORT, 'A remote receipt''s identity cannot change'); END;
      CREATE TRIGGER remote_receipts_final
        BEFORE UPDATE ON remote_receipts
        WHEN OLD.state <> 'accepted'
        BEGIN SELECT RAISE(ABORT, 'A settled remote receipt cannot change'); END;
      CREATE TRIGGER remote_receipts_kept
        BEFORE DELETE ON remote_receipts
        BEGIN SELECT RAISE(ABORT, 'A remote receipt cannot be removed'); END;
      -- REPLACE deletes the conflicting row without firing delete triggers
      -- unless recursive triggers are on, so a duplicate key is refused here.
      CREATE TRIGGER remote_receipts_not_replaced
        BEFORE INSERT ON remote_receipts
        WHEN EXISTS (SELECT 1 FROM remote_receipts WHERE operation_id = NEW.operation_id)
        BEGIN SELECT RAISE(ABORT, 'A remote receipt cannot be replaced'); END;
      CREATE TABLE remote_workspace_bindings (
        workspace_id        TEXT PRIMARY KEY CHECK (workspace_id = lower(workspace_id)),
        host_id             TEXT NOT NULL CHECK (host_id = lower(host_id)),
        profile_id          TEXT NOT NULL CHECK (profile_id = lower(profile_id)),
        repository_id       TEXT NOT NULL,
        native_workspace_id TEXT NOT NULL UNIQUE,
        generation          INTEGER NOT NULL CHECK (generation > 0),
        created_at          INTEGER NOT NULL,
        updated_at          INTEGER NOT NULL
      );
      CREATE TRIGGER remote_workspace_bindings_generation
        BEFORE UPDATE ON remote_workspace_bindings
        WHEN NEW.workspace_id <> OLD.workspace_id OR NEW.host_id <> OLD.host_id OR NEW.profile_id <> OLD.profile_id
          OR NEW.generation <> OLD.generation + 1
        BEGIN SELECT RAISE(ABORT, 'A workspace binding changes only by a new generation'); END;
      CREATE TRIGGER remote_workspace_bindings_not_replaced
        BEFORE INSERT ON remote_workspace_bindings
        WHEN EXISTS (SELECT 1 FROM remote_workspace_bindings
          WHERE workspace_id = NEW.workspace_id OR native_workspace_id = NEW.native_workspace_id)
        BEGIN SELECT RAISE(ABORT, 'A workspace binding cannot be replaced'); END;
      CREATE TRIGGER remote_workspace_bindings_native_unique
        BEFORE UPDATE OF native_workspace_id ON remote_workspace_bindings
        WHEN EXISTS (SELECT 1 FROM remote_workspace_bindings
          WHERE native_workspace_id = NEW.native_workspace_id AND workspace_id <> OLD.workspace_id)
        BEGIN SELECT RAISE(ABORT, 'A workspace binding cannot take another binding''s worktree'); END;
      -- One ledger identity per database, recorded in the profile's marker, so a
      -- swapped or replaced host.db is never mistaken for this profile's ledger.
      CREATE TABLE host_ledger_identity (
        singleton  INTEGER PRIMARY KEY CHECK (singleton = 1),
        ledger_id  TEXT NOT NULL CHECK (ledger_id = lower(ledger_id) AND length(ledger_id) = 36),
        created_at INTEGER NOT NULL
      );
      CREATE TRIGGER host_ledger_identity_once
        BEFORE INSERT ON host_ledger_identity
        WHEN EXISTS (SELECT 1 FROM host_ledger_identity)
        BEGIN SELECT RAISE(ABORT, 'The ledger identity is already recorded'); END;
      CREATE TRIGGER host_ledger_identity_fixed
        BEFORE UPDATE ON host_ledger_identity
        BEGIN SELECT RAISE(ABORT, 'The ledger identity cannot change'); END;
      CREATE TRIGGER host_ledger_identity_kept
        BEFORE DELETE ON host_ledger_identity
        BEGIN SELECT RAISE(ABORT, 'The ledger identity cannot be removed'); END;
    `,
  },
  {
    version: 2,
    name: "approved repositories and workspace reservations",
    sql: `
      -- Remote workspace ids reserved before the native workspace exists, so a
      -- crash between creating the worktree and binding it can be reconciled
      -- against the engine's create journal instead of leaving a stray worktree.
      CREATE TABLE remote_workspace_reservations (
        operation_id        TEXT PRIMARY KEY CHECK (operation_id = lower(operation_id)),
        workspace_id        TEXT NOT NULL UNIQUE CHECK (workspace_id = lower(workspace_id)),
        host_id             TEXT NOT NULL CHECK (host_id = lower(host_id)),
        profile_id          TEXT NOT NULL CHECK (profile_id = lower(profile_id)),
        repository_id       TEXT NOT NULL,
        native_workspace_id TEXT NOT NULL UNIQUE,
        reserved_at         INTEGER NOT NULL,
        abandoned_at        INTEGER
      );
      CREATE TRIGGER remote_workspace_reservations_fixed
        BEFORE UPDATE ON remote_workspace_reservations
        WHEN OLD.abandoned_at IS NOT NULL OR NEW.abandoned_at IS NULL
          OR NEW.operation_id IS NOT OLD.operation_id OR NEW.workspace_id IS NOT OLD.workspace_id
          OR NEW.host_id IS NOT OLD.host_id OR NEW.profile_id IS NOT OLD.profile_id
          OR NEW.repository_id IS NOT OLD.repository_id OR NEW.native_workspace_id IS NOT OLD.native_workspace_id
          OR NEW.reserved_at IS NOT OLD.reserved_at
        BEGIN SELECT RAISE(ABORT, 'A workspace reservation only changes by being abandoned'); END;
      CREATE TRIGGER remote_workspace_reservations_kept
        BEFORE DELETE ON remote_workspace_reservations
        BEGIN SELECT RAISE(ABORT, 'A workspace reservation cannot be removed'); END;
      CREATE TRIGGER remote_workspace_reservations_not_replaced
        BEFORE INSERT ON remote_workspace_reservations
        WHEN EXISTS (SELECT 1 FROM remote_workspace_reservations
          WHERE operation_id = NEW.operation_id OR workspace_id = NEW.workspace_id
            OR native_workspace_id = NEW.native_workspace_id)
        BEGIN SELECT RAISE(ABORT, 'A workspace reservation cannot be replaced'); END;
      -- Repositories the host's own administrator approved for remote work. A
      -- controller names a repository id; only this table turns it into a path.
      -- An id names one checkout forever: its folder and Git directory identity
      -- are fixed, and replacing the checkout retires the id for a new one.
      CREATE TABLE host_repositories (
        repository_id TEXT PRIMARY KEY CHECK (length(repository_id) BETWEEN 1 AND 256),
        root          TEXT NOT NULL CHECK (substr(root, 1, 1) = '/'),
        git_dir       TEXT NOT NULL CHECK (substr(git_dir, 1, 1) = '/'),
        git_dev       TEXT NOT NULL,
        git_ino       TEXT NOT NULL,
        approved_at   INTEGER NOT NULL,
        retired_at    INTEGER
      );
      CREATE UNIQUE INDEX host_repositories_active_root ON host_repositories (root) WHERE retired_at IS NULL;
      CREATE TRIGGER host_repositories_fixed
        BEFORE UPDATE ON host_repositories
        WHEN OLD.retired_at IS NOT NULL OR NEW.retired_at IS NULL
          OR NEW.repository_id IS NOT OLD.repository_id OR NEW.root IS NOT OLD.root
          OR NEW.git_dir IS NOT OLD.git_dir OR NEW.git_dev IS NOT OLD.git_dev OR NEW.git_ino IS NOT OLD.git_ino
          OR NEW.approved_at IS NOT OLD.approved_at
        BEGIN SELECT RAISE(ABORT, 'An approved repository only changes by being retired'); END;
      CREATE TRIGGER host_repositories_kept
        BEFORE DELETE ON host_repositories
        BEGIN SELECT RAISE(ABORT, 'An approved repository is retired, never removed'); END;
      CREATE TRIGGER host_repositories_not_replaced
        BEFORE INSERT ON host_repositories
        WHEN EXISTS (SELECT 1 FROM host_repositories
          WHERE repository_id = NEW.repository_id OR (root = NEW.root AND retired_at IS NULL))
        BEGIN SELECT RAISE(ABORT, 'An approved repository cannot be replaced'); END;
    `,
  },
  {
    version: 3,
    name: "controller credentials and grants",
    sql: `
      -- One row per controller the host's administrator admitted: its grant
      -- (per-repository capabilities) and the hash of its credential. Gate 1
      -- issues fixture credentials only; a paired credential is a new kind and
      -- needs its own migration. The secret itself is never stored.
      CREATE TABLE host_controllers (
        controller_id   TEXT PRIMARY KEY CHECK (controller_id = lower(controller_id) AND length(controller_id) = 36),
        host_id         TEXT NOT NULL CHECK (host_id = lower(host_id) AND length(host_id) = 36),
        profile_id      TEXT NOT NULL CHECK (profile_id = lower(profile_id) AND length(profile_id) = 36),
        credential_kind TEXT NOT NULL CHECK (credential_kind = 'fixture'),
        secret_hash     TEXT NOT NULL CHECK (length(secret_hash) = 64 AND secret_hash = lower(secret_hash)),
        grant_epoch     INTEGER NOT NULL CHECK (grant_epoch > 0),
        repositories    TEXT NOT NULL CHECK (json_valid(repositories)),
        issued_at       INTEGER NOT NULL,
        expires_at      INTEGER,
        revoked_at      INTEGER
      );
      -- Every change to a grant is a new epoch, so a session, cursor or prompt
      -- taken under the old grant never applies to the new one.
      CREATE TRIGGER host_controllers_epoch
        BEFORE UPDATE ON host_controllers
        WHEN NEW.grant_epoch <> OLD.grant_epoch + 1
        BEGIN SELECT RAISE(ABORT, 'A controller grant changes only by a new epoch'); END;
      CREATE TRIGGER host_controllers_identity_fixed
        BEFORE UPDATE OF controller_id, host_id, profile_id, credential_kind, secret_hash, issued_at ON host_controllers
        BEGIN SELECT RAISE(ABORT, 'A controller''s identity and credential cannot change'); END;
      CREATE TRIGGER host_controllers_revoked_final
        BEFORE UPDATE ON host_controllers
        WHEN OLD.revoked_at IS NOT NULL
        BEGIN SELECT RAISE(ABORT, 'A revoked controller stays revoked'); END;
      CREATE TRIGGER host_controllers_kept
        BEFORE DELETE ON host_controllers
        BEGIN SELECT RAISE(ABORT, 'A controller is revoked, never removed'); END;
      CREATE TRIGGER host_controllers_not_replaced
        BEFORE INSERT ON host_controllers
        WHEN EXISTS (SELECT 1 FROM host_controllers WHERE controller_id = NEW.controller_id)
        BEGIN SELECT RAISE(ABORT, 'A controller cannot be replaced'); END;
    `,
  },
  {
    version: 4,
    name: "host identity",
    sql: `
      -- The host and profile ids controllers address, recorded once when the
      -- profile first serves. Grants, receipts and bindings name them, so they
      -- never change for the life of the profile.
      CREATE TABLE host_identity (
        singleton  INTEGER PRIMARY KEY CHECK (singleton = 1),
        host_id    TEXT NOT NULL CHECK (host_id = lower(host_id) AND length(host_id) = 36),
        profile_id TEXT NOT NULL CHECK (profile_id = lower(profile_id) AND length(profile_id) = 36),
        created_at INTEGER NOT NULL
      );
      CREATE TRIGGER host_identity_once
        BEFORE INSERT ON host_identity
        WHEN EXISTS (SELECT 1 FROM host_identity)
        BEGIN SELECT RAISE(ABORT, 'The host identity is already recorded'); END;
      CREATE TRIGGER host_identity_fixed
        BEFORE UPDATE ON host_identity
        BEGIN SELECT RAISE(ABORT, 'The host identity cannot change'); END;
      CREATE TRIGGER host_identity_kept
        BEFORE DELETE ON host_identity
        BEGIN SELECT RAISE(ABORT, 'The host identity cannot be removed'); END;
    `,
  },
  {
    version: 5,
    name: "device-key controllers and the host device key",
    sql: `
      -- Paired controllers hold an Ed25519 device key instead of a fixture
      -- secret. SQLite cannot relax a CHECK in place, so host_controllers is
      -- rebuilt inside this migration's transaction: every row, epoch and
      -- revocation is copied, and the protections are recreated with the device
      -- key and name added to the fixed identity. The key is unique across all
      -- rows, revoked ones included, so re-pairing needs a fresh device key.
      CREATE TABLE host_controllers_v5 (
        controller_id   TEXT PRIMARY KEY CHECK (controller_id = lower(controller_id) AND length(controller_id) = 36),
        host_id         TEXT NOT NULL CHECK (host_id = lower(host_id) AND length(host_id) = 36),
        profile_id      TEXT NOT NULL CHECK (profile_id = lower(profile_id) AND length(profile_id) = 36),
        credential_kind TEXT NOT NULL CHECK (credential_kind IN ('fixture', 'device')),
        secret_hash     TEXT CHECK (secret_hash IS NULL OR (length(secret_hash) = 64 AND secret_hash = lower(secret_hash))),
        device_key      TEXT CHECK (device_key IS NULL OR (length(device_key) = 43 AND device_key NOT GLOB '*[^A-Za-z0-9_-]*')),
        display_name    TEXT CHECK (display_name IS NULL OR length(display_name) BETWEEN 1 AND 64),
        grant_epoch     INTEGER NOT NULL CHECK (grant_epoch > 0),
        repositories    TEXT NOT NULL CHECK (json_valid(repositories)),
        issued_at       INTEGER NOT NULL,
        expires_at      INTEGER,
        revoked_at      INTEGER,
        CHECK (
          (credential_kind = 'fixture' AND secret_hash IS NOT NULL AND device_key IS NULL AND display_name IS NULL) OR
          (credential_kind = 'device' AND secret_hash IS NULL AND device_key IS NOT NULL AND display_name IS NOT NULL)
        )
      );
      INSERT INTO host_controllers_v5
        (controller_id, host_id, profile_id, credential_kind, secret_hash, device_key, display_name,
         grant_epoch, repositories, issued_at, expires_at, revoked_at)
        SELECT controller_id, host_id, profile_id, credential_kind, secret_hash, NULL, NULL,
          grant_epoch, repositories, issued_at, expires_at, revoked_at
        FROM host_controllers;
      DROP TABLE host_controllers;
      ALTER TABLE host_controllers_v5 RENAME TO host_controllers;
      CREATE UNIQUE INDEX host_controllers_device_key ON host_controllers (device_key);
      CREATE TRIGGER host_controllers_epoch
        BEFORE UPDATE ON host_controllers
        WHEN NEW.grant_epoch <> OLD.grant_epoch + 1
        BEGIN SELECT RAISE(ABORT, 'A controller grant changes only by a new epoch'); END;
      CREATE TRIGGER host_controllers_identity_fixed
        BEFORE UPDATE OF controller_id, host_id, profile_id, credential_kind, secret_hash, device_key, display_name, issued_at ON host_controllers
        BEGIN SELECT RAISE(ABORT, 'A controller''s identity and credential cannot change'); END;
      CREATE TRIGGER host_controllers_revoked_final
        BEFORE UPDATE ON host_controllers
        WHEN OLD.revoked_at IS NOT NULL
        BEGIN SELECT RAISE(ABORT, 'A revoked controller stays revoked'); END;
      CREATE TRIGGER host_controllers_kept
        BEFORE DELETE ON host_controllers
        BEGIN SELECT RAISE(ABORT, 'A controller is revoked, never removed'); END;
      -- A conflict on the device key would let INSERT OR REPLACE delete a
      -- (possibly revoked) registration and reissue its key under another
      -- controller id; without recursive triggers the delete guard never sees
      -- it, so the insert itself is refused.
      CREATE TRIGGER host_controllers_not_replaced
        BEFORE INSERT ON host_controllers
        WHEN EXISTS (SELECT 1 FROM host_controllers WHERE controller_id = NEW.controller_id
          OR (NEW.device_key IS NOT NULL AND device_key = NEW.device_key))
        BEGIN SELECT RAISE(ABORT, 'A controller cannot be replaced'); END;

      -- The public half of the host's own device key, recorded once. Its own
      -- table: host_identity_fixed forbids adding it to the identity row. The
      -- private key lives in the profile's key store, never here.
      CREATE TABLE host_device_key (
        singleton  INTEGER PRIMARY KEY CHECK (singleton = 1),
        host_key   TEXT NOT NULL CHECK (length(host_key) = 43 AND host_key NOT GLOB '*[^A-Za-z0-9_-]*'),
        created_at INTEGER NOT NULL
      );
      CREATE TRIGGER host_device_key_once
        BEFORE INSERT ON host_device_key
        WHEN EXISTS (SELECT 1 FROM host_device_key)
        BEGIN SELECT RAISE(ABORT, 'The host device key is already recorded'); END;
      CREATE TRIGGER host_device_key_fixed
        BEFORE UPDATE ON host_device_key
        BEGIN SELECT RAISE(ABORT, 'The host device key cannot change'); END;
      CREATE TRIGGER host_device_key_kept
        BEFORE DELETE ON host_device_key
        BEGIN SELECT RAISE(ABORT, 'The host device key cannot be removed'); END;

      -- The device public key a provisioning means to publish, recorded
      -- before its private key is stored anywhere. A stored key that is not
      -- this one was never this host's, and is never adopted. Writable only
      -- until host_device_key records the key, which must be the intended one.
      CREATE TABLE host_device_key_intent (
        singleton  INTEGER PRIMARY KEY CHECK (singleton = 1),
        host_key   TEXT NOT NULL CHECK (length(host_key) = 43 AND host_key NOT GLOB '*[^A-Za-z0-9_-]*'),
        created_at INTEGER NOT NULL
      );
      CREATE TRIGGER host_device_key_intent_inserted
        BEFORE INSERT ON host_device_key_intent
        WHEN EXISTS (SELECT 1 FROM host_device_key)
        BEGIN SELECT RAISE(ABORT, 'The host device key is already recorded'); END;
      CREATE TRIGGER host_device_key_intent_updated
        BEFORE UPDATE ON host_device_key_intent
        WHEN EXISTS (SELECT 1 FROM host_device_key)
        BEGIN SELECT RAISE(ABORT, 'The host device key is already recorded'); END;
      CREATE TRIGGER host_device_key_intent_deleted
        BEFORE DELETE ON host_device_key_intent
        WHEN EXISTS (SELECT 1 FROM host_device_key)
        BEGIN SELECT RAISE(ABORT, 'The host device key is already recorded'); END;
      CREATE TRIGGER host_device_key_intended
        BEFORE INSERT ON host_device_key
        WHEN NEW.host_key IS NOT (SELECT host_key FROM host_device_key_intent WHERE singleton = 1)
        BEGIN SELECT RAISE(ABORT, 'Only the intended host device key can be recorded'); END;
    `,
  },
  {
    version: 6,
    name: "host transcript and fixture edits",
    sql: `
      -- The host-owned transcript: what each chat's turns reported, under the
      -- remote workspace id and the binding generation they ran under, so a
      -- restart reloads it from the host and a remapped workspace never shows
      -- an older mapping's entries. Append-only. 'user' is the prompt that
      -- started a turn; 'gap' records how many entries could not be written.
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

      -- The one controlled fixture edit a turn may make, keyed by the receipt
      -- of the operation that started the turn: claimed before the write and
      -- settled after it, so a turn writes at most once and a crash between
      -- the two leaves a claim, never a silent second write.
      CREATE TABLE host_fixture_edits (
        operation_id TEXT PRIMARY KEY REFERENCES remote_receipts(operation_id),
        turn_id      TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        path         TEXT NOT NULL CHECK (length(path) BETWEEN 1 AND 4096),
        state        TEXT NOT NULL CHECK (state IN ('claimed', 'written', 'refused', 'uncertain')),
        claimed_at   INTEGER NOT NULL,
        settled_at   INTEGER
      ) WITHOUT ROWID;
      CREATE TRIGGER host_fixture_edits_not_replaced
        BEFORE INSERT ON host_fixture_edits
        WHEN EXISTS (SELECT 1 FROM host_fixture_edits WHERE operation_id = NEW.operation_id)
        BEGIN SELECT RAISE(ABORT, 'A fixture edit cannot be replaced'); END;
      CREATE TRIGGER host_fixture_edits_settle_once
        BEFORE UPDATE ON host_fixture_edits
        WHEN OLD.state <> 'claimed' OR NEW.state = 'claimed' OR NEW.operation_id IS NOT OLD.operation_id
          OR NEW.turn_id IS NOT OLD.turn_id OR NEW.workspace_id IS NOT OLD.workspace_id OR NEW.path IS NOT OLD.path
          OR NEW.claimed_at IS NOT OLD.claimed_at OR NEW.settled_at IS NULL
        BEGIN SELECT RAISE(ABORT, 'A fixture edit settles once'); END;
      CREATE TRIGGER host_fixture_edits_kept
        BEFORE DELETE ON host_fixture_edits
        BEGIN SELECT RAISE(ABORT, 'A fixture edit record cannot be removed'); END;

      -- Turns whose transcript is not known to be whole: opened before the
      -- provider starts, closed when the turn's 'done' entry is recorded (or
      -- when a later entry records its losses as a gap). One still open when
      -- the host starts was interrupted, and becomes a 'gap' entry then.
      -- 'unrecorded' counts entries this turn reported live and could not write.
      CREATE TABLE host_transcript_turns (
        turn_id            TEXT PRIMARY KEY,
        workspace_id       TEXT NOT NULL,
        binding_generation INTEGER NOT NULL CHECK (binding_generation > 0),
        chat_id            TEXT NOT NULL,
        unrecorded         INTEGER NOT NULL DEFAULT 0 CHECK (unrecorded >= 0),
        opened_at          INTEGER NOT NULL
      ) WITHOUT ROWID;
    `,
  },
  {
    version: 7,
    name: "reboot-stable repository identity",
    sql: `
      -- macOS hands a volume a new device number at every mount, so on macOS
      -- an approved checkout also records its volume's UUID and its Git
      -- directory's birth time (see persistent-identity.ts), both or neither.
      -- Rows approved before this version have neither until their original
      -- device and inode check passes once; after a restart without them
      -- they need reapproval under a new id.
      ALTER TABLE host_repositories ADD COLUMN volume_uuid TEXT
        CHECK (volume_uuid IS NULL OR volume_uuid GLOB '[0-9A-F][0-9A-F][0-9A-F][0-9A-F][0-9A-F][0-9A-F][0-9A-F][0-9A-F]-[0-9A-F][0-9A-F][0-9A-F][0-9A-F]-[0-9A-F][0-9A-F][0-9A-F][0-9A-F]-[0-9A-F][0-9A-F][0-9A-F][0-9A-F]-[0-9A-F][0-9A-F][0-9A-F][0-9A-F][0-9A-F][0-9A-F][0-9A-F][0-9A-F][0-9A-F][0-9A-F][0-9A-F][0-9A-F]');
      ALTER TABLE host_repositories ADD COLUMN git_birth TEXT
        CHECK ((git_birth IS NULL) = (volume_uuid IS NULL)
          AND (git_birth IS NULL OR (length(git_birth) BETWEEN 1 AND 20 AND git_birth NOT GLOB '*[^0-9]*')));
      -- Still fixed: its folder, Git directory, device number and inode
      -- never change. An unretired row may only gain its persistent
      -- identity, once; retiring changes nothing else.
      DROP TRIGGER host_repositories_fixed;
      CREATE TRIGGER host_repositories_fixed
        BEFORE UPDATE ON host_repositories
        WHEN NEW.repository_id IS NOT OLD.repository_id OR NEW.root IS NOT OLD.root
          OR NEW.git_dir IS NOT OLD.git_dir OR NEW.git_dev IS NOT OLD.git_dev OR NEW.git_ino IS NOT OLD.git_ino
          OR NEW.approved_at IS NOT OLD.approved_at
          OR OLD.retired_at IS NOT NULL
          OR (NEW.retired_at IS NULL AND (OLD.volume_uuid IS NOT NULL OR NEW.volume_uuid IS NULL))
          OR (NEW.retired_at IS NOT NULL AND (NEW.volume_uuid IS NOT OLD.volume_uuid OR NEW.git_birth IS NOT OLD.git_birth))
        BEGIN SELECT RAISE(ABORT, 'An approved repository only changes by being retired'); END;
    `,
  },
  {
    version: 8,
    name: "transcript refusals",
    sql: `
      -- 'refused': the agent asked for a capability its turn's owner isn't
      -- granted, so the host never offered it; the body names the
      -- capability, and Edit is the only one that can be refused. SQLite cannot widen a CHECK in place, so host_transcript
      -- is rebuilt inside this migration's transaction: every row is copied
      -- as it was (sequence, binding generation and gaps included), and the
      -- append-only protections are recreated unchanged.
      CREATE TABLE host_transcript_v8 (
        workspace_id       TEXT NOT NULL,
        binding_generation INTEGER NOT NULL CHECK (binding_generation > 0),
        chat_id            TEXT NOT NULL,
        seq                INTEGER NOT NULL CHECK (seq > 0),
        turn_id            TEXT NOT NULL,
        kind               TEXT NOT NULL CHECK (kind IN ('user', 'text', 'done', 'gap', 'refused')),
        body               TEXT NOT NULL CHECK (length(CAST(body AS BLOB)) <= 100000),
        recorded_at        INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, chat_id, seq),
        CHECK (kind <> 'refused' OR body = 'edit')
      ) WITHOUT ROWID;
      INSERT INTO host_transcript_v8 (workspace_id, binding_generation, chat_id, seq, turn_id, kind, body, recorded_at)
        SELECT workspace_id, binding_generation, chat_id, seq, turn_id, kind, body, recorded_at FROM host_transcript;
      DROP TABLE host_transcript;
      ALTER TABLE host_transcript_v8 RENAME TO host_transcript;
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
    `,
  },
  {
    version: 9,
    name: "relay invitation claims and pass revocation",
    sql: `
      -- No invitation secret, bearer pass or signing key. The controller
      -- registry above is the only authority on workspace grants.
      CREATE TABLE host_relay_routes (
        room_id       TEXT NOT NULL,
        pass_id       TEXT NOT NULL,
        scope         TEXT NOT NULL CHECK (scope IN ('pairing', 'session', 'reentry')),
        expires_at    INTEGER NOT NULL CHECK (expires_at > 0),
        revoked       INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1)),
        controller_id TEXT REFERENCES host_controllers(controller_id),
        invitation_id TEXT,
        mode          TEXT CHECK (mode IN ('pair', 'reentry')),
        claimed_key   TEXT,
        deadline      INTEGER,
        PRIMARY KEY (room_id, pass_id),
        UNIQUE (room_id, invitation_id),
        CHECK ((scope = 'pairing' AND invitation_id IS NOT NULL AND mode IS NOT NULL
                 AND deadline IS NOT NULL AND deadline <= expires_at
                 AND (controller_id IS NULL OR claimed_key IS NOT NULL))
            OR (scope <> 'pairing' AND controller_id IS NOT NULL AND invitation_id IS NULL
                 AND mode IS NULL AND deadline IS NULL AND claimed_key IS NULL))
      ) WITHOUT ROWID;
      CREATE TRIGGER host_relay_routes_fixed
        BEFORE UPDATE ON host_relay_routes WHEN
          OLD.revoked = 1 OR NEW.pass_id IS NOT OLD.pass_id OR NEW.room_id IS NOT OLD.room_id
          OR NEW.scope IS NOT OLD.scope OR NEW.invitation_id IS NOT OLD.invitation_id
          OR NEW.mode IS NOT OLD.mode OR NEW.expires_at IS NOT OLD.expires_at
          OR (OLD.claimed_key IS NOT NULL AND NEW.claimed_key IS NOT OLD.claimed_key)
          OR (OLD.controller_id IS NOT NULL AND NEW.controller_id IS NOT OLD.controller_id)
          OR (NEW.claimed_key IS OLD.claimed_key AND NEW.controller_id IS OLD.controller_id AND NEW.deadline IS NOT OLD.deadline)
        BEGIN SELECT RAISE(ABORT, 'A relay route cannot be assigned again'); END;
      CREATE TRIGGER host_relay_controller_revoked
        AFTER UPDATE OF revoked_at ON host_controllers WHEN NEW.revoked_at IS NOT NULL
        BEGIN
          UPDATE host_relay_routes SET revoked = 1
          WHERE controller_id = NEW.controller_id AND revoked = 0;
        END;
    `,
  },
  {
    version: 10,
    name: "relay credential generations",
    sql: `
      -- Legacy passes share generation zero. They remain usable until the
      -- controller proves receipt of a newer pair on a subsequent login.
      ALTER TABLE host_relay_routes ADD COLUMN issue_set INTEGER NOT NULL DEFAULT 0
        CHECK (issue_set >= 0 AND (scope <> 'pairing' OR issue_set = 0));
      CREATE TRIGGER host_relay_issue_set_fixed BEFORE UPDATE OF issue_set ON host_relay_routes
        WHEN NEW.issue_set IS NOT OLD.issue_set
        BEGIN SELECT RAISE(ABORT, 'A relay pass cannot change generations'); END;
    `,
  },
  {
    version: 11,
    name: "relay certificate generations",
    sql: `
      CREATE TABLE host_relay_generations (
        environment TEXT NOT NULL CHECK (environment IN ('dev', 'staging')),
        room_id TEXT NOT NULL,
        generation INTEGER NOT NULL CHECK (generation BETWEEN 1 AND 4294967295),
        issued_at INTEGER NOT NULL CHECK (issued_at >= 0),
        PRIMARY KEY (environment, room_id)
      ) STRICT, WITHOUT ROWID;
    `,
  },
  {
    version: 12,
    name: "protected host device and invitation keys",
    sql: `
      CREATE TABLE host_sealed_keys (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        sealed BLOB NOT NULL CHECK(length(sealed) = 108)
      ) STRICT;
      CREATE TRIGGER host_sealed_keys_once BEFORE INSERT ON host_sealed_keys
        WHEN EXISTS (SELECT 1 FROM host_sealed_keys)
        BEGIN SELECT RAISE(ABORT, 'host keys already exist'); END;
      CREATE TRIGGER host_sealed_keys_fixed BEFORE UPDATE ON host_sealed_keys
        BEGIN SELECT RAISE(ABORT, 'host keys are fixed'); END;
      CREATE TRIGGER host_sealed_keys_kept BEFORE DELETE ON host_sealed_keys
        BEGIN SELECT RAISE(ABORT, 'host keys are retained'); END;
    `,
  },
  {
    version: 13,
    name: "retired remote workspace bindings",
    sql: `
      CREATE TABLE remote_workspace_retirements (
        workspace_id TEXT PRIMARY KEY REFERENCES remote_workspace_bindings(workspace_id),
        retired_at INTEGER NOT NULL
      ) STRICT, WITHOUT ROWID;
      CREATE VIEW active_remote_workspace_bindings AS
        SELECT b.* FROM remote_workspace_bindings b WHERE NOT EXISTS
          (SELECT 1 FROM remote_workspace_retirements r WHERE r.workspace_id = b.workspace_id);
      CREATE TRIGGER retirement_once BEFORE INSERT ON remote_workspace_retirements
        WHEN EXISTS (SELECT 1 FROM remote_workspace_retirements WHERE workspace_id = NEW.workspace_id)
          OR NOT EXISTS (SELECT 1 FROM remote_workspace_bindings WHERE workspace_id = NEW.workspace_id)
        BEGIN SELECT RAISE(ABORT, 'Only an active workspace can be retired'); END;
      CREATE TRIGGER retirement_fixed BEFORE UPDATE ON remote_workspace_retirements
        BEGIN SELECT RAISE(ABORT, 'Retirement is permanent'); END;
      CREATE TRIGGER retirement_kept BEFORE DELETE ON remote_workspace_retirements
        BEGIN SELECT RAISE(ABORT, 'Retirement is permanent'); END;
      CREATE TRIGGER retired_binding_fixed BEFORE UPDATE ON remote_workspace_bindings
        WHEN EXISTS (SELECT 1 FROM remote_workspace_retirements WHERE workspace_id = OLD.workspace_id)
        BEGIN SELECT RAISE(ABORT, 'Retired bindings are fixed'); END;
      CREATE TRIGGER retired_binding_kept BEFORE DELETE ON remote_workspace_bindings
        WHEN EXISTS (SELECT 1 FROM remote_workspace_retirements WHERE workspace_id = OLD.workspace_id)
        BEGIN SELECT RAISE(ABORT, 'Retired bindings are retained'); END;
    `,
  },
  {
    version: 14,
    name: "removed retired workspace checkouts",
    // The intent is recorded before any file changes, so an interrupted removal
    // finishes with the options it started with and never runs under new ones.
    sql: `
      CREATE TABLE remote_workspace_removals (
        workspace_id TEXT PRIMARY KEY REFERENCES remote_workspace_retirements(workspace_id),
        state TEXT NOT NULL CHECK (state IN ('removing', 'removed')),
        branch TEXT NOT NULL CHECK (branch IN ('keep', 'delete')),
        discard INTEGER NOT NULL CHECK (discard IN (0, 1)),
        branch_removed INTEGER CHECK (branch_removed IN (0, 1)),
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        CHECK ((state = 'removing') = (finished_at IS NULL)),
        CHECK (state = 'removed' OR branch_removed IS NULL),
        CHECK (branch = 'delete' OR branch_removed IS NOT 1)
      ) STRICT, WITHOUT ROWID;
      CREATE TRIGGER removal_requires_retirement BEFORE INSERT ON remote_workspace_removals
        WHEN NEW.state <> 'removing'
          OR NOT EXISTS (SELECT 1 FROM remote_workspace_retirements WHERE workspace_id = NEW.workspace_id)
        BEGIN SELECT RAISE(ABORT, 'Only a retired workspace can be removed'); END;
      CREATE TRIGGER removal_finishes_once BEFORE UPDATE ON remote_workspace_removals
        WHEN OLD.state <> 'removing' OR NEW.state <> 'removed' OR NEW.workspace_id <> OLD.workspace_id
          OR NEW.branch <> OLD.branch OR NEW.discard <> OLD.discard OR NEW.started_at <> OLD.started_at
        BEGIN SELECT RAISE(ABORT, 'A removal only finishes once'); END;
      CREATE TRIGGER removal_kept BEFORE DELETE ON remote_workspace_removals
        BEGIN SELECT RAISE(ABORT, 'Removals are retained'); END;
    `,
  },
  {
    version: 15,
    name: "transcript provider session updates",
    sql: `
      -- 'update': a provider session's activity, as version 4 shapes it (JSON:
      -- reply and thinking text, tool calls, plans, mode changes). A session
      -- that doesn't speak agent sessions is shown its reply text or nothing.
      -- As in schema 8, SQLite cannot widen a CHECK in place, so the table is
      -- rebuilt in this migration's transaction with every row copied as it
      -- was and the append-only protections recreated unchanged.
      CREATE TABLE host_transcript_v15 (
        workspace_id       TEXT NOT NULL,
        binding_generation INTEGER NOT NULL CHECK (binding_generation > 0),
        chat_id            TEXT NOT NULL,
        seq                INTEGER NOT NULL CHECK (seq > 0),
        turn_id            TEXT NOT NULL,
        kind               TEXT NOT NULL CHECK (kind IN ('user', 'text', 'done', 'gap', 'refused', 'update')),
        body               TEXT NOT NULL CHECK (length(CAST(body AS BLOB)) <= 100000),
        recorded_at        INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, chat_id, seq),
        CHECK (kind <> 'refused' OR body = 'edit'),
        CHECK (kind <> 'update' OR json_valid(body))
      ) WITHOUT ROWID;
      INSERT INTO host_transcript_v15 (workspace_id, binding_generation, chat_id, seq, turn_id, kind, body, recorded_at)
        SELECT workspace_id, binding_generation, chat_id, seq, turn_id, kind, body, recorded_at FROM host_transcript;
      DROP TABLE host_transcript;
      ALTER TABLE host_transcript_v15 RENAME TO host_transcript;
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
    `,
  },
  {
    version: 16,
    name: "redacted sign-in terminal receipts",
    sql: `
      -- A provider sign-in terminal's writes carry what a person typed there,
      -- such as a code or a key, and one key press is one write: its digest
      -- gives it away. Once that terminal ends the host replaces each settled
      -- write receipt's digest with 64 zeros, which no request has, so a retry
      -- is refused as changed and never runs again. Nothing else of a receipt
      -- can change, and no receipt can be removed.
      DROP TRIGGER remote_receipts_identity_immutable;
      CREATE TRIGGER remote_receipts_identity_immutable
        BEFORE UPDATE OF operation_id, controller_id, host_id, profile_id, target_kind,
          repository_id, native_workspace_id, binding_generation, boot_id, accepted_at ON remote_receipts
        BEGIN SELECT RAISE(ABORT, 'A remote receipt''s identity cannot change'); END;
      CREATE TRIGGER remote_receipts_digest_redacted_only
        BEFORE UPDATE OF payload_digest ON remote_receipts
        WHEN NEW.payload_digest IS NOT OLD.payload_digest AND (NEW.payload_digest IS NOT '0000000000000000000000000000000000000000000000000000000000000000' OR OLD.state = 'accepted')
        BEGIN SELECT RAISE(ABORT, 'A remote receipt''s identity cannot change'); END;
      DROP TRIGGER remote_receipts_final;
      CREATE TRIGGER remote_receipts_final
        BEFORE UPDATE ON remote_receipts
        WHEN OLD.state <> 'accepted' AND NOT (NEW.payload_digest = '0000000000000000000000000000000000000000000000000000000000000000' AND NEW.state IS OLD.state
          AND NEW.outcome IS OLD.outcome AND NEW.recorded_at IS OLD.recorded_at)
        BEGIN SELECT RAISE(ABORT, 'A settled remote receipt cannot change'); END;
    `,
  },
  {
    version: 17,
    name: "relay recovery passes",
    sql: `
      -- 'recovery': a pass that outlives the room's registration. Its host
      -- restores it into a room registered again; it keeps the epoch the
      -- pass was signed under and the registration it was last restored
      -- into, never the pass or its signature. As in schema 8, SQLite cannot
      -- widen a CHECK in place, so the table is rebuilt in this migration's
      -- transaction with every row copied as it was and its triggers
      -- recreated, now also keeping a recovery pass's epoch fixed.
      CREATE TABLE host_relay_routes_v17 (
        room_id        TEXT NOT NULL,
        pass_id        TEXT NOT NULL,
        scope          TEXT NOT NULL CHECK (scope IN ('pairing', 'session', 'reentry', 'recovery')),
        expires_at     INTEGER NOT NULL CHECK (expires_at > 0),
        revoked        INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1)),
        controller_id  TEXT REFERENCES host_controllers(controller_id),
        invitation_id  TEXT,
        mode           TEXT CHECK (mode IN ('pair', 'reentry')),
        claimed_key    TEXT,
        deadline       INTEGER,
        issue_set      INTEGER NOT NULL DEFAULT 0 CHECK (issue_set >= 0 AND (scope <> 'pairing' OR issue_set = 0)),
        epoch          INTEGER CHECK (epoch > 0),
        restored_epoch INTEGER CHECK (restored_epoch > 0),
        PRIMARY KEY (room_id, pass_id),
        UNIQUE (room_id, invitation_id),
        CHECK ((scope = 'pairing' AND invitation_id IS NOT NULL AND mode IS NOT NULL
                 AND deadline IS NOT NULL AND deadline <= expires_at
                 AND (controller_id IS NULL OR claimed_key IS NOT NULL))
            OR (scope <> 'pairing' AND controller_id IS NOT NULL AND invitation_id IS NULL
                 AND mode IS NULL AND deadline IS NULL AND claimed_key IS NULL)),
        CHECK ((scope = 'recovery') = (epoch IS NOT NULL)),
        CHECK (scope = 'recovery' OR restored_epoch IS NULL)
      ) WITHOUT ROWID;
      INSERT INTO host_relay_routes_v17 (room_id, pass_id, scope, expires_at, revoked, controller_id, invitation_id, mode,
          claimed_key, deadline, issue_set)
        SELECT room_id, pass_id, scope, expires_at, revoked, controller_id, invitation_id, mode, claimed_key, deadline, issue_set
        FROM host_relay_routes;
      -- The revocation trigger lives on host_controllers but names this table; it is recreated unchanged.
      DROP TRIGGER host_relay_controller_revoked;
      DROP TABLE host_relay_routes;
      ALTER TABLE host_relay_routes_v17 RENAME TO host_relay_routes;
      CREATE TRIGGER host_relay_routes_fixed
        BEFORE UPDATE ON host_relay_routes WHEN
          OLD.revoked = 1 OR NEW.pass_id IS NOT OLD.pass_id OR NEW.room_id IS NOT OLD.room_id
          OR NEW.scope IS NOT OLD.scope OR NEW.invitation_id IS NOT OLD.invitation_id
          OR NEW.mode IS NOT OLD.mode OR NEW.expires_at IS NOT OLD.expires_at OR NEW.epoch IS NOT OLD.epoch
          OR (OLD.claimed_key IS NOT NULL AND NEW.claimed_key IS NOT OLD.claimed_key)
          OR (OLD.controller_id IS NOT NULL AND NEW.controller_id IS NOT OLD.controller_id)
          OR (NEW.claimed_key IS OLD.claimed_key AND NEW.controller_id IS OLD.controller_id AND NEW.deadline IS NOT OLD.deadline)
        BEGIN SELECT RAISE(ABORT, 'A relay route cannot be assigned again'); END;
      CREATE TRIGGER host_relay_issue_set_fixed BEFORE UPDATE OF issue_set ON host_relay_routes
        WHEN NEW.issue_set IS NOT OLD.issue_set
        BEGIN SELECT RAISE(ABORT, 'A relay pass cannot change generations'); END;
      CREATE TRIGGER host_relay_controller_revoked
        AFTER UPDATE OF revoked_at ON host_controllers WHEN NEW.revoked_at IS NOT NULL
        BEGIN
          UPDATE host_relay_routes SET revoked = 1
          WHERE controller_id = NEW.controller_id AND revoked = 0;
        END;
    `,
  },
  {
    version: 18,
    name: "device workspace visibility",
    sql: `
      ALTER TABLE host_controllers ADD COLUMN workspace_scope TEXT NOT NULL DEFAULT 'repository'
        CHECK (workspace_scope IN ('repository', 'created'));
      CREATE TRIGGER host_controller_workspace_scope_fixed BEFORE UPDATE OF workspace_scope ON host_controllers
        WHEN NEW.workspace_scope IS NOT OLD.workspace_scope
        BEGIN SELECT RAISE(ABORT, 'A paired device cannot change workspace scope'); END;
    `,
  },
  {
    version: 19,
    name: "repository preparation",
    sql: `
      -- The permission to bring repositories to this host, NULL for every
      -- controller until its owner gives it. It changes only by a new epoch,
      -- like the rest of the grant.
      --
      -- A receipt of an operation on the host itself is a 'repository' receipt
      -- whose repository_id is empty, which no approved repository can have.
      ALTER TABLE host_controllers ADD COLUMN preparation TEXT CHECK (preparation IS NULL OR json_valid(preparation));

      -- Access a controller has only because it brought the repository. Kept
      -- apart from what its owner granted, and gone with the permission.
      CREATE TABLE host_prepared_repositories (
        controller_id TEXT NOT NULL REFERENCES host_controllers(controller_id),
        repository_id TEXT NOT NULL REFERENCES host_repositories(repository_id),
        prepared_at   INTEGER NOT NULL,
        PRIMARY KEY (controller_id, repository_id)
      ) WITHOUT ROWID;
      CREATE TRIGGER host_prepared_repositories_permitted BEFORE INSERT ON host_prepared_repositories
        WHEN NOT EXISTS (SELECT 1 FROM host_controllers
          WHERE controller_id = NEW.controller_id AND revoked_at IS NULL AND preparation IS NOT NULL)
        BEGIN SELECT RAISE(ABORT, 'Prepared access needs the preparation permission'); END;
      CREATE TRIGGER host_prepared_repositories_follow AFTER UPDATE ON host_controllers
        WHEN NEW.revoked_at IS NOT NULL OR NEW.preparation IS NOT OLD.preparation
        BEGIN DELETE FROM host_prepared_repositories WHERE controller_id = NEW.controller_id; END;

      -- Where cloned repositories go. No row until the owner chooses.
      CREATE TABLE host_preparation_folder (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        folder    TEXT NOT NULL CHECK (substr(folder, 1, 1) = '/'),
        chosen_at INTEGER NOT NULL
      );

      -- The checkout a controller chose when several matched a source.
      CREATE TABLE host_repository_choices (
        controller_id TEXT NOT NULL REFERENCES host_controllers(controller_id),
        source        TEXT NOT NULL,
        repository_id TEXT NOT NULL REFERENCES host_repositories(repository_id),
        PRIMARY KEY (controller_id, source)
      ) WITHOUT ROWID;

      -- One row per clone, written before anything exists on disk. The folder
      -- identities let a later start remove what an interrupted clone left,
      -- and nothing else.
      CREATE TABLE host_repository_preparations (
        operation_id  TEXT PRIMARY KEY REFERENCES remote_receipts(operation_id),
        controller_id TEXT NOT NULL,
        repository_id TEXT NOT NULL UNIQUE,
        folder        TEXT NOT NULL CHECK (substr(folder, 1, 1) = '/'),
        state         TEXT NOT NULL CHECK (state IN ('cloning', 'publishing', 'approved', 'removed')),
        staging       TEXT,
        checkout      TEXT,
        started_at    INTEGER NOT NULL
      );
      CREATE TRIGGER host_repository_preparations_ended BEFORE UPDATE ON host_repository_preparations
        WHEN OLD.state IN ('approved', 'removed')
        BEGIN SELECT RAISE(ABORT, 'An ended preparation cannot change'); END;
    `,
  },
  {
    version: 20,
    name: "preparation changes within a grant epoch",
    sql: `
      -- The address a prepared repository was cloned from, so it stays while
      -- that address does. NULL for one prepared before this was recorded.
      ALTER TABLE host_prepared_repositories ADD COLUMN source TEXT;

      -- A turn, its prompts and its Stop belong to the grant epoch it started
      -- under. The permission to bring repositories changes nothing they rest
      -- on, so it alone changes without a new epoch.
      DROP TRIGGER host_controllers_epoch;
      CREATE TRIGGER host_controllers_epoch
        BEFORE UPDATE ON host_controllers
        WHEN NEW.grant_epoch <> OLD.grant_epoch + 1 AND NOT (
          NEW.grant_epoch = OLD.grant_epoch AND NEW.preparation IS NOT OLD.preparation AND NEW.repositories IS OLD.repositories
          AND NEW.expires_at IS OLD.expires_at AND NEW.revoked_at IS OLD.revoked_at)
        BEGIN SELECT RAISE(ABORT, 'A controller grant changes only by a new epoch'); END;

      -- Without the permission nothing it gave is left. New terms keep what
      -- they still allow, which only the host can compare.
      DROP TRIGGER host_prepared_repositories_follow;
      CREATE TRIGGER host_prepared_repositories_follow AFTER UPDATE ON host_controllers
        WHEN NEW.revoked_at IS NOT NULL OR NEW.preparation IS NULL
        BEGIN DELETE FROM host_prepared_repositories WHERE controller_id = NEW.controller_id; END;
    `,
  },
  {
    version: 21,
    name: "people, visibility and the prompt queue",
    sql: `
      -- ── Messages ──
      -- What became of every accepted prompt, for its receipt's answers.
      -- 'running': given to an agent, however that turn ended. It says
      -- nothing about the text, and may be deleted only once its receipt is.
      CREATE TABLE host_prompt_states (
        operation_id      TEXT PRIMARY KEY CHECK (operation_id = lower(operation_id)),
        -- NULL on a host nobody enrolled: the sender is then the device.
        sender_account    TEXT CHECK (sender_account = lower(sender_account)),
        sender_controller TEXT NOT NULL,
        state             TEXT NOT NULL CHECK (state IN ('queued', 'running', 'dropped')),
        turn_id           TEXT UNIQUE,
        CHECK (state <> 'queued' OR turn_id IS NULL),
        CHECK (state <> 'running' OR turn_id IS NOT NULL)
      ) WITHOUT ROWID;
      CREATE TRIGGER host_prompt_states_received BEFORE INSERT ON host_prompt_states
        WHEN NOT EXISTS (SELECT 1 FROM remote_receipts WHERE operation_id = NEW.operation_id)
          OR EXISTS (SELECT 1 FROM host_prompt_states WHERE operation_id = NEW.operation_id)
        BEGIN SELECT RAISE(ABORT, 'A prompt is recorded once, under its receipt'); END;
      -- A start that never reached the agent is dropped after it was 'running'.
      CREATE TRIGGER host_prompt_states_forward BEFORE UPDATE ON host_prompt_states
        WHEN NEW.operation_id IS NOT OLD.operation_id OR NEW.sender_account IS NOT OLD.sender_account
          OR NEW.sender_controller IS NOT OLD.sender_controller OR OLD.state = 'dropped' OR (OLD.state = 'running' AND NEW.state = 'queued')
          OR (NEW.state = 'running' AND OLD.state = 'running' AND NEW.turn_id IS NOT OLD.turn_id)
        BEGIN SELECT RAISE(ABORT, 'A prompt only moves forward'); END;
      CREATE TRIGGER host_prompt_states_kept BEFORE DELETE ON host_prompt_states
        WHEN EXISTS (SELECT 1 FROM remote_receipts WHERE operation_id = OLD.operation_id)
        BEGIN SELECT RAISE(ABORT, 'A prompt is known as long as its receipt'); END;

      -- The text of the prompts still waiting or running, in order. A row goes
      -- as soon as its prompt ends, in the same transaction as its state. One
      -- left with a turn after a restart was interrupted.
      CREATE TABLE host_prompt_queue (
        operation_id        TEXT PRIMARY KEY REFERENCES host_prompt_states(operation_id),
        workspace_id        TEXT NOT NULL,
        binding_generation  INTEGER NOT NULL CHECK (binding_generation > 0),
        repository_id       TEXT NOT NULL,
        native_workspace_id TEXT NOT NULL,
        chat_id             TEXT NOT NULL,
        -- Lowest first. A message that goes ahead of the others takes a lower one.
        position            INTEGER NOT NULL,
        grant_epoch         INTEGER NOT NULL CHECK (grant_epoch > 0),
        -- The mode and model it was sent with; NULL is the agent's own default.
        mode_id             TEXT,
        model_id            TEXT,
        prompt              TEXT NOT NULL CHECK (length(CAST(prompt AS BLOB)) BETWEEN 1 AND 100000),
        -- Set once it runs.
        turn_id             TEXT UNIQUE
      ) WITHOUT ROWID;
      CREATE UNIQUE INDEX host_prompt_queue_order ON host_prompt_queue
        (workspace_id, binding_generation, chat_id, position) WHERE turn_id IS NULL;
      CREATE UNIQUE INDEX host_prompt_queue_running ON host_prompt_queue
        (workspace_id, binding_generation, chat_id) WHERE turn_id IS NOT NULL;
      CREATE TRIGGER host_prompt_queue_fixed BEFORE UPDATE ON host_prompt_queue
        WHEN NEW.operation_id IS NOT OLD.operation_id OR NEW.workspace_id IS NOT OLD.workspace_id
          OR NEW.binding_generation IS NOT OLD.binding_generation OR NEW.repository_id IS NOT OLD.repository_id
          OR NEW.native_workspace_id IS NOT OLD.native_workspace_id OR NEW.chat_id IS NOT OLD.chat_id
          OR NEW.grant_epoch IS NOT OLD.grant_epoch OR NEW.mode_id IS NOT OLD.mode_id OR NEW.model_id IS NOT OLD.model_id
          OR NEW.prompt IS NOT OLD.prompt OR (OLD.turn_id IS NOT NULL AND NEW.turn_id IS NOT OLD.turn_id)
        BEGIN SELECT RAISE(ABORT, 'A waiting message keeps what was sent'); END;

      -- A chat whose waiting messages don't start until someone resumes it or
      -- sends to it, which removes the row. 'stopped': by the person named.
      -- 'away': by the host itself, which could not run for over a day (see
      -- host_running), so that no old message starts an agent on its own.
      CREATE TABLE host_prompt_pauses (
        workspace_id       TEXT NOT NULL,
        binding_generation INTEGER NOT NULL CHECK (binding_generation > 0),
        chat_id            TEXT NOT NULL,
        paused_account     TEXT CHECK (paused_account = lower(paused_account)),
        reason             TEXT NOT NULL CHECK (reason IN ('stopped', 'away')),
        paused_controller  TEXT,
        operation_id       TEXT REFERENCES remote_receipts(operation_id),
        PRIMARY KEY (workspace_id, binding_generation, chat_id),
        CHECK ((reason = 'stopped') = (paused_controller IS NOT NULL)),
        CHECK ((reason = 'stopped') = (operation_id IS NOT NULL)),
        CHECK (reason = 'stopped' OR paused_account IS NULL)
      ) WITHOUT ROWID;
      -- When this host last ran, written at most every five minutes.
      CREATE TABLE host_running (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        at        INTEGER NOT NULL
      );

      -- Whose sign-in each turn used, fixed when it starts. 'machine': the
      -- host's own, so it names nobody.
      CREATE TABLE host_turn_payers (
        turn_id  TEXT PRIMARY KEY CHECK (turn_id = lower(turn_id)),
        source   TEXT NOT NULL CHECK (source IN ('machine', 'personal', 'organization')),
        payer_id TEXT CHECK (payer_id = lower(payer_id)),
        provider TEXT NOT NULL CHECK (length(provider) BETWEEN 1 AND 64),
        revision INTEGER CHECK (revision > 0),
        CHECK ((source = 'machine') = (payer_id IS NULL))
      ) WITHOUT ROWID;
      CREATE TRIGGER host_turn_payers_fixed BEFORE UPDATE ON host_turn_payers
        BEGIN SELECT RAISE(ABORT, 'A turn keeps who paid for it'); END;
      CREATE TRIGGER host_turn_payers_kept BEFORE DELETE ON host_turn_payers
        BEGIN SELECT RAISE(ABORT, 'A turn keeps who paid for it'); END;

      -- Who sent each 'user' entry: a steer can share a turn with someone
      -- else's prompt. Beside the transcript, whose rows never change. An
      -- entry from before this has none. Kept as long as the transcript.
      CREATE TABLE host_transcript_senders (
        turn_id           TEXT NOT NULL,
        seq               INTEGER NOT NULL CHECK (seq > 0),
        operation_id      TEXT NOT NULL REFERENCES remote_receipts(operation_id),
        sender_account    TEXT CHECK (sender_account = lower(sender_account)),
        sender_controller TEXT NOT NULL,
        PRIMARY KEY (turn_id, seq)
      ) WITHOUT ROWID;
      CREATE TRIGGER host_transcript_senders_fixed BEFORE UPDATE ON host_transcript_senders
        BEGIN SELECT RAISE(ABORT, 'A message keeps its sender'); END;
      CREATE TRIGGER host_transcript_senders_kept BEFORE DELETE ON host_transcript_senders
        BEGIN SELECT RAISE(ABORT, 'A message keeps its sender'); END;

      -- ── People ──
      -- The one enrollment: the issuer key this host trusts, the last directory
      -- it signed for this host, and how old that is. No row: nobody enrolled it.
      CREATE TABLE host_directory (
        singleton    INTEGER PRIMARY KEY CHECK (singleton = 1),
        machine_id   TEXT NOT NULL CHECK (machine_id = lower(machine_id)),
        -- The control plane that signs it, as an origin: no path, query or login.
        -- A Dev preview is the one that has a path, always in this form.
        origin       TEXT NOT NULL CHECK (length(origin) BETWEEN 8 AND 300 AND origin = lower(origin)
          AND (origin GLOB 'https://?*' OR origin GLOB 'http://127.0.0.1:[0-9]*' OR origin GLOB 'http://localhost:[0-9]*' OR origin GLOB 'http://[[]::1]:[0-9]*')
          AND (substr(origin, 9) NOT GLOB '*[/?#@ ]*'
            OR (origin GLOB 'https://dev-api.zeros.build/p/zd-?*/[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'
              AND substr(origin, 31) NOT GLOB '*[^0-9a-z/-]*' AND length(origin) - length(replace(origin, '/', '')) = 5))),
        key_sequence INTEGER NOT NULL CHECK (key_sequence > 0),
        key          TEXT NOT NULL CHECK (length(key) = 43),
        revision     INTEGER CHECK (revision > 0),
        document     TEXT CHECK (json_valid(document) AND length(CAST(document AS BLOB)) <= 2097152),
        -- NULL: unknown, so it counts as over until the host is answered again.
        age_ms       INTEGER CHECK (age_ms >= 0),
        age_at       INTEGER,
        enrolled_at  INTEGER NOT NULL,
        CHECK ((revision IS NULL) = (document IS NULL)),
        CHECK ((age_ms IS NULL) = (age_at IS NULL))
      );
      CREATE TRIGGER host_directory_forward BEFORE UPDATE ON host_directory
        WHEN NEW.machine_id IS NOT OLD.machine_id OR NEW.origin IS NOT OLD.origin OR NEW.enrolled_at IS NOT OLD.enrolled_at OR NEW.key_sequence < OLD.key_sequence
          OR (NEW.key_sequence = OLD.key_sequence AND NEW.key IS NOT OLD.key)
          OR (OLD.revision IS NOT NULL AND (NEW.revision IS NULL OR NEW.revision < OLD.revision))
        BEGIN SELECT RAISE(ABORT, 'A directory and its key never go back'); END;
      CREATE TRIGGER host_directory_not_replaced BEFORE INSERT ON host_directory
        WHEN EXISTS (SELECT 1 FROM host_directory)
        BEGIN SELECT RAISE(ABORT, 'This host is already enrolled'); END;
      -- Without a directory each grant means what it says again, for every
      -- workspace in the repository. So each device's access ends first.
      CREATE TRIGGER host_directory_released BEFORE DELETE ON host_directory
        WHEN EXISTS (SELECT 1 FROM host_controllers WHERE revoked_at IS NULL)
        BEGIN SELECT RAISE(ABORT, 'End every device''s access before this host is released'); END;

      -- Device keys a directory here ever listed. Only one of these can have been
      -- removed; any other is new, and its app must keep what it saved.
      CREATE TABLE host_directory_devices (
        device_key TEXT PRIMARY KEY CHECK (length(device_key) = 43),
        listed_at  INTEGER NOT NULL
      ) WITHOUT ROWID;

      -- The last name this host knew for each account it met, kept after that
      -- person leaves, so what they made, own or wrote can still be read.
      CREATE TABLE host_people (
        account_id TEXT PRIMARY KEY CHECK (account_id = lower(account_id)),
        name       TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 200)
      ) WITHOUT ROWID;

      -- The project each repository's workspaces belong to. An unplaced one is
      -- in none. A personal machine has no projects and needs no rows here.
      CREATE TABLE host_repository_projects (
        repository_id TEXT PRIMARY KEY REFERENCES host_repositories(repository_id),
        project_id    TEXT NOT NULL CHECK (project_id = lower(project_id)),
        placed_at     INTEGER NOT NULL
      ) WITHOUT ROWID;

      -- The GitHub repository the host's owner said this is. Never read from Git's
      -- own settings, which anything running in a checkout can change.
      CREATE TABLE host_repository_github (
        repository_id TEXT PRIMARY KEY REFERENCES host_repositories(repository_id),
        project       TEXT NOT NULL CHECK (length(project) BETWEEN 3 AND 140 AND project GLOB '[A-Za-z0-9]*/?*'
          AND project NOT GLOB '*[^A-Za-z0-9._/-]*' AND project NOT GLOB '*/*/*'),
        confirmed_at  INTEGER NOT NULL
      ) WITHOUT ROWID;

      -- Who made, owns and may see a workspace, written with the workspace's
      -- reservation. Enrolling a personal machine writes one for every workspace
      -- it has, owned by its owner, in the same transaction. On an organization's
      -- machine a workspace without a row is seen by nobody.
      CREATE TABLE remote_workspace_access (
        workspace_id       TEXT PRIMARY KEY CHECK (workspace_id = lower(workspace_id)),
        creator_account    TEXT NOT NULL CHECK (creator_account = lower(creator_account)),
        -- NULL when the host's administrator assigned one made before enrollment.
        creator_controller TEXT REFERENCES host_controllers(controller_id),
        owner_account      TEXT NOT NULL CHECK (owner_account = lower(owner_account)),
        owner_revision     INTEGER NOT NULL DEFAULT 1 CHECK (owner_revision > 0),
        visibility         TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'shared', 'project')),
        -- The workspace's revision when its visibility last changed, so a new
        -- owner is no new access for the people in its project.
        visible_since      INTEGER NOT NULL DEFAULT 1 CHECK (visible_since > 0),
        revision           INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0)
      ) WITHOUT ROWID;
      CREATE TRIGGER remote_workspace_access_forward BEFORE UPDATE ON remote_workspace_access
        WHEN NEW.workspace_id IS NOT OLD.workspace_id OR NEW.creator_account IS NOT OLD.creator_account
          OR NEW.creator_controller IS NOT OLD.creator_controller OR NEW.revision <> OLD.revision + 1
          OR NEW.owner_revision <> OLD.owner_revision + (NEW.owner_account IS NOT OLD.owner_account)
        BEGIN SELECT RAISE(ABORT, 'A workspace''s access changes one revision at a time'); END;
      -- Releasing the host forgets whose each one was, so it can be enrolled again.
      CREATE TRIGGER remote_workspace_access_kept BEFORE DELETE ON remote_workspace_access
        WHEN EXISTS (SELECT 1 FROM host_directory)
        BEGIN SELECT RAISE(ABORT, 'A workspace keeps its owner'); END;
      -- 'since': the workspace's revision when this person was added, so being
      -- removed and added again is never the same access.
      CREATE TABLE remote_workspace_shares (
        workspace_id TEXT NOT NULL REFERENCES remote_workspace_access(workspace_id),
        account_id   TEXT NOT NULL CHECK (account_id = lower(account_id)),
        since        INTEGER NOT NULL CHECK (since > 0),
        PRIMARY KEY (workspace_id, account_id)
      ) WITHOUT ROWID;

      -- ── What a device may change or see beyond its grant ──
      -- Branches, tags and stashes a workspace made, on every host. The
      -- repository shares them between all its worktrees, so anything not here
      -- is the host owner's. A stash is named by its commit, never its place.
      CREATE TABLE host_workspace_refs (
        repository_id TEXT NOT NULL REFERENCES host_repositories(repository_id),
        kind          TEXT NOT NULL CHECK (kind IN ('branch', 'tag', 'stash')),
        name          TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 1024),
        workspace_id  TEXT NOT NULL,
        recorded_at   INTEGER NOT NULL,
        PRIMARY KEY (repository_id, kind, name),
        CHECK (kind <> 'stash' OR (length(name) IN (40, 64) AND name NOT GLOB '*[^0-9a-f]*'))
      ) WITHOUT ROWID;
      CREATE INDEX host_workspace_refs_of ON host_workspace_refs (workspace_id);

      -- What the host's owner accepted for one device, in words newer than the
      -- ones it was paired under. No row: it keeps what it had. 'wording' is
      -- the version of the text they were shown.
      CREATE TABLE host_device_consents (
        controller_id TEXT NOT NULL REFERENCES host_controllers(controller_id),
        consent       TEXT NOT NULL CHECK (consent IN ('untracked-files', 'full-terminal')),
        wording       INTEGER NOT NULL CHECK (wording > 0),
        accepted_at   INTEGER NOT NULL,
        PRIMARY KEY (controller_id, consent)
      ) WITHOUT ROWID;
      CREATE TRIGGER host_device_consents_paired BEFORE INSERT ON host_device_consents
        WHEN NOT EXISTS (SELECT 1 FROM host_controllers WHERE controller_id = NEW.controller_id AND revoked_at IS NULL)
        BEGIN SELECT RAISE(ABORT, 'Only a paired device can be allowed more'); END;
      CREATE TRIGGER host_device_consents_follow AFTER UPDATE OF revoked_at ON host_controllers WHEN NEW.revoked_at IS NOT NULL
        BEGIN DELETE FROM host_device_consents WHERE controller_id = NEW.controller_id; END;

      -- The one SSH key a personal host's owner named for cloning.
      CREATE TABLE host_clone_key (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        file      TEXT NOT NULL CHECK (length(file) BETWEEN 2 AND 4096),
        chosen_at INTEGER NOT NULL
      );
    `,
  },
  {
    version: 22,
    name: "personal projects on a paired device",
    sql: `
      CREATE TABLE host_personal_projects (
        controller_id TEXT PRIMARY KEY REFERENCES host_controllers(controller_id),
        machine_id TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        capabilities TEXT NOT NULL CHECK (json_valid(capabilities) AND json_type(capabilities) = 'array'
          AND json_array_length(capabilities) BETWEEN 1 AND 7),
        confirmed_at INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE TRIGGER host_personal_projects_follow AFTER UPDATE OF revoked_at, repositories ON host_controllers
        WHEN NEW.revoked_at IS NOT NULL OR NEW.repositories IS NOT OLD.repositories
        BEGIN
          DELETE FROM host_personal_projects WHERE controller_id = NEW.controller_id AND (
            NEW.revoked_at IS NOT NULL OR NOT EXISTS (
              SELECT 1 FROM json_each(NEW.repositories) grant_row WHERE NOT EXISTS (
                SELECT value FROM json_each(host_personal_projects.capabilities)
                EXCEPT SELECT value FROM json_each(grant_row.value)
              )
            )
          );
        END;
      CREATE TRIGGER host_personal_projects_release AFTER DELETE ON host_directory
        BEGIN DELETE FROM host_personal_projects; END;
      -- A removed device cannot regain this choice by being listed again.
      CREATE TRIGGER host_personal_projects_listed AFTER UPDATE OF document ON host_directory
        BEGIN
          DELETE FROM host_personal_projects
          WHERE machine_id IS NOT NEW.machine_id OR machine_id IS NOT json_extract(NEW.document, '$.machine.machineId')
            OR owner_id IS NOT json_extract(NEW.document, '$.machine.ownerId')
            OR json_extract(NEW.document, '$.machine.kind') IS NOT 'personal'
            OR NOT EXISTS (SELECT 1 FROM host_controllers c, json_each(NEW.document, '$.members[0].devices') d
              WHERE c.controller_id = host_personal_projects.controller_id AND c.device_key = d.value);
        END;
    `,
  },
  {
    version: 23,
    name: "relay certificate generations in Alpha",
    sql: `
      CREATE TABLE host_relay_generations_23 (
        environment TEXT NOT NULL CHECK (environment IN ('dev', 'staging', 'alpha')),
        room_id TEXT NOT NULL,
        generation INTEGER NOT NULL CHECK (generation BETWEEN 1 AND 4294967295),
        issued_at INTEGER NOT NULL CHECK (issued_at >= 0),
        PRIMARY KEY (environment, room_id)
      ) STRICT, WITHOUT ROWID;
      INSERT INTO host_relay_generations_23 SELECT environment, room_id, generation, issued_at FROM host_relay_generations;
      DROP TABLE host_relay_generations;
      ALTER TABLE host_relay_generations_23 RENAME TO host_relay_generations;
    `,
  },
  {
    version: 24,
    name: "connections paused by Zeros",
    // Since when. NULL: they are not.
    sql: `ALTER TABLE host_directory ADD COLUMN paused_at INTEGER;`,
  },
  {
    version: 25,
    name: "work that agents elsewhere hand over",
    sql: `
      -- One row for each piece of work, by the number its sender gave it. Its text is never here.
      CREATE TABLE host_handovers (
        handover_id  TEXT PRIMARY KEY CHECK (handover_id = lower(handover_id)),
        -- SHA-256 of the exact document, so a person's yes counts for what they saw.
        digest       TEXT NOT NULL CHECK (length(digest) = 64),
        account_id   TEXT NOT NULL,
        chain_id     TEXT NOT NULL,
        arrived_at   INTEGER NOT NULL,
        -- Set once it begins: the chat it went to, and the message that carries it.
        chat_id      TEXT,
        operation_id TEXT UNIQUE,
        -- The workspace this host made for it, from before its chat begins.
        workspace_id TEXT,
        -- 1 once a person wrote in that chat after it.
        person_since INTEGER NOT NULL DEFAULT 0 CHECK (person_since IN (0, 1)),
        CHECK ((chat_id IS NULL) = (operation_id IS NULL))
      ) WITHOUT ROWID;
      CREATE INDEX host_handovers_arrived ON host_handovers (account_id, arrived_at);
      CREATE INDEX host_handovers_chain ON host_handovers (chain_id) WHERE chat_id IS NOT NULL;
      CREATE INDEX host_handovers_chat ON host_handovers (chat_id) WHERE chat_id IS NOT NULL;
      CREATE TRIGGER host_handovers_once BEFORE UPDATE ON host_handovers
        WHEN NEW.handover_id IS NOT OLD.handover_id OR NEW.digest IS NOT OLD.digest OR NEW.account_id IS NOT OLD.account_id
          OR NEW.chain_id IS NOT OLD.chain_id OR (OLD.chat_id IS NOT NULL AND (NEW.chat_id IS NOT OLD.chat_id OR NEW.operation_id IS NOT OLD.operation_id))
          OR (OLD.workspace_id IS NOT NULL AND NEW.workspace_id IS NOT OLD.workspace_id)
        BEGIN SELECT RAISE(ABORT, 'Handed over work begins once'); END;
      -- Chats whose turn a person stopped, until one writes there. The queue forgets a Stop that held nothing back.
      CREATE TABLE host_stopped_chats (chat_id TEXT PRIMARY KEY) WITHOUT ROWID;
    `,
  },
  {
    version: 26,
    name: "what each person lets agents elsewhere start",
    sql: `
      CREATE TABLE host_automation (
        account_id    TEXT PRIMARY KEY,
        setting       TEXT NOT NULL CHECK (json_valid(setting)),
        -- The app that chose it last. Work that Zeros' server passes on has no more rights than this app.
        controller_id TEXT NOT NULL,
        chosen_at     INTEGER NOT NULL
      ) WITHOUT ROWID;
      -- "Every repository, also those you add later" stays while the list names no device of the owner, as when they may not
      -- connect computers for a time. It gives nothing then, and the server never lists a removed device again.
      DROP TRIGGER host_personal_projects_listed;
      CREATE TRIGGER host_personal_projects_listed AFTER UPDATE OF document ON host_directory
        BEGIN
          DELETE FROM host_personal_projects
          WHERE machine_id IS NOT NEW.machine_id OR machine_id IS NOT json_extract(NEW.document, '$.machine.machineId')
            OR owner_id IS NOT json_extract(NEW.document, '$.machine.ownerId')
            OR json_extract(NEW.document, '$.machine.kind') IS NOT 'personal';
        END;
    `,
  },
  {
    version: 27,
    name: "how far agents have handed work on",
    sql: `
      -- Set when the work begins, and empty for what began before this version.
      ALTER TABLE host_handovers ADD COLUMN depth INTEGER CHECK (depth BETWEEN 1 AND 3);
      ALTER TABLE host_handovers ADD COLUMN hand_ons INTEGER CHECK (hand_ons > 0);
      ALTER TABLE host_handovers ADD COLUMN person_at INTEGER;
      -- The chat elsewhere in which the person wrote. Empty: they wrote in this one, later.
      ALTER TABLE host_handovers ADD COLUMN began_in TEXT CHECK (json_valid(began_in));
      -- The computer whose chat sent it, from its arrival on. Empty for Cloud.
      ALTER TABLE host_handovers ADD COLUMN sent_from TEXT;
      -- When each person last wrote in a chat here.
      CREATE TABLE host_chat_people (
        chat_id    TEXT NOT NULL,
        account_id TEXT NOT NULL,
        wrote_at   INTEGER NOT NULL,
        PRIMARY KEY (chat_id, account_id)
      ) WITHOUT ROWID;
    `,
  },
  {
    version: 28,
    name: "work that agents hand over through Zeros",
    sql: `
      -- One row for each piece of work Zeros' server offered, by its number. The document itself is never here:
      -- Zeros sends it again with a person's answer, and its digest has to match.
      CREATE TABLE host_server_handovers (
        handover_id TEXT PRIMARY KEY CHECK (handover_id = lower(handover_id)),
        digest      TEXT NOT NULL CHECK (length(digest) = 64),
        arrived_at  INTEGER NOT NULL,
        -- By this host's own clock: after it, a person's answer is too late.
        deadline    INTEGER NOT NULL,
        -- While it asks: this host's number for the question, saved before the question goes out, and since when.
        challenge   TEXT,
        asked_at    INTEGER,
        -- Its newest report, numbered, and the newest that Zeros confirmed.
        counter     INTEGER NOT NULL DEFAULT 0,
        state       TEXT,
        report      TEXT CHECK (report IS NULL OR json_valid(report)),
        sent        INTEGER NOT NULL DEFAULT 0,
        CHECK ((report IS NULL) = (counter = 0) AND (state IS NULL) = (counter = 0))
      ) WITHOUT ROWID;
      CREATE INDEX host_server_handovers_unsent ON host_server_handovers (arrived_at) WHERE counter > sent;
      CREATE INDEX host_server_handovers_open ON host_server_handovers (state, deadline);
    `,
  },
  {
    version: 29,
    name: "work that its sender stopped",
    sql: `
      -- When the agent that handed it over stopped it. Nothing of it starts after that, however a yes comes.
      ALTER TABLE host_handovers ADD COLUMN stopped_at INTEGER;
    `,
  },
  {
    version: 30,
    name: "work that agents here hand to other computers",
    sql: `
      -- One row for each piece of work, by its number and in the order it went out. Its text is never here.
      CREATE TABLE host_sent_work (
        handover_id  TEXT PRIMARY KEY CHECK (handover_id = lower(handover_id)),
        -- SHA-256 of where it goes and its text: the same number never stands for other work.
        digest       TEXT NOT NULL CHECK (length(digest) = 64),
        account_id   TEXT NOT NULL,
        chat_id      TEXT NOT NULL,
        computer_id  TEXT NOT NULL,
        -- The rest of its document, so that asking again sends the same one.
        numbers      TEXT NOT NULL CHECK (json_valid(numbers)),
        sent_at      INTEGER NOT NULL,
        -- Where it began there.
        workspace_id TEXT,
        to_chat_id   TEXT,
        declined     INTEGER NOT NULL DEFAULT 0 CHECK (declined IN (0, 1)),
        CHECK ((workspace_id IS NULL) = (to_chat_id IS NULL))
      );
      CREATE INDEX host_sent_work_chat ON host_sent_work (chat_id);
      CREATE INDEX host_sent_work_sent ON host_sent_work (sent_at);
    `,
  },
  {
    version: 31,
    name: "why handed over work ended",
    sql: `
      -- Nobody stopped it and it isn't done: its person lost access, didn't answer in time, or its turn was cut off otherwise.
      ALTER TABLE host_handovers ADD COLUMN cut_off TEXT CHECK (cut_off IN ('no-access', 'unanswered', 'other'));
      -- Where it would begin, so that its question ends once the person may not run agents there any more.
      ALTER TABLE host_handovers ADD COLUMN goal TEXT CHECK (goal IS NULL OR json_valid(goal));
    `,
  },
  {
    version: 32,
    name: "GitHub for git and gh in a person's name",
    sql: `
      -- A person's word for one repository, as their device signed it. Zeros' server decides at each use whether it still counts.
      CREATE TABLE host_github_standing (
        project    TEXT PRIMARY KEY COLLATE NOCASE,
        device_key TEXT NOT NULL CHECK (length(device_key) = 43),
        payload    TEXT NOT NULL CHECK (json_valid(payload)),
        signature  TEXT NOT NULL,
        signed_at  INTEGER NOT NULL,
        answer     TEXT
      );
    `,
  },
  {
    version: 33,
    name: "the permission mode each person last chose for an agent",
    sql: `
      CREATE TABLE host_person_modes (
        account_id TEXT NOT NULL,
        provider   TEXT NOT NULL,
        mode_id    TEXT NOT NULL,
        PRIMARY KEY (account_id, provider)
      ) WITHOUT ROWID;
    `,
  },
  {
    version: 34,
    name: "what people allowed their agents for longer than once",
    sql: `
      CREATE TABLE host_kept_approvals (
        approval_id   TEXT PRIMARY KEY,
        account_id    TEXT NOT NULL,
        repository_id TEXT NOT NULL REFERENCES host_repositories(repository_id),
        provider      TEXT NOT NULL,
        -- Only in this chat, whose workspace is named too. Without them, in the whole repository.
        workspace_id  TEXT,
        chat_id       TEXT,
        rule          TEXT NOT NULL CHECK (json_valid(rule)),
        -- What it allows, as the person sees it when they look.
        shown         TEXT NOT NULL,
        -- The device they said it on.
        controller_id TEXT NOT NULL,
        kept_at       INTEGER NOT NULL,
        CHECK ((workspace_id IS NULL) = (chat_id IS NULL))
      );
      CREATE INDEX host_kept_approvals_of ON host_kept_approvals (account_id, repository_id, provider);
      -- It lasts no longer than the full terminal of that device, which ends with the device, the workspace of its chat, or the repository.
      CREATE TRIGGER host_kept_approvals_consent AFTER DELETE ON host_device_consents WHEN OLD.consent = 'full-terminal'
        BEGIN DELETE FROM host_kept_approvals WHERE controller_id = OLD.controller_id; END;
      CREATE TRIGGER host_kept_approvals_workspace AFTER INSERT ON remote_workspace_retirements
        BEGIN DELETE FROM host_kept_approvals WHERE workspace_id = NEW.workspace_id; END;
      CREATE TRIGGER host_kept_approvals_repository AFTER UPDATE OF retired_at ON host_repositories WHEN NEW.retired_at IS NOT NULL
        BEGIN DELETE FROM host_kept_approvals WHERE repository_id = NEW.repository_id; END;
    `,
  },
  {
    version: 35,
    name: "the effort and speed a waiting message was sent with",
    sql: `
      -- NULL is as its provider starts the model.
      ALTER TABLE host_prompt_queue ADD COLUMN effort TEXT;
      ALTER TABLE host_prompt_queue ADD COLUMN speed TEXT CHECK (speed IN ('fast', 'ultrafast'));
      DROP TRIGGER host_prompt_queue_fixed;
      CREATE TRIGGER host_prompt_queue_fixed BEFORE UPDATE ON host_prompt_queue
        WHEN NEW.operation_id IS NOT OLD.operation_id OR NEW.workspace_id IS NOT OLD.workspace_id
          OR NEW.binding_generation IS NOT OLD.binding_generation OR NEW.repository_id IS NOT OLD.repository_id
          OR NEW.native_workspace_id IS NOT OLD.native_workspace_id OR NEW.chat_id IS NOT OLD.chat_id
          OR NEW.grant_epoch IS NOT OLD.grant_epoch OR NEW.mode_id IS NOT OLD.mode_id OR NEW.model_id IS NOT OLD.model_id
          OR NEW.effort IS NOT OLD.effort OR NEW.speed IS NOT OLD.speed
          OR NEW.prompt IS NOT OLD.prompt OR (OLD.turn_id IS NOT NULL AND NEW.turn_id IS NOT OLD.turn_id)
        BEGIN SELECT RAISE(ABORT, 'A waiting message keeps what was sent'); END;
    `,
  },
  {
    version: 36,
    name: "the codes an invitation gave",
    sql: `
      ALTER TABLE host_relay_routes ADD COLUMN offers INTEGER NOT NULL DEFAULT 0 CHECK (offers >= 0);
      CREATE TRIGGER host_relay_offers_counted BEFORE UPDATE OF offers ON host_relay_routes
        WHEN NEW.offers < OLD.offers
        BEGIN SELECT RAISE(ABORT, 'An invitation cannot give a code again'); END;
    `,
  },
  {
    version: 37,
    name: "work elsewhere whose end its chat hears",
    sql: `
      -- The message of the turn that sent it, and the ID that its agent has for the chat there.
      ALTER TABLE host_sent_work ADD COLUMN sent_in TEXT;
      ALTER TABLE host_sent_work ADD COLUMN session_id TEXT;
      -- open: it goes on there. over: it ended, and its chat isn't told yet. held: the same, too often without a person.
      -- closed: its agent knows, or nobody will be told. Empty: nobody could tell it, as before this version.
      ALTER TABLE host_sent_work ADD COLUMN follow TEXT CHECK (follow IN ('open', 'over', 'held', 'closed'));
      ALTER TABLE host_sent_work ADD COLUMN ended TEXT CHECK (ended IN ('completed', 'failed'));
      ALTER TABLE host_sent_work ADD COLUMN ended_at INTEGER;
      -- When this host last heard that it goes on, and once it is closed, since when.
      ALTER TABLE host_sent_work ADD COLUMN heard_at INTEGER;
      -- The message that told its agent.
      ALTER TABLE host_sent_work ADD COLUMN told_in TEXT;
      CREATE INDEX host_sent_work_follow ON host_sent_work (follow) WHERE follow IN ('open', 'over', 'held');
      CREATE INDEX host_sent_work_sent_in ON host_sent_work (sent_in) WHERE sent_in IS NOT NULL;
      CREATE INDEX host_sent_work_told_in ON host_sent_work (told_in) WHERE told_in IS NOT NULL;
      -- The messages that tell an agent here that work elsewhere is over, with the numbers of the turn that each one began.
      CREATE TABLE host_results_told (
        operation_id TEXT PRIMARY KEY,
        chat_id      TEXT NOT NULL,
        account_id   TEXT NOT NULL,
        hand_ons     INTEGER NOT NULL CHECK (hand_ons > 0),
        person_at    INTEGER NOT NULL,
        -- As in host_handovers: the chat elsewhere in which the person wrote.
        began_in     TEXT CHECK (began_in IS NULL OR json_valid(began_in)),
        told_at      INTEGER NOT NULL,
        cut_off      TEXT CHECK (cut_off IN ('no-access', 'unanswered', 'other'))
      ) WITHOUT ROWID;
      CREATE INDEX host_results_told_chat ON host_results_told (chat_id);
      CREATE INDEX host_results_told_at ON host_results_told (told_at);
    `,
  },
  {
    version: 38,
    name: "chats that went on from an earlier point",
    sql: `
      -- What a person took back stays in the transcript, which only grows, and is left out of what is read from it.
      CREATE TABLE host_chat_rewinds (
        rewind_id          TEXT PRIMARY KEY CHECK (rewind_id = lower(rewind_id)),
        workspace_id       TEXT NOT NULL,
        binding_generation INTEGER NOT NULL CHECK (binding_generation > 0),
        chat_id            TEXT NOT NULL,
        from_seq           INTEGER NOT NULL CHECK (from_seq > 0),
        to_seq             INTEGER NOT NULL CHECK (to_seq >= from_seq),
        account_id         TEXT,
        controller_id      TEXT NOT NULL,
        of_others          INTEGER NOT NULL CHECK (of_others IN (0, 1)),
        rewound_at         INTEGER NOT NULL,
        undone_at          INTEGER
      );
      CREATE INDEX host_chat_rewinds_of ON host_chat_rewinds (workspace_id, chat_id, binding_generation);
      CREATE TRIGGER host_chat_rewinds_fixed BEFORE UPDATE ON host_chat_rewinds
        WHEN OLD.undone_at IS NOT NULL OR NEW.undone_at IS NULL OR NEW.rewind_id <> OLD.rewind_id OR NEW.workspace_id <> OLD.workspace_id OR
          NEW.binding_generation <> OLD.binding_generation OR NEW.chat_id <> OLD.chat_id OR NEW.from_seq <> OLD.from_seq OR NEW.to_seq <> OLD.to_seq OR
          NEW.account_id IS NOT OLD.account_id OR NEW.controller_id <> OLD.controller_id OR NEW.of_others <> OLD.of_others OR NEW.rewound_at <> OLD.rewound_at
        BEGIN SELECT RAISE(ABORT, 'Going back can only be undone, once'); END;
      CREATE TRIGGER host_chat_rewinds_kept BEFORE DELETE ON host_chat_rewinds
        BEGIN SELECT RAISE(ABORT, 'Going back stays in the record'); END;
    `,
  },
  {
    version: 39,
    name: "files that came with a message",
    sql: `
      -- The files themselves lie in their workspace, below .context/attachments/.
      CREATE TABLE host_attachments (
        attachment_id      TEXT PRIMARY KEY CHECK (attachment_id = lower(attachment_id)),
        workspace_id       TEXT NOT NULL,
        binding_generation INTEGER NOT NULL CHECK (binding_generation > 0),
        sender_account     TEXT CHECK (sender_account = lower(sender_account)),
        sender_controller  TEXT NOT NULL,
        -- As people see it, and as the disk has it.
        name               TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 255),
        file               TEXT NOT NULL CHECK (length(file) BETWEEN 1 AND 81),
        mime_type          TEXT NOT NULL CHECK (length(mime_type) BETWEEN 3 AND 128),
        size               INTEGER NOT NULL CHECK (size BETWEEN 0 AND 100000000),
        digest             TEXT NOT NULL CHECK (length(digest) = 64),
        -- 1 once the whole file is there.
        placed             INTEGER NOT NULL DEFAULT 0 CHECK (placed IN (0, 1)),
        -- Since when no message names it. NULL: one does.
        unsent_since       INTEGER
      ) WITHOUT ROWID;
      CREATE INDEX host_attachments_workspace ON host_attachments (workspace_id);
      -- One file can belong to more than one message: to the one that was taken back, and to the one that replaced it.
      CREATE TABLE host_prompt_attachments (
        operation_id  TEXT NOT NULL CHECK (operation_id = lower(operation_id)),
        position      INTEGER NOT NULL CHECK (position >= 0),
        attachment_id TEXT NOT NULL REFERENCES host_attachments(attachment_id),
        PRIMARY KEY (operation_id, position),
        UNIQUE (operation_id, attachment_id)
      ) WITHOUT ROWID;
      CREATE INDEX host_prompt_attachments_file ON host_prompt_attachments (attachment_id);
      -- Such a message can have no words. Otherwise as versions 21 and 35 made it: SQLite can't change a column's check.
      CREATE TABLE host_prompt_queue_39 (
        operation_id        TEXT PRIMARY KEY REFERENCES host_prompt_states(operation_id),
        workspace_id        TEXT NOT NULL,
        binding_generation  INTEGER NOT NULL CHECK (binding_generation > 0),
        repository_id       TEXT NOT NULL,
        native_workspace_id TEXT NOT NULL,
        chat_id             TEXT NOT NULL,
        position            INTEGER NOT NULL,
        grant_epoch         INTEGER NOT NULL CHECK (grant_epoch > 0),
        mode_id             TEXT,
        model_id            TEXT,
        prompt              TEXT NOT NULL CHECK (length(CAST(prompt AS BLOB)) <= 100000),
        turn_id             TEXT UNIQUE,
        effort              TEXT,
        speed               TEXT CHECK (speed IN ('fast', 'ultrafast'))
      ) WITHOUT ROWID;
      INSERT INTO host_prompt_queue_39 SELECT * FROM host_prompt_queue;
      DROP TABLE host_prompt_queue;
      ALTER TABLE host_prompt_queue_39 RENAME TO host_prompt_queue;
      CREATE UNIQUE INDEX host_prompt_queue_order ON host_prompt_queue
        (workspace_id, binding_generation, chat_id, position) WHERE turn_id IS NULL;
      CREATE UNIQUE INDEX host_prompt_queue_running ON host_prompt_queue
        (workspace_id, binding_generation, chat_id) WHERE turn_id IS NOT NULL;
      CREATE TRIGGER host_prompt_queue_fixed BEFORE UPDATE ON host_prompt_queue
        WHEN NEW.operation_id IS NOT OLD.operation_id OR NEW.workspace_id IS NOT OLD.workspace_id
          OR NEW.binding_generation IS NOT OLD.binding_generation OR NEW.repository_id IS NOT OLD.repository_id
          OR NEW.native_workspace_id IS NOT OLD.native_workspace_id OR NEW.chat_id IS NOT OLD.chat_id
          OR NEW.grant_epoch IS NOT OLD.grant_epoch OR NEW.mode_id IS NOT OLD.mode_id OR NEW.model_id IS NOT OLD.model_id
          OR NEW.effort IS NOT OLD.effort OR NEW.speed IS NOT OLD.speed
          OR NEW.prompt IS NOT OLD.prompt OR (OLD.turn_id IS NOT NULL AND NEW.turn_id IS NOT OLD.turn_id)
        BEGIN SELECT RAISE(ABORT, 'A waiting message keeps what was sent'); END;
    `,
  },
  {
    version: 40,
    name: "relay certificate generations in Production",
    sql: `
      CREATE TABLE host_relay_generations_next (
        environment TEXT NOT NULL CHECK (environment IN ('dev', 'staging', 'alpha', 'production')),
        room_id TEXT NOT NULL,
        generation INTEGER NOT NULL CHECK (generation BETWEEN 1 AND 4294967295),
        issued_at INTEGER NOT NULL CHECK (issued_at >= 0),
        PRIMARY KEY (environment, room_id)
      ) STRICT, WITHOUT ROWID;
      INSERT INTO host_relay_generations_next SELECT environment, room_id, generation, issued_at FROM host_relay_generations;
      DROP TABLE host_relay_generations;
      ALTER TABLE host_relay_generations_next RENAME TO host_relay_generations;
    `,
  },
  {
    version: 41,
    name: "waiting messages that a running turn took",
    sql: `
      -- Such a message begins no turn of its own, so its state is 'dropped', and this names the turn that has it.
      ALTER TABLE host_prompt_states ADD COLUMN joined_turn TEXT CHECK (joined_turn IS NULL OR state = 'dropped');
    `,
  },
]);

/** Commit before signing. A crash after allocation skips a number, never
 * reusing a generation for a different key after a process restart. */
export function reserveRelayGeneration(db: Database.Database, room: Room, now: number): number {
  if (db.inTransaction) throw new Error("relay-generation-not-durable");
  const row = db.prepare(`
    INSERT INTO host_relay_generations (environment, room_id, generation, issued_at)
    VALUES (?, ?, 1, ?)
    ON CONFLICT (environment, room_id) DO UPDATE SET
      generation = generation + 1, issued_at = excluded.issued_at
    WHERE issued_at <= excluded.issued_at AND generation < 4294967295
    RETURNING generation
  `).get(room.environment, room.roomId, now) as { generation: number } | undefined;
  if (!row) throw new Error("relay-generation-unavailable");
  return row.generation;
}

/** The host's migrations, in order. A shipped migration never changes: a
 * database that already applied it would never see the change. */
export function hostMigrations(): readonly Readonly<HostMigration>[] {
  return HOST_MIGRATIONS;
}

export function latestHostSchemaVersion(): number {
  return HOST_MIGRATIONS.reduce((max, m) => Math.max(max, m.version), 0);
}

function runHostMigrations(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version    INTEGER PRIMARY KEY,
      name       TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  const applied = (db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number | null }).v ?? 0;
  // One transaction, as zeros.db upgrades: a failure leaves the schema the previous host can still open.
  withImmediate(db, () => {
    for (const migration of HOST_MIGRATIONS.filter(m => m.version > applied).sort((a, b) => a.version - b.version)) {
      db.exec(migration.sql);
      db.prepare("INSERT INTO schema_migrations (version, name) VALUES (?, ?)").run(migration.version, migration.name);
    }
  });
}

/** One short write transaction. BEGIN IMMEDIATE takes the writer up front, so
 * a read-then-insert cannot interleave with another process's claim. */
export function withImmediate<T>(db: Database.Database, work: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* the original failure is the one to report */ }
    throw error;
  }
}

/** Receipts an earlier host run claimed and never settled. That run may have
 * started the work, so they become `unknown` rather than being run again. */
export function recoverInterruptedReceipts(db: Database.Database, bootId: string, now: number): number {
  return withImmediate(db, () =>
    db.prepare("UPDATE remote_receipts SET state = 'unknown', recorded_at = ? WHERE state = 'accepted' AND boot_id <> ?")
      .run(now, bootId).changes);
}

/**
 * What an earlier host run left unfinished outside the receipts, settled
 * once at open, under the profile lock, before anything is served:
 * - a turn whose transcript was still open (its `done` never recorded) gets
 *   a `gap` entry at the end of its chat, counting what it reported and could
 *   not write (at least one), so a restart shows the history as incomplete;
 * - a fixture edit still `claimed` may have written its file, so it becomes
 *   `uncertain`. Nothing is written to any checkout, and nothing is retried.
 */
export function recoverInterruptedTurns(db: Database.Database, now: number): { gaps: number; uncertainEdits: number } {
  return withImmediate(db, () => {
    const open = db.prepare(`SELECT turn_id, workspace_id, binding_generation, chat_id, unrecorded FROM host_transcript_turns
      ORDER BY opened_at, turn_id`).all() as Array<{ turn_id: string; workspace_id: string; binding_generation: number; chat_id: string; unrecorded: number }>;
    const last = db.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM host_transcript WHERE workspace_id = ? AND chat_id = ?");
    const gap = db.prepare(`INSERT INTO host_transcript (workspace_id, binding_generation, chat_id, seq, turn_id, kind, body, recorded_at)
      VALUES (?, ?, ?, ?, ?, 'gap', ?, ?)`);
    for (const turn of open) {
      const { seq } = last.get(turn.workspace_id, turn.chat_id) as { seq: number };
      gap.run(turn.workspace_id, turn.binding_generation, turn.chat_id, seq + 1, turn.turn_id, String(Math.max(1, turn.unrecorded)), now);
    }
    db.prepare("DELETE FROM host_transcript_turns").run();
    const uncertainEdits = db.prepare("UPDATE host_fixture_edits SET state = 'uncertain', settled_at = ? WHERE state = 'claimed'").run(now).changes;
    return { gaps: open.length, uncertainEdits };
  });
}

/** A profile whose ledger was initialized must never start over with an
 * empty one: earlier receipts would be forgotten and a retry could run a
 * finished operation again. */
export class HostLedgerMissingError extends Error {
  readonly code = "HOST_LEDGER_MISSING";
  constructor(file: string) {
    super(`The host's receipt ledger at ${file} is missing or empty, but this profile already initialized one. Restore it from a backup; the host will not start a new ledger under the same profile.`);
  }
}

/** The profile's marker names a different ledger than this database: it was
 * swapped or replaced, so its receipts are not this profile's history. */
export class HostLedgerMismatchError extends Error {
  readonly code = "HOST_LEDGER_MISMATCH";
  constructor(file: string, detail?: string) {
    super(detail ?? `The host database at ${file} is not the ledger this profile initialized. Restore the profile's own host.db; the host will not adopt another ledger.`);
  }
}

export interface HostIdentity {
  hostId: string;
  profileId: string;
}

/** The profile was first served under other ids than the ones asked for. */
export class HostIdentityMismatchError extends Error {
  readonly code = "HOST_IDENTITY_MISMATCH";
  constructor() {
    super("This host profile was first served under a different host or profile id, and its ids never change.");
  }
}

/** Records from before identities were recorded name more than one host or profile, so none can be chosen. */
export class HostIdentityAmbiguousError extends Error {
  readonly code = "HOST_IDENTITY_AMBIGUOUS";
  constructor() {
    super("This host profile's grants, receipts or bindings name more than one host or profile id, so its identity cannot be recovered. Restore the profile's own host.db.");
  }
}

/** Every table that names the host and profile a row was written for. */
const IDENTITY_BEARING_TABLES = ["host_controllers", "remote_receipts", "remote_workspace_bindings", "remote_workspace_reservations"] as const;

/** The one host and profile id pair existing rows were written under, or null when no row names one. */
function identityFromRecords(db: Database.Database): HostIdentity | null {
  const present = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(row => row.name));
  const union = IDENTITY_BEARING_TABLES.filter(table => present.has(table))
    .map(table => `SELECT host_id, profile_id FROM ${table}`).join(" UNION ");
  if (!union) return null;
  const pairs = db.prepare(`SELECT DISTINCT host_id, profile_id FROM (${union})`).all() as Array<{ host_id: string; profile_id: string }>;
  if (pairs.length === 0) return null;
  if (pairs.length > 1) throw new HostIdentityAmbiguousError();
  const [{ host_id: hostId, profile_id: profileId }] = pairs;
  if (!IDENTITY_UUID.test(hostId) || !IDENTITY_UUID.test(profileId)) throw new HostIdentityAmbiguousError();
  return { hostId, profileId };
}

const IDENTITY_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Read-only: the identity a host database recorded, or null before the profile first served. */
export function readHostIdentity(db: Database.Database): HostIdentity | null {
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'host_identity'").get();
  if (!table) return null;
  const row = db.prepare("SELECT host_id, profile_id FROM host_identity WHERE singleton = 1").get() as
    { host_id: string; profile_id: string } | undefined;
  return row ? { hostId: row.host_id, profileId: row.profile_id } : null;
}

/**
 * The profile's host and profile ids: read when recorded. Otherwise they are
 * recorded now: recovered from the grants, receipts and bindings a profile
 * served before identities were recorded (a database from before schema 4),
 * so those rows keep authenticating and replaying; from `seed` or fresh only
 * when no row names an identity. Rows naming more than one identity, or a
 * seed that differs from what is recorded or recovered, are refused rather
 * than adopted.
 */
export function ensureHostIdentity(db: Database.Database, seed?: Partial<HostIdentity>, now: () => number = Date.now): HostIdentity {
  for (const value of [seed?.hostId, seed?.profileId])
    if (value !== undefined && !IDENTITY_UUID.test(value)) throw new HostIdentityMismatchError();
  const identity = withImmediate(db, () => {
    const recorded = readHostIdentity(db);
    if (recorded) return recorded;
    const fresh = identityFromRecords(db) ?? { hostId: seed?.hostId ?? randomUUID(), profileId: seed?.profileId ?? randomUUID() };
    db.prepare("INSERT INTO host_identity (singleton, host_id, profile_id, created_at) VALUES (1, ?, ?, ?)")
      .run(fresh.hostId, fresh.profileId, now());
    return fresh;
  });
  if ((seed?.hostId !== undefined && seed.hostId !== identity.hostId) ||
    (seed?.profileId !== undefined && seed.profileId !== identity.profileId))
    throw new HostIdentityMismatchError();
  return identity;
}

/** Read-only: the ledger id a migrated host database recorded, or null. */
export function readHostLedgerId(db: Database.Database): string | null {
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'host_ledger_identity'").get();
  if (!table) return null;
  const row = db.prepare("SELECT ledger_id FROM host_ledger_identity WHERE singleton = 1").get() as { ledger_id: string } | undefined;
  return row?.ledger_id ?? null;
}

function unsupportedHostSchema(schema: Extract<DatabaseSchema, { kind: "unrecognized" }>, latest: number): UnsupportedDatabaseSchemaError {
  return new UnsupportedDatabaseSchemaError(
    schema.reason === "newer"
      ? `The host database is at schema ${schema.version}, newer than this engine supports (${latest}).`
      : schema.reason === "invalid-version"
        ? "The host database's migration record holds a version this engine cannot read, so it cannot be migrated safely."
        : "The host database has tables but no migration record, so it cannot be migrated safely.",
  );
}

function checkHostLedger(handle: Database.Database, file: string, ledgerId?: string) {
  const latest = latestHostSchemaVersion();
  const schema = classifyDatabaseSchema(handle, latest);
  if (schema.kind === "unrecognized") throw unsupportedHostSchema(schema, latest);
  if (ledgerId !== undefined) {
    if (schema.kind === "empty") throw new HostLedgerMissingError(file);
    // Checked before any journal change or receipt recovery, so a foreign
    // ledger is refused without being written.
    if (readHostLedgerId(handle) !== ledgerId) throw new HostLedgerMismatchError(file);
  }
}

/** Check both stores under the profile lock before migrating either one. */
export function preflightHostLedger(file: string, ledgerId?: string): void {
  const handle = openSqlite(file, { hostLedger: true, readonly: true, fileMustExist: true });
  try { checkHostLedger(handle, file, ledgerId); }
  finally { handle.close(); }
}

/**
 * Opens the host database with the same rules as a host's zeros.db: the
 * schema is admitted before any journal change, and a schema this engine
 * cannot identify, or a required backup that fails, stops before any
 * migration. Interrupted receipts from earlier runs are recovered before the
 * handle is returned. A handle that fails to open and then to close is
 * reported as uncertain, so the caller keeps the profile owned.
 */
export function openHostStateDb(
  file: string,
  { bootId, ledgerId, now = Date.now, open = openSqlite, copiesBeforeUpdate }:
    { bootId: string; ledgerId?: string; now?: () => number; open?: typeof openSqlite; copiesBeforeUpdate?: readonly string[] },
): Database.Database {
  const handle = open(file, { hostLedger: true });
  try {
    const latest = latestHostSchemaVersion();
    checkHostLedger(handle, file, ledgerId);
    handle.pragma("journal_mode = WAL");
    // A receipt must survive a power loss once claimed, or a retry could run the work twice.
    handle.pragma("synchronous = FULL");
    handle.pragma("foreign_keys = ON");
    handle.pragma("busy_timeout = 5000");
    // REPLACE then fires the delete triggers that keep receipts.
    handle.pragma("recursive_triggers = ON");
    // A changed or removed row's old bytes are zeroed, not left in free space:
    // a digest a sign-in's receipts had then can't outlive its redaction.
    handle.pragma("secure_delete = FAST");
    const backup = prepareMigrationBackup(handle, file, latest, undefined, copiesBeforeUpdate);
    if (backup.outcome === "failed")
      throw new MigrationBackupRequiredError(`The host database was not migrated because its backup failed: ${backup.error.message}`);
    if (backup.outcome === "unrecognized") throw unsupportedHostSchema({ kind: "unrecognized", reason: backup.reason, version: backup.version }, latest);
    runHostMigrations(handle);
    // Optional metadata beside the immutable transcript. Older hosts reject newer
    // migration numbers and read the original done body verbatim.
    handle.exec(`CREATE TABLE IF NOT EXISTS host_turn_interruptions (
      turn_id TEXT PRIMARY KEY, reason TEXT NOT NULL
    )`);
    withImmediate(handle, () => {
      if (readHostLedgerId(handle) === null)
        handle.prepare("INSERT INTO host_ledger_identity (singleton, ledger_id, created_at) VALUES (1, ?, ?)").run(randomUUID(), now());
    });
    if (ledgerId !== undefined && readHostLedgerId(handle) !== ledgerId) throw new HostLedgerMismatchError(file);
    recoverInterruptedReceipts(handle, bootId, now());
    recoverInterruptedTurns(handle, now());
  } catch (error) {
    try {
      handle.close();
    } catch (closeError) {
      throw new DatabaseCloseUncertainError(error, closeError);
    }
    throw error;
  }
  return handle;
}
