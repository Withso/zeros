import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { isZerosDbOpen } from "../../db/database";
import { classifyDatabaseSchema, migrationBackups } from "../../db/migration-backup";
import { openSqlite } from "../../db/sqlite";
import { HostWorkspaceBindings } from "../bindings";
import { ensureHostIdentity, latestHostSchemaVersion, readHostLedgerId } from "../host-db";
import { hostProfileLayout, hostStateDbFile } from "../profile";
import { HostReceiptLedger, ReceiptSettleConflictError } from "../receipt-ledger";
import { openHostProfile } from "../start";
import { hostDbAtVersion1 } from "./host-db-fixtures";
import { madeProfileRoot, windowsTimeout } from "./profile-fixtures";

it("refuses a newer operational ledger before creating the workspace database", ({ onTestFinished }) => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "zh-mixed-")));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const root = madeProfileRoot(join(dir, "profile"));
  const layout = hostProfileLayout(root);
  mkdirSync(layout.dataDir, { mode: 0o700 });
  const db = hostDbAtVersion1(hostStateDbFile(layout), randomUUID(), 1);
  try { db.prepare("INSERT INTO schema_migrations (version, name) VALUES (?, 'future')").run(latestHostSchemaVersion() + 1); }
  finally { db.close(); }
  expect(() => openHostProfile({ root }, {
    isolation: { home: join(dir, "home") },
    desktop: { profileRoots: [], appData: join(dir, "desktop") },
  }).release()).toThrow(/newer/);
  expect(() => openSqlite(join(layout.dataDir, "zeros.db"), { fileMustExist: true }).close()).toThrow();
});

it("resumes a failed host migration without replaying interrupted work or losing later receipts", ({ onTestFinished }) => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "zh-adopt-")));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const root = madeProfileRoot(join(dir, "profile"));
  const layout = hostProfileLayout(root);
  mkdirSync(layout.dataDir, { mode: 0o700 });
  const file = hostStateDbFile(layout);
  const open = () => openHostProfile({ root }, {
    isolation: { home: join(dir, "home") },
    desktop: { profileRoots: [], appData: join(dir, "desktop") },
  });
  const identity = { hostId: randomUUID(), profileId: randomUUID() };
  const binding = { ...identity, workspaceId: randomUUID(), repositoryId: "web", nativeWorkspaceId: "ws_123abc-web" };
  const interrupted = {
    ...identity, controllerId: randomUUID(), operationId: randomUUID(), payloadDigest: "a".repeat(64),
    target: { kind: "workspace", repositoryId: binding.repositoryId, nativeWorkspaceId: binding.nativeWorkspaceId, bindingGeneration: 1 },
    state: "accepted", recordedAt: 1,
  } as const;
  const completed = { ...interrupted, operationId: randomUUID(), payloadDigest: "c".repeat(64) };
  const ledgerId = randomUUID(), oldBoot = randomUUID();
  const previous = hostDbAtVersion1(file, ledgerId, 1);
  try {
    new HostWorkspaceBindings(previous).create(binding);
    const ledger = new HostReceiptLedger(previous, oldBoot);
    ledger.claim(completed);
    ledger.settle(completed.operationId, "succeeded", 2, { result: { saved: "before" } });
    ledger.claim(interrupted);
    previous.exec(`CREATE TRIGGER interrupt_upgrade BEFORE INSERT ON schema_migrations WHEN NEW.version = 17
      BEGIN SELECT RAISE(ABORT, 'interrupted host upgrade'); END;`);
  } finally { previous.close(); }

  expect(() => open().release()).toThrow("interrupted host upgrade");
  expect(isZerosDbOpen()).toBe(false);
  const copies = migrationBackups(file);
  expect(copies).toHaveLength(1);
  const probe = openSqlite(file, { fileMustExist: true });
  try {
    expect(classifyDatabaseSchema(probe, latestHostSchemaVersion())).toEqual({ kind: "versioned", version: 16 });
    expect(new HostReceiptLedger(probe, oldBoot).get(interrupted.operationId)).toMatchObject(interrupted);
    probe.exec("DROP TRIGGER interrupt_upgrade");
  } finally { probe.close(); }

  const later = { ...interrupted, operationId: randomUUID(), payloadDigest: "b".repeat(64), recordedAt: 2 };
  const adopted = open();
  try {
    expect(ensureHostIdentity(adopted.hostDb)).toEqual(identity);
    const ledger = new HostReceiptLedger(adopted.hostDb, adopted.bootId);
    expect(ledger.claim(interrupted)).toMatchObject({ state: "unknown", bootId: oldBoot });
    expect(() => ledger.settle(interrupted.operationId, "succeeded", 2)).toThrow(ReceiptSettleConflictError);
    expect(ledger.claim(later)).toBeUndefined();
    ledger.settle(later.operationId, "succeeded", 3, { result: { saved: true } });
  } finally { adopted.release(); }

  const prior = openSqlite(copies[0]!, { readonly: true });
  try {
    expect(classifyDatabaseSchema(prior, latestHostSchemaVersion())).toEqual({ kind: "versioned", version: 1 });
    expect(readHostLedgerId(prior)).toBe(ledgerId);
    expect(new HostReceiptLedger(prior, oldBoot).get(completed.operationId)?.outcome).toEqual({ result: { saved: "before" } });
    expect(new HostReceiptLedger(prior, oldBoot).get(later.operationId)).toBeUndefined();
  } finally { prior.close(); }
  const reopened = open();
  try {
    expect(readHostLedgerId(reopened.hostDb)).toBe(ledgerId);
    expect(new HostWorkspaceBindings(reopened.hostDb).get(binding.workspaceId)).toEqual({ ...binding, generation: 1 });
    const ledger = new HostReceiptLedger(reopened.hostDb, reopened.bootId);
    expect(ledger.claim(interrupted)).toMatchObject({ state: "unknown", bootId: oldBoot });
    expect(ledger.claim(completed)).toMatchObject({ state: "succeeded", bootId: oldBoot, outcome: { result: { saved: "before" } } });
    expect(ledger.claim(later)).toMatchObject({ state: "succeeded", bootId: adopted.bootId, outcome: { result: { saved: true } } });
  } finally { reopened.release(); }
}, windowsTimeout(60_000));
