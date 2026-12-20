import { decodeStoredAgentMessage } from "@zeros/protocol/agent-messages";
import { randomUUID } from "node:crypto";
import { constants, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, assert, expect, it } from "vitest";
import { pagesCanvas, pagesDirectory, pagesManifest } from "../../design/__tests__/pages-fixtures";
import { stageContextGraphAttachment } from "../../files/context-graph";
import { getWorkspaceByCanonicalId, getWorkspaceById } from "../../git/state";
import { git } from "../../host/__tests__/host-process-fixtures";
import { getChat, getChatLocation } from "../chats";
import {
  closeZerosDbStrict, isZerosDbOpen, openZerosDb, resumeZerosDbAfterRuntimeHandoff,
  sealZerosDbForRuntimeHandoff, setZerosDbPathForTesting, UnsupportedDatabaseSchemaError,
} from "../database";
import { mcpAccountForRepo } from "../mcp-servers";
import { searchMessages, upsertChatMessage, windowChatMessages } from "../messages";
import { classifyDatabaseSchema, migrationBackups, prepareMigrationBackup } from "../migration-backup";
import { latestSchemaVersion, MIGRATIONS } from "../migrations";
import { listProjects, projectIdForRoot } from "../projects";
import { openSqlite } from "../sqlite";
import { headRev } from "../sync";

const dirs: string[] = [];
afterEach(() => {
  setZerosDbPathForTesting(null);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir() {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "zeros-adopt-")));
  dirs.push(dir);
  return dir;
}

function priorDatabase(file: string) {
  const db = openSqlite(file);
  try {
    db.pragma("journal_mode = WAL");
    db.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL DEFAULT (datetime('now')))");
    for (const migration of MIGRATIONS.filter(m => m.version <= 55)) {
      // The released v21 already has the column repaired by v22.
      if (migration.version !== 22) db.exec(migration.up);
      db.prepare("INSERT INTO schema_migrations (version, name) VALUES (?, ?)").run(migration.version, migration.name);
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

const openStrict = () => openZerosDb({ requireMigrationBackup: true });

it("adopts a populated WAL snapshot and resumes the same worktree without reverting a later message", async () => {
  const root = tempDir();
  const repo = join(root, "repo"), tree = join(root, "worktree");
  git(root, "init", "-q", "-b", "main", repo);
  git(repo, "commit", "--allow-empty", "-qm", "base");
  git(repo, "worktree", "add", "-q", "-b", "feature", tree);
  const design = join(tree, pagesDirectory);
  mkdirSync(join(design, "meta"), { recursive: true });
  writeFileSync(join(design, "meta/design.toml"), pagesManifest);
  writeFileSync(join(design, "meta/canvas.json"), JSON.stringify(pagesCanvas));
  for (const frame of Object.values(pagesCanvas.frames)) {
    mkdirSync(dirname(join(design, frame.source)), { recursive: true });
    writeFileSync(join(design, frame.source), "<main>draft</main>");
  }
  git(tree, "add", pagesDirectory);
  const home = join(design, pagesCanvas.frames.home.source);
  writeFileSync(home, "<main>unstaged edit</main>");
  const attachment = await stageContextGraphAttachment(tree, {
    attachmentId: "note", filename: "note.txt", base64: Buffer.from("attached note").toString("base64"),
  });
  assert(attachment.ok && attachment.relativePath);
  const gitState = git(tree, "status", "--porcelain");
  const project = projectIdForRoot(repo), canonical = randomUUID(), workspace = randomUUID();
  const server = randomUUID(), account = randomUUID();
  const organization = randomUUID(), cloud = randomUUID();
  const original = { msgId: "first", kind: "text", createdAt: 1, payload: JSON.stringify({
    id: "first", kind: "text", role: "user", text: "review", createdAt: 1,
    attachments: [{ kind: "text", name: "note.txt", mimeType: "text/plain", attachmentId: "note", diskPath: attachment.relativePath }],
  }) };
  const source = join(root, "source.db"), candidate = join(root, "zeros.db");
  const old = priorDatabase(source);
  try {
    old.prepare("INSERT INTO repos (id, canonical_id, name, root_path, repo_slug) VALUES (?, ?, 'web', ?, 'web')")
      .run(project, canonical, repo);
    const insert = old.prepare(`INSERT INTO workspaces
      (id, canonical_id, repo_slug, repo_root, branch, base_branch, path, status, created_at, organization_id, placement)
      VALUES (?, ?, 'web', ?, ?, 'main', ?, 'in-progress', 1, ?, ?)`);
    insert.run("ws_123abc-main", randomUUID(), repo, "main", repo, null, "local");
    insert.run("ws_456def-feature", workspace, repo, "feature", tree, organization, "local");
    insert.run(cloud, randomUUID(), repo, "cloud", `cloud://${organization}/${cloud}`, organization, "cloud");
    old.prepare(`INSERT INTO chats (id, folder, workspace_id, kind, title, agent_id, session_id)
      VALUES ('chat', ?, 'ws_456def-feature', 'chat', 'Review', 'claude', 'saved-session')`).run(tree);
    old.prepare("INSERT INTO mcp_servers (id, name, transport, auth, url, source) VALUES (?, 'docs', 'http', 'oauth', 'https://example.invalid', 'added')").run(server);
    old.prepare("INSERT INTO mcp_accounts (id, server_id) VALUES (?, ?)").run(account, server);
    old.prepare("INSERT INTO mcp_account_repos (server_id, repo_id, account_id) VALUES (?, ?, ?)").run(server, project, account);
    old.pragma("wal_checkpoint(TRUNCATE)");
    old.transaction(() => {
      old.exec("UPDATE sync_meta SET next_rev = 2 WHERE id = 0");
      old.prepare(`INSERT INTO chat_messages (chat_id, msg_id, ord, kind, payload, content, created_at, rev)
        VALUES ('chat', 'first', 1, 'text', ?, 'review', 1, 1)`).run(original.payload);
    })();
    const backup = prepareMigrationBackup(old, source, latestSchemaVersion());
    assert(backup.outcome === "created");
    copyFileSync(backup.file, candidate, constants.COPYFILE_EXCL);
  } finally { old.close(); }

  setZerosDbPathForTesting(candidate);
  const db = openStrict();
  expect(classifyDatabaseSchema(db, latestSchemaVersion())).toEqual({ kind: "versioned", version: latestSchemaVersion() });
  expect(db.pragma("foreign_key_check")).toEqual([]);
  expect(listProjects([])).toMatchObject([{ id: project, canonicalId: canonical, repoRoot: repo }]);
  expect(getWorkspaceById("ws_123abc-main")).toMatchObject({ organizationId: null, placement: "local", number: 1 });
  expect(getWorkspaceById(cloud)).toMatchObject({ organizationId: organization, placement: "cloud", number: null });
  expect(getWorkspaceByCanonicalId(workspace)).toMatchObject({
    id: "ws_456def-feature", organizationId: organization, placement: "local", number: 1, path: tree, branch: "feature",
  });
  expect(getChat("chat")).toMatchObject({ title: "Review", agentId: "claude", sessionId: "saved-session" });
  expect(getChatLocation("chat")).toEqual({ folder: tree, workspaceId: "ws_456def-feature" });
  expect(mcpAccountForRepo(server, project)?.id).toBe(account);
  expect(windowChatMessages("chat", 10)).toEqual([original]);
  expect(searchMessages("review", 1, { folder: tree })).toMatchObject([{ chatId: "chat", msgId: "first" }]);
  const later = { msgId: "second", kind: "text", createdAt: 2, payload: JSON.stringify({
    id: "second", kind: "text", role: "agent", text: "acknowledged", createdAt: 2,
  }) };
  upsertChatMessage("chat", later);
  const revision = headRev();
  sealZerosDbForRuntimeHandoff();
  expect(() => openStrict()).toThrow(/sealed/);
  resumeZerosDbAfterRuntimeHandoff();
  expect(headRev()).toBe(revision);
  const messages = windowChatMessages("chat", 10);
  expect(messages).toEqual([original, later]);
  const restored = decodeStoredAgentMessage(messages[0]!, "local");
  assert(restored.kind === "text" && restored.attachments?.[0]?.diskPath);
  expect(readFileSync(join(tree, restored.attachments[0].diskPath), "utf8")).toBe("attached note");
  expect(readFileSync(join(design, "meta/design.toml"), "utf8")).toBe(pagesManifest);
  expect(JSON.parse(readFileSync(join(design, "meta/canvas.json"), "utf8"))).toEqual(pagesCanvas);
  expect(readFileSync(home, "utf8")).toBe("<main>unstaged edit</main>");
  expect(git(tree, "branch", "--show-current")).toBe("feature");
  expect(git(tree, "status", "--porcelain")).toBe(gitState);
  closeZerosDbStrict();

  const copies = migrationBackups(candidate);
  expect(copies).toHaveLength(1);
  const before = openSqlite(copies[0]!, { readonly: true });
  try {
    expect(before.pragma("integrity_check", { simple: true })).toBe("ok");
    expect(classifyDatabaseSchema(before, latestSchemaVersion())).toEqual({ kind: "versioned", version: 55 });
    expect(before.prepare("SELECT payload FROM chat_messages").all()).toEqual([{ payload: original.payload }]);
    expect(before.prepare("SELECT next_rev - 1 AS rev FROM sync_meta WHERE id = 0").get()).toEqual({ rev: revision - 1 });
  } finally { before.close(); }
});

it("rolls back the schema change when recording migration 56 fails", () => {
  const file = join(tempDir(), "zeros.db");
  const prior = priorDatabase(file);
  try {
    prior.exec(`INSERT INTO chats (id, title) VALUES ('chat', 'saved');
      CREATE TRIGGER reject_step BEFORE INSERT ON schema_migrations WHEN NEW.version = 56
      BEGIN SELECT RAISE(ABORT, 'interrupted step'); END;`);
  } finally { prior.close(); }
  setZerosDbPathForTesting(file);
  expect(openStrict).toThrow("interrupted step");
  expect(isZerosDbOpen()).toBe(false);
  const probe = openSqlite(file, { readonly: true });
  try {
    expect(classifyDatabaseSchema(probe, latestSchemaVersion())).toEqual({ kind: "versioned", version: 55 });
    expect(probe.prepare("SELECT name FROM sqlite_master WHERE name = 'session_records'").get()).toBeUndefined();
    expect(probe.prepare("SELECT title FROM chats WHERE id = 'chat'").get()).toEqual({ title: "saved" });
  } finally { probe.close(); }
});

it("refuses a newer database before changing its journal in strict mode", () => {
  const file = join(tempDir(), "zeros.db");
  setZerosDbPathForTesting(file);
  const db = openStrict();
  db.pragma("journal_mode = DELETE");
  db.prepare("INSERT INTO schema_migrations (version, name) VALUES (?, 'future')").run(latestSchemaVersion() + 1);
  closeZerosDbStrict();
  const bytes = readFileSync(file);
  expect(openStrict).toThrow(UnsupportedDatabaseSchemaError);
  expect(() => openZerosDb()).toThrow(UnsupportedDatabaseSchemaError);
  sealZerosDbForRuntimeHandoff();
  expect(resumeZerosDbAfterRuntimeHandoff).toThrow("could not resume");
  expect(isZerosDbOpen()).toBe(false);
  expect(readFileSync(file).equals(bytes)).toBe(true);
});
