import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  acceptRemoteOperation,
  canonicalRemoteOperationInput,
  RemoteGrantSchema,
  RemoteOperationReceiptSchema,
  RemoteOperationRequestSchema,
  type RemoteGrant,
  type RemoteOperationAcceptance,
  type RemoteOperationReceipt,
  type RemoteOperationRequest,
  type RemotePrincipal,
} from "@zeros/protocol/remote-host";
import type Database from "better-sqlite3";
import { DatabaseCloseUncertainError, UnsupportedDatabaseSchemaError } from "../../db/database";
import { openSqlite } from "../../db/sqlite";
import { HostWorkspaceBindings, WorkspaceBindingConflictError } from "../bindings";
import { hostMigrations, latestHostSchemaVersion, openHostStateDb, readHostLedgerId } from "../host-db";
import { hostDbAtVersion1 } from "./host-db-fixtures";
import { madeProfileRoot, windowsTimeout } from "./profile-fixtures";
import { HostReceiptLedger, MAX_RECEIPT_OUTCOME_BYTES, REDACTED_RECEIPT_DIGEST, ReceiptSettleConflictError } from "../receipt-ledger";

const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, "0")}`;
const HOST = uuid(1), PROFILE = uuid(3), ME = uuid(4), OTHER = uuid(5), WS = uuid(6), OP = uuid(20);
const NOW = 1_800_000_000_000;
const sha256 = (input: string) => createHash("sha256").update(input).digest("hex");
const me: RemotePrincipal = { hostId: HOST, profileId: PROFILE, controllerId: ME, grantEpoch: 2 };
const grant = (): RemoteGrant => RemoteGrantSchema.parse({
  hostId: HOST, profileId: PROFILE, controllerId: ME, epoch: 2, issuedAt: NOW - 1000,
  repositories: { web: ["read", "run-agent"] },
});
const NATIVE = "ws_8f3a2c-add-canvas-zoom", NATIVE_B = "ws_9b1d4e-add-canvas-zoom";
const PARAMS = { prompt: "hi" };
const unsigned = (principal = me): Omit<RemoteOperationRequest, "payloadDigest"> => ({
  operationId: OP, principal, destination: { kind: "workspace", hostId: HOST, workspaceId: WS }, operation: "AGENT_PROMPT",
});
const signed = (principal = me, params: unknown = PARAMS) =>
  RemoteOperationRequestSchema.parse({ ...unsigned(principal), payloadDigest: sha256(canonicalRemoteOperationInput(unsigned(principal), params)) });

const receipt = (change: Partial<RemoteOperationReceipt> = {}): RemoteOperationReceipt => ({
  operationId: OP, controllerId: ME, hostId: HOST, profileId: PROFILE, payloadDigest: "a".repeat(64),
  target: { kind: "workspace", repositoryId: "web", nativeWorkspaceId: NATIVE, bindingGeneration: 1 },
  state: "accepted", recordedAt: NOW, ...change,
});

const dirs: string[] = [];
const handles: Database.Database[] = [];
afterEach(() => {
  for (const handle of handles.splice(0)) { try { handle.close(); } catch { /* closed by the test */ } }
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-host-db-"));
  dirs.push(dir);
  return path.join(dir, "host.db");
}

function open(file: string, bootId = randomUUID()) {
  const db = openHostStateDb(file, { bootId, now: () => NOW + 5 });
  handles.push(db);
  return { db, bootId, ledger: new HostReceiptLedger(db, bootId), bindings: new HostWorkspaceBindings(db, () => NOW) };
}

function bound(bindings: HostWorkspaceBindings) {
  return bindings.create({ workspaceId: WS, hostId: HOST, profileId: PROFILE, repositoryId: "web", nativeWorkspaceId: NATIVE });
}

const accept = (host: ReturnType<typeof open>, change: Partial<RemoteOperationAcceptance> = {}) => acceptRemoteOperation({
  ledger: host.ledger, input: signed(), params: PARAMS, authenticated: me,
  grant: () => grant(), binding: id => host.bindings.get(id), digest: sha256, now: () => NOW, ...change,
});

describe("host receipt ledger", () => {
  it("claims once and settles with a stored outcome", async () => {
    const host = open(tempFile());
    bound(host.bindings);
    const first = await accept(host);
    expect(first.action).toBe("execute");
    host.ledger.settle(OP, "succeeded", NOW + 1, { result: { turnId: "t1" } });
    const stored = host.ledger.get(OP)!;
    expect(RemoteOperationReceiptSchema.parse(stored)).toMatchObject({ state: "succeeded", bootId: host.bootId, outcome: { result: { turnId: "t1" } } });
    expect(await accept(host)).toEqual({ action: "replay", receipt: stored });
  });

  it("returns the existing receipt for a duplicate claim and inserts nothing", () => {
    const host = open(tempFile());
    expect(host.ledger.claim(receipt())).toBeUndefined();
    expect(host.ledger.claim(receipt({ recordedAt: NOW + 9 }))).toMatchObject({ operationId: OP, recordedAt: NOW, state: "accepted" });
    expect((host.db.prepare("SELECT COUNT(*) AS n FROM remote_receipts").get() as { n: number }).n).toBe(1);
  });

  it("keeps an operation on the host itself apart from one on any repository", () => {
    const host = open(tempFile());
    const claimed = receipt({ target: { kind: "host" } });
    expect(host.ledger.claim(claimed)).toBeUndefined();
    expect(host.ledger.claim(claimed)).toMatchObject({ target: { kind: "host" }, state: "accepted" });
    expect(host.ledger.get(OP)?.target).toEqual({ kind: "host" });
  });

  it("refuses the same id with another payload, and from another controller", async () => {
    const host = open(tempFile());
    bound(host.bindings);
    expect((await accept(host)).action).toBe("execute");
    const changed = { prompt: "other" };
    expect(await accept(host, { input: signed(me, changed), params: changed })).toEqual({ action: "reject", reason: "payload-changed" });
    const other: RemotePrincipal = { ...me, controllerId: OTHER };
    const otherGrant = () => RemoteGrantSchema.parse({ ...grant(), controllerId: OTHER });
    expect(await accept(host, { input: signed(other), authenticated: other, grant: otherGrant })).toEqual({ action: "reject", reason: "identity-changed" });
    expect(host.ledger.get(OP)).toMatchObject({ controllerId: ME, state: "accepted" });
  });

  it("executes a case-only retry of one operation id once, with one receipt", async () => {
    const host = open(tempFile());
    bound(host.bindings);
    const id = "abcdef01-2345-4678-89ab-cdef01234567";
    const request = (operationId: string) => ({
      ...unsigned(), operationId, payloadDigest: sha256(canonicalRemoteOperationInput({ ...unsigned(), operationId }, PARAMS)),
    });
    expect((await accept(host, { input: request(id) })).action).toBe("execute");
    host.ledger.settle(id, "succeeded", NOW + 1);
    expect(await accept(host, { input: request(id.toUpperCase()) })).toEqual({ action: "reject", reason: "invalid-request" });
    expect(() => host.ledger.claim(receipt({ operationId: id.toUpperCase() }))).toThrow();
    expect(() => host.db.prepare("UPDATE remote_receipts SET operation_id = ? WHERE operation_id = ?").run(id.toUpperCase(), id)).toThrow();
    expect((host.db.prepare("SELECT COUNT(*) AS n FROM remote_receipts").get() as { n: number }).n).toBe(1);
  });

  it("refuses any direct change to a settled receipt, and any removal", () => {
    const host = open(tempFile());
    host.ledger.claim(receipt());
    host.ledger.settle(OP, "succeeded", NOW + 1, { result: { turnId: "t1" } });
    const before = host.db.prepare("SELECT * FROM remote_receipts WHERE operation_id = ?").get(OP);
    expect(() => host.db.prepare("UPDATE remote_receipts SET outcome = ? WHERE operation_id = ?").run('{"result":"forged"}', OP))
      .toThrow(/settled remote receipt cannot change/);
    expect(() => host.db.prepare("UPDATE remote_receipts SET recorded_at = ? WHERE operation_id = ?").run(NOW + 99, OP))
      .toThrow(/settled remote receipt cannot change/);
    expect(() => host.db.prepare("DELETE FROM remote_receipts WHERE operation_id = ?").run(OP)).toThrow(/cannot be removed/);
    expect(host.db.prepare("SELECT * FROM remote_receipts WHERE operation_id = ?").get(OP)).toEqual(before);
  });

  it("redacts a settled receipt's digest from host.db and its log, and refuses a retry as changed", async () => {
    const file = tempFile();
    const host = open(file);
    bound(host.bindings);
    const digest = signed().payloadDigest;
    expect((await accept(host)).action).toBe("execute");
    host.ledger.settle(OP, "succeeded", NOW + 1, { result: { terminalId: "t" } });
    const open2 = uuid(21);
    host.ledger.claim(receipt({ operationId: open2, payloadDigest: "b".repeat(64) }));
    const bytes = () => Buffer.concat([fs.readFileSync(file), ...(fs.existsSync(`${file}-wal`) ? [fs.readFileSync(`${file}-wal`)] : [])]);
    expect(bytes().includes(digest)).toBe(true);

    expect(host.ledger.redactDigests([OP, open2, uuid(22)])).toBe(true);
    expect(host.ledger.get(OP)).toMatchObject({ payloadDigest: REDACTED_RECEIPT_DIGEST, state: "succeeded", outcome: { result: { terminalId: "t" } } });
    // A receipt still open keeps its digest.
    expect(host.ledger.get(open2)).toMatchObject({ payloadDigest: "b".repeat(64), state: "accepted" });
    expect(bytes().includes(digest)).toBe(false);
    expect(fs.existsSync(`${file}-wal`) ? fs.statSync(`${file}-wal`).size : 0).toBe(0);
    // Its retry is refused, not run again, and it isn't recorded again either.
    expect(await accept(host)).toEqual({ action: "reject", reason: "payload-changed" });
    expect(host.ledger.redactDigests([OP])).toBe(true);

    // Only the redaction marker may replace a digest, only once settled, and nothing else changes with it.
    for (const sql of [
      `UPDATE remote_receipts SET payload_digest = '${"c".repeat(64)}' WHERE operation_id = '${OP}'`,
      `UPDATE remote_receipts SET payload_digest = '${REDACTED_RECEIPT_DIGEST}' WHERE operation_id = '${open2}'`,
      `UPDATE remote_receipts SET payload_digest = '${REDACTED_RECEIPT_DIGEST}', outcome = NULL WHERE operation_id = '${OP}'`,
      `UPDATE remote_receipts SET payload_digest = '${REDACTED_RECEIPT_DIGEST}', recorded_at = 1 WHERE operation_id = '${OP}'`,
      `UPDATE remote_receipts SET payload_digest = '${REDACTED_RECEIPT_DIGEST}', controller_id = '${OTHER}' WHERE operation_id = '${OP}'`,
      `DELETE FROM remote_receipts WHERE operation_id = '${OP}'`,
    ]) expect(() => host.db.exec(sql), sql).toThrow(/cannot (change|be removed)/);
    // The open setting (FAST) is back once the redaction is done.
    expect(host.db.pragma("secure_delete", { simple: true })).toBe(2);
  });

  it("leaves no byte of a redacted digest in host.db or its log, after each write was claimed and settled as the adapter does", () => {
    const file = tempFile();
    const host = open(file);
    // One key press is one write: a short burst of them, each settled with the outcome a terminal write gets.
    const writes = Array.from({ length: 40 }, (_, n) => ({ operationId: uuid(100 + n), payloadDigest: sha256(`key ${n}`) }));
    for (const write of writes) {
      host.ledger.claim(receipt({ ...write, target: { kind: "repository", repositoryId: "web" } }));
      host.ledger.settle(write.operationId, "succeeded", NOW + 1, { result: { terminalId: "8f1c2a7e-1d3b-4c5d-9e8f-0a1b2c3d4e5f" } });
    }
    host.db.pragma("wal_checkpoint(TRUNCATE)");
    const stored = () => Buffer.concat([file, `${file}-wal`].filter(f => fs.existsSync(f)).map(f => fs.readFileSync(f)));
    const found = () => writes.filter(({ payloadDigest }) =>
      stored().includes(Buffer.from(payloadDigest)) || stored().includes(Buffer.from(payloadDigest, "hex")));
    expect(found()).toHaveLength(writes.length);

    expect(host.ledger.redactDigests(writes.map(write => write.operationId))).toBe(true);
    expect(found()).toEqual([]);
    host.db.close();
    expect(found()).toEqual([]);
  });

  it("refuses a REPLACE of a settled receipt or a binding, from any connection", () => {
    const file = tempFile();
    const host = open(file);
    bound(host.bindings);
    host.bindings.create({ workspaceId: uuid(7), hostId: HOST, profileId: PROFILE, repositoryId: "web", nativeWorkspaceId: NATIVE_B });
    host.ledger.claim(receipt());
    host.ledger.settle(OP, "succeeded", NOW + 1, { result: { turnId: "t1" } });
    const receipts = () => host.db.prepare("SELECT * FROM remote_receipts").all();
    const bindings = () => host.db.prepare("SELECT * FROM remote_workspace_bindings ORDER BY workspace_id").all();
    const before = [receipts(), bindings()];
    const forge = (db: Database.Database) => db.prepare(`INSERT OR REPLACE INTO remote_receipts (operation_id, controller_id, host_id,
      profile_id, payload_digest, target_kind, repository_id, state, boot_id, accepted_at, recorded_at)
      VALUES (?, ?, ?, ?, ?, 'repository', 'web', 'accepted', ?, 1, 1)`).run(OP, ME, HOST, PROFILE, "b".repeat(64), uuid(9));
    expect(() => forge(host.db)).toThrow(/cannot be replaced/);
    // A plain connection without recursive triggers is refused by the insert trigger too.
    const plain = openSqlite(file);
    handles.push(plain);
    expect(plain.pragma("recursive_triggers", { simple: true })).toBe(0);
    expect(() => forge(plain)).toThrow(/cannot be replaced/);
    expect(() => plain.prepare(`REPLACE INTO remote_workspace_bindings (workspace_id, host_id, profile_id, repository_id,
      native_workspace_id, generation, created_at, updated_at) VALUES (?, ?, ?, 'web', ?, 1, 1, 1)`).run(uuid(8), HOST, PROFILE, NATIVE))
      .toThrow(/cannot be replaced/);
    expect(() => plain.prepare("UPDATE OR REPLACE remote_workspace_bindings SET native_workspace_id = ?, generation = generation + 1 WHERE workspace_id = ?")
      .run(NATIVE, uuid(7))).toThrow(/another binding's worktree/);
    expect([receipts(), bindings()]).toEqual(before);
  });

  it("records one ledger identity that cannot change, be removed or be added twice", () => {
    const file = tempFile();
    const host = open(file);
    const id = (host.db.prepare("SELECT ledger_id FROM host_ledger_identity").get() as { ledger_id: string }).ledger_id;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(() => host.db.prepare("UPDATE host_ledger_identity SET ledger_id = ?").run(uuid(30))).toThrow(/cannot change/);
    expect(() => host.db.prepare("DELETE FROM host_ledger_identity").run()).toThrow(/cannot be removed/);
    expect(() => host.db.prepare("INSERT OR REPLACE INTO host_ledger_identity (singleton, ledger_id, created_at) VALUES (1, ?, 1)").run(uuid(30)))
      .toThrow(/already recorded/);
    host.db.close();
    expect((open(file).db.prepare("SELECT ledger_id FROM host_ledger_identity").get() as { ledger_id: string }).ledger_id).toBe(id);
  });

  it("refuses uppercase ids in stored bindings", () => {
    const host = open(tempFile());
    const upper = "ABCDEF01-2345-4678-89AB-CDEF01234567";
    expect(() => host.bindings.create({ workspaceId: upper, hostId: HOST, profileId: PROFILE, repositoryId: "web", nativeWorkspaceId: NATIVE_B })).toThrow();
    expect(host.bindings.get(upper)).toBeUndefined();
  });

  it("settles only an open claim of this run", () => {
    const host = open(tempFile());
    host.ledger.claim(receipt());
    host.ledger.settle(OP, "failed", NOW + 1);
    expect(() => host.ledger.settle(OP, "succeeded", NOW + 2)).toThrow(ReceiptSettleConflictError);
    expect(() => host.ledger.settle(uuid(99), "succeeded", NOW + 2)).toThrow(ReceiptSettleConflictError);
    expect(host.ledger.get(OP)).toMatchObject({ state: "failed", recordedAt: NOW + 1 });
    expect(() => host.db.prepare("UPDATE remote_receipts SET state = 'succeeded'").run()).toThrow(/cannot change/);
    expect(() => host.db.prepare("UPDATE remote_receipts SET controller_id = ?").run(OTHER)).toThrow(/cannot change/);
  });

  it("refuses an oversized or non-JSON outcome without settling", () => {
    const host = open(tempFile());
    host.ledger.claim(receipt());
    expect(() => host.ledger.settle(OP, "succeeded", NOW, { result: "x".repeat(MAX_RECEIPT_OUTCOME_BYTES) })).toThrow(RangeError);
    expect(() => host.ledger.settle(OP, "succeeded", NOW, { result: (() => 1) as never })).toThrow();
    expect(host.ledger.get(OP)?.state).toBe("accepted");
  });

  it("marks an earlier run's open claims unknown and keeps settled outcomes across restarts", async () => {
    const file = tempFile();
    const first = open(file);
    bound(first.bindings);
    first.ledger.claim(receipt({ operationId: uuid(30) }));
    expect((await accept(first)).action).toBe("execute");
    first.ledger.settle(OP, "succeeded", NOW + 1, { result: 7 });
    first.db.close();

    const second = open(file);
    expect(second.ledger.get(uuid(30))).toMatchObject({ state: "unknown", recordedAt: NOW + 5, bootId: first.bootId });
    expect(() => second.ledger.settle(uuid(30), "succeeded", NOW + 6)).toThrow(ReceiptSettleConflictError);
    expect(await accept(second)).toEqual({ action: "replay", receipt: expect.objectContaining({ state: "succeeded", outcome: { result: 7 } }) });
  });

  it("refuses a receipt taken under an older binding generation", async () => {
    const host = open(tempFile());
    const binding = bound(host.bindings);
    expect((await accept(host)).action).toBe("execute");
    host.ledger.settle(OP, "succeeded", NOW + 1);
    const moved = host.bindings.remap(WS, binding.generation, { nativeWorkspaceId: NATIVE_B, repositoryId: "web" });
    expect(moved.generation).toBe(2);
    expect(await accept(host)).toEqual({ action: "reject", reason: "binding-changed" });
  });

  it("refuses a remap mid-claim and settles the inserted receipt as failed", async () => {
    const host = open(tempFile());
    const binding = bound(host.bindings);
    let reads = 0;
    const result = await accept(host, {
      binding: id => {
        reads += 1;
        if (reads === 2) host.bindings.remap(id, binding.generation, { nativeWorkspaceId: NATIVE_B, repositoryId: "web" });
        return host.bindings.get(id);
      },
    });
    expect(result).toEqual({ action: "reject", reason: "binding-changed" });
    expect(host.ledger.get(OP)?.state).toBe("failed");
  });
});

describe("host workspace bindings", () => {
  it("bumps the generation only by compare-and-set and keeps native ids unique", () => {
    const host = open(tempFile());
    const binding = bound(host.bindings);
    expect(binding.generation).toBe(1);
    expect(() => bound(host.bindings)).toThrow(WorkspaceBindingConflictError);
    expect(() => host.bindings.create({ workspaceId: uuid(7), hostId: HOST, profileId: PROFILE, repositoryId: "web", nativeWorkspaceId: NATIVE }))
      .toThrow(WorkspaceBindingConflictError);
    expect(() => host.bindings.remap(WS, 2, { nativeWorkspaceId: NATIVE_B, repositoryId: "web" })).toThrow(WorkspaceBindingConflictError);
    expect(host.bindings.remap(WS, 1, { nativeWorkspaceId: NATIVE_B, repositoryId: "web" })).toMatchObject({ generation: 2, nativeWorkspaceId: NATIVE_B });
    expect(() => host.bindings.remap(WS, 1, { nativeWorkspaceId: NATIVE, repositoryId: "web" })).toThrow(WorkspaceBindingConflictError);
    expect(() => host.bindings.remap(WS, 2, { nativeWorkspaceId: "../escape", repositoryId: "web" })).toThrow();
    expect(() => host.db.prepare("UPDATE remote_workspace_bindings SET native_workspace_id = ?").run(NATIVE)).toThrow(/new generation/);
    expect(host.bindings.get(WS)).toMatchObject({ generation: 2, nativeWorkspaceId: NATIVE_B });
  });

  it("reads an unreadable row as absent", () => {
    const host = open(tempFile());
    host.db.prepare(`INSERT INTO remote_workspace_bindings VALUES (?, ?, ?, 'web', 'not-a-native-id', 1, 0, 0)`).run(WS, HOST, PROFILE);
    expect(host.bindings.get(WS)).toBeUndefined();
  });
});

describe("host database schema", () => {
  it("refuses tables without a migration record, and a newer schema, without changing them", () => {
    const unversioned = tempFile();
    const a = openSqlite(unversioned);
    a.exec("CREATE TABLE remote_receipts (operation_id TEXT PRIMARY KEY)");
    a.close();
    expect(() => openHostStateDb(unversioned, { bootId: randomUUID() })).toThrow(UnsupportedDatabaseSchemaError);

    const newer = tempFile();
    const b = openSqlite(newer);
    b.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT)");
    b.prepare("INSERT INTO schema_migrations (version, name) VALUES (?, 'future')").run(latestHostSchemaVersion() + 1);
    b.close();
    expect(() => openHostStateDb(newer, { bootId: randomUUID() })).toThrow(UnsupportedDatabaseSchemaError);
    const check = openSqlite(newer);
    expect((check.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number }).v).toBe(latestHostSchemaVersion() + 1);
    expect(check.prepare("SELECT 1 FROM sqlite_master WHERE name = 'remote_receipts'").get()).toBeUndefined();
    check.close();
  });

  const journalMode = (file: string) => {
    const db = openSqlite(file, { readonly: true });
    try { return db.pragma("journal_mode", { simple: true }); }
    finally { db.close(); }
  };
  const existing = (sql: string) => {
    const file = tempFile();
    const db = openSqlite(file);
    db.exec(sql);
    db.close();
    return file;
  };

  it.each(["0", "-1", "1.5", "'one'", "NULL"])("refuses a migration record holding %s before changing the journal", value => {
    const file = existing(`CREATE TABLE schema_migrations (version, name TEXT); INSERT INTO schema_migrations VALUES (${value}, 'odd'); CREATE TABLE remote_receipts (operation_id TEXT)`);
    expect(() => openHostStateDb(file, { bootId: randomUUID() })).toThrow(/version this engine cannot read/);
    expect(journalMode(file)).toBe("delete");
  });

  it("counts a table that only looks like SQLite's own, and leaves the journal unchanged", () => {
    const file = existing("CREATE TABLE sqliteX (id TEXT)");
    expect(() => openHostStateDb(file, { bootId: randomUUID() })).toThrow(/no migration record/);
    expect(journalMode(file)).toBe("delete");
  });

  it("leaves a newer schema's journal unchanged", () => {
    const file = existing(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT); INSERT INTO schema_migrations VALUES (${latestHostSchemaVersion() + 1}, 'future')`);
    expect(() => openHostStateDb(file, { bootId: randomUUID() })).toThrow(/newer than this engine/);
    expect(journalMode(file)).toBe("delete");
  });

  it("reports both failures when a refused database also fails to close", () => {
    const file = existing("CREATE TABLE chats (id TEXT)");
    let handle: Database.Database | undefined;
    const open = (target: string) => {
      handle = openSqlite(target);
      const close = handle.close.bind(handle);
      handle.close = () => { handle!.close = close; throw new Error("close failed"); };
      return handle;
    };
    let thrown: unknown;
    try { openHostStateDb(file, { bootId: randomUUID(), open }); } catch (error) { thrown = error; }
    expect(thrown).toBeInstanceOf(DatabaseCloseUncertainError);
    expect((thrown as Error).message).toMatch(/no migration record.*close failed/);
    expect(handle?.open).toBe(true);
    handle?.close();
  });

  it("opens a fresh database at the latest schema without a backup, and reopens it unchanged", () => {
    const file = tempFile();
    open(file).db.close();
    const again = open(file);
    expect(again.db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get()).toEqual({ v: latestHostSchemaVersion() });
    expect(fs.readdirSync(path.dirname(file)).filter(name => name.endsWith(".bak"))).toEqual([]);
  });
});

describe("concurrent claims", () => {
  const repo = path.resolve(__dirname, "../../../../../..");
  const fixture = path.join(__dirname, "fixtures", "host-race-child.ts");

  /** A process that opens the same host database, waits for the parent's go,
   * claims one operation id and reports whether it inserted. */
  function claimer(file: string, controllerId: string) {
    const child = spawn(process.execPath, ["--import", "tsx", fixture, "claim", file, JSON.stringify(receipt({ controllerId }))], { cwd: repo, stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    const lines: Array<(line: string) => void> = [];
    child.stdout.on("data", d => {
      out += d;
      while (out.includes("\n") && lines.length) {
        const index = out.indexOf("\n");
        const line = out.slice(0, index);
        out = out.slice(index + 1);
        lines.shift()!(line);
      }
    });
    child.stderr.on("data", d => { err += d; });
    const next = () => new Promise<string>((resolve, reject) => {
      lines.push(resolve);
      child.once("error", reject);
      child.once("exit", () => reject(new Error(`claimer exited: ${out} ${err}`)));
    });
    const ready = next();
    return { ready, go: () => { const done = next(); child.stdin.end("go\n"); return done; } };
  }

  it("admits exactly one of two processes claiming the same id", async () => {
    const file = tempFile();
    open(file).db.close();
    const a = claimer(file, ME), b = claimer(file, OTHER);
    await Promise.all([a.ready, b.ready]);
    const results = (await Promise.all([a.go(), b.go()])).map(line => JSON.parse(line) as { inserted: boolean });
    expect(results.filter(r => r.inserted)).toHaveLength(1);
    const check = openSqlite(file);
    expect((check.prepare("SELECT COUNT(*) AS n FROM remote_receipts").get() as { n: number }).n).toBe(1);
    check.close();
  }, 30_000);
});

describe("host database migrations", () => {
  const tables = (db: Database.Database) =>
    (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>).map(row => row.name);
  const versions = (db: Database.Database) =>
    (db.prepare("SELECT version FROM schema_migrations ORDER BY version").all() as Array<{ version: number }>).map(row => row.version);

  it("keeps migration 1 exactly as it shipped", () => {
    const [first] = hostMigrations();
    expect(first).toMatchObject({ version: 1, name: "remote receipts and workspace bindings" });
    expect(sha256(first.sql)).toBe("28a68c333c51fa20cc6b583dbcb00fdc34f7204e0f9adba6907ff89a6a8570d5");
  });

  it("opens a new database at the latest version", () => {
    const host = open(tempFile());
    expect(latestHostSchemaVersion()).toBe(41);
    expect(versions(host.db)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41]);
    expect(tables(host.db)).toEqual(expect.arrayContaining(["host_controllers", "host_repositories", "remote_workspace_reservations"]));
  });

  it("upgrades a version 1 database with a backup, keeping its ledger identity and replaying its receipts", async () => {
    const file = tempFile();
    const ledgerId = randomUUID();
    const v1 = hostDbAtVersion1(file, ledgerId, NOW);
    const bootId = randomUUID();
    const old = { db: v1, bootId, ledger: new HostReceiptLedger(v1, bootId), bindings: new HostWorkspaceBindings(v1, () => NOW) };
    // Read the original binding without the active-workspace view introduced in schema 13.
    const original = bound(old.bindings);
    expect((await accept(old, { binding: id => id === original.workspaceId ? original : undefined })).action).toBe("execute");
    old.ledger.settle(OP, "succeeded", NOW + 1, { result: { turnId: "t1" } });
    const settled = old.ledger.get(OP)!;
    expect(tables(v1)).not.toContain("remote_workspace_reservations");
    v1.close();

    const nextBoot = randomUUID();
    const db = openHostStateDb(file, { bootId: nextBoot, ledgerId, now: () => NOW + 5 });
    handles.push(db);
    const host = { db, bootId: nextBoot, ledger: new HostReceiptLedger(db, nextBoot), bindings: new HostWorkspaceBindings(db, () => NOW) };
    expect(versions(db)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41]);
    expect(readHostLedgerId(db)).toBe(ledgerId);
    expect(fs.readdirSync(path.dirname(file)).filter(name => /^host\.db\.pre-migration-v1-.*\.bak$/.test(name))).toHaveLength(1);
    expect(await accept(host)).toEqual({ action: "replay", receipt: settled });
    // The version 2 tables work, with their guards.
    host.bindings.reserve({ operationId: uuid(30), workspaceId: uuid(31), hostId: HOST, profileId: PROFILE, repositoryId: "web", nativeWorkspaceId: NATIVE_B });
    expect(() => db.prepare("DELETE FROM remote_workspace_reservations").run()).toThrow();
  });
});

describe("offline workspace retirement", () => {
  it("requires the exact binding, excludes retired rows and retains both IDs after restart", async () => {
    const file = tempFile();
    const owner = open(file);
    const active = bound(owner.bindings);
    for (const mismatch of [
      { generation: 2 }, { hostId: OTHER }, { profileId: OTHER }, { nativeWorkspaceId: NATIVE_B },
      { workspaceId: OTHER }, { repositoryId: "another" },
    ]) expect(owner.bindings.retire({ ...active, ...mismatch })).toBe(false);
    expect(owner.bindings.get(WS)).toEqual(active);
    expect((await accept(owner)).action).toBe("execute");
    owner.ledger.settle(OP, "succeeded", NOW + 1, { result: { turnId: "t1" } });
    expect(owner.bindings.retire(active)).toBe(true);
    expect(owner.bindings.retire(active)).toBe(false);
    owner.db.close();
    const next = open(file);
    expect(next.bindings.list(HOST, PROFILE)).toEqual([]);
    expect(await accept(next)).toEqual({ action: "reject", reason: "unknown-workspace" });
    expect(next.ledger.get(OP)?.state).toBe("succeeded");
    expect(next.bindings.get(WS)).toBeUndefined();
    expect(next.bindings.inventory(HOST, PROFILE)).toEqual([{ workspaceId: WS, repositoryId: "web", generation: 1, retired: true, removal: null }]);
    expect(() => bound(next.bindings)).toThrow();
    expect(() => next.bindings.create({ ...active, workspaceId: OTHER })).toThrow();
    expect(() => next.bindings.remap(WS, 1, { nativeWorkspaceId: NATIVE_B, repositoryId: "web" })).toThrow();
    for (const statement of [
      "DELETE FROM remote_workspace_retirements",
      "UPDATE remote_workspace_retirements SET retired_at=100",
      "DELETE FROM remote_workspace_bindings",
      "UPDATE remote_workspace_bindings SET generation=2",
      "INSERT OR REPLACE INTO remote_workspace_retirements SELECT * FROM remote_workspace_retirements",
    ]) expect(() => next.db.exec(statement)).toThrow();
    expect(next.bindings.get(WS)).toBeUndefined();
  });

  it("requires offline ownership, preserves user data, and never revives a retired reservation", async () => {
    const { runInternalHost } = await import("../internal-launch");
    const { openHostProfile } = await import("../start");
    const { ensureHostIdentity } = await import("../host-db");
    const root = madeProfileRoot(path.join(fs.realpathSync.native(path.dirname(tempFile())), "profile"));
    const out: string[] = [];
    const run = (...args: string[]) => runInternalHost(["workspaces", ...args, "--profile", root], {
      io: { out: line => out.push(line), err: () => {} },
    });
    const retire = ["retire", WS, "--generation", "1"];
    expect(await run("list")).toBe(1);
    expect(fs.readdirSync(root)).toEqual([]);
    const profile = openHostProfile({ root });
    const sentinel = path.join(profile.layout.workspacesRoot, "keep.txt");
    try {
      ensureHostIdentity(profile.hostDb, { hostId: HOST, profileId: PROFILE });
      const bindings = new HostWorkspaceBindings(profile.hostDb);
      bindings.reserve({ operationId: OP, workspaceId: WS, repositoryId: "web", nativeWorkspaceId: NATIVE, hostId: HOST, profileId: PROFILE });
      bindings.bindReservation(OP);
      fs.mkdirSync(profile.layout.workspacesRoot, { recursive: true });
      fs.writeFileSync(sentinel, "kept");
      expect(await run(...retire)).toBe(1);
      expect(bindings.get(WS)).toBeDefined();
    } finally { profile.release(); }
    expect(await run("retire", WS, "--generation", "2")).toBe(1);
    expect(await run("retire", WS, "--generation", "1junk")).toBe(2);
    expect(await run("list")).toBe(0);
    expect(out.at(-1)).toContain('"retired":false');
    expect(await run(...retire)).toBe(0);
    expect(await run("list")).toBe(0);
    expect(out.at(-1)).toContain('"retired":true');
    expect(out.join(" ")).not.toContain(NATIVE);
    const reopened = openHostProfile({ root });
    try {
      const bindings = new HostWorkspaceBindings(reopened.hostDb);
      expect(bindings.unboundReservations(HOST, PROFILE)).toEqual([]);
      expect(bindings.get(WS)).toBeUndefined();
      expect(fs.readFileSync(sentinel, "utf8")).toBe("kept");
    } finally { reopened.release(); }
  }, windowsTimeout(150_000));
});
