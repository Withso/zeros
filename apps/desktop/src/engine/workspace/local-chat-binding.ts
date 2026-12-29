import { createHash, randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { WorkspaceScopeSchema, type WorkspaceScope } from "@zeros/protocol/workspace-client";
import { CHAT_BINDING_PREFIX } from "../db/chat-deletion";
import type { ChatRow } from "../db/chats";
import { openZerosDb, zerosDbFile } from "../db/database";
import { hasBufferedMessages } from "../db/messages";
import { zerosDataDir, zerosDbPath } from "../db/paths";
import { canonicalRepoRoot } from "../db/projects";
import { isManagedWorktreePath, WORKSPACE_OWNERSHIP_META_KEY } from "../git/state";
import { profileIdentity } from "../profile-identity";
import { inspectProfileOwner } from "../profile-owner";

const prefix = CHAT_BINDING_PREFIX;
const installation = "local.transcript-device.v1";
const hash = (...parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const writers = new WeakMap<ReturnType<typeof openZerosDb>, string>();

export function localWriter(bootId: string | undefined, accountId: string | null, connection: string) {
  if (!bootId || process.env.ZEROS_HOST_PROFILE || zerosDbFile() !== zerosDbPath()) return null;
  try {
    const data = realpathSync(zerosDataDir());
    const owner = inspectProfileOwner(data);
    if (owner?.bootId !== bootId || owner.pid !== process.pid || owner.mode === "host") return null;
    const { storage, profile } = profileIdentity(data, lstatSync(data, { bigint: true }));
    const db = openZerosDb();
    if (!writers.has(db)) {
      // Follow metadata updates only on this writer. A move, delete/reinsert or
      // older writer breaks the revision chain even if the original path returns.
      db.exec(`CREATE TEMP TRIGGER local_chat_revision AFTER UPDATE OF rev ON main.chats
        WHEN OLD.id = NEW.id AND OLD.workspace_id = NEW.workspace_id AND OLD.folder = NEW.folder
          AND NEW.archived = 0 AND NEW.source_chat_id IS NULL AND (NEW.kind IS NULL OR NEW.kind = 'chat')
        BEGIN UPDATE settings SET rev = NEW.rev
          WHERE key = '${prefix}' || NEW.id AND scope = 'local' AND rev = OLD.rev; END`);
      writers.set(db, randomUUID());
    }
    return { accountId, profileId: storage, generation: hash(profile, bootId, writers.get(db), connection, accountId) };
  } catch { return null; }
}
export type LocalTranscriptWriter = NonNullable<ReturnType<typeof localWriter>>;

interface Member {
  chatId: string; rev: number; workspaceId: string; projectId: string; repositoryId: string;
  number: number; created: number; origin: number; root: string; path: string; binding: string | null;
}

const members = `SELECT c.id chatId, c.rev, w.canonical_id workspaceId, w.number, w.created_at created,
    w.path, w.repo_root root, r.id repositoryId, r.canonical_id projectId, r.origin_revision origin, s.value binding
  FROM chats c JOIN workspaces w ON w.id = c.workspace_id AND w.path = c.folder
  JOIN repos r ON r.root_path = w.repo_root AND r.hidden = 0
  LEFT JOIN settings s ON s.key = '${prefix}' || c.id AND s.scope = 'local' AND s.rev = c.rev
    AND s.deprecated_at IS NULL AND s.user_id IS NULL
  WHERE c.archived = 0 AND (c.kind IS NULL OR c.kind = 'chat') AND c.source_chat_id IS NULL
    AND w.placement = 'local' AND w.organization_id IS NULL AND w.archived_at IS NULL
    AND w.id <> 'local-main' AND w.number > 0
    AND NOT EXISTS (SELECT 1 FROM workspace_lifecycle_journal WHERE workspace_id = w.id)
    AND NOT EXISTS (SELECT 1 FROM workspace_meta WHERE workspace_id = w.id AND key = '${WORKSPACE_OWNERSHIP_META_KEY}' AND value = 'adopted')
    AND NOT EXISTS (SELECT 1 FROM sync_tombstones WHERE kind = 'chat' AND id = c.id)`;

// Read the registry once per batch. A second spelling or a separately
// registered descendant makes folder-derived membership ambiguous.
function checkoutProofs() {
  const roots = openZerosDb().prepare<[], { path: string }>(
    "SELECT path FROM workspaces UNION ALL SELECT root_path AS path FROM repos WHERE root_path IS NOT NULL",
  ).all();
  const seen = new Set<string>(), ambiguous = new Set<string>();
  for (const row of roots) {
    const path = canonicalRepoRoot(row.path);
    if (seen.has(path)) ambiguous.add(path);
    seen.add(path);
    for (let p = dirname(path); p !== dirname(p); p = dirname(p)) ambiguous.add(p);
  }
  const proofs = new Map<string, string | null>();
  return (row: Member) => {
    if (proofs.has(row.path)) return proofs.get(row.path);
    let proof: string | null = null;
    try {
      if (!ambiguous.has(row.path) && seen.has(row.path) && isManagedWorktreePath(row.path)) {
        const checkout = lstatSync(join(row.path, ".git"), { bigint: true });
        const project = lstatSync(join(row.root, ".git"), { bigint: true });
        if (checkout.isFile() && project.isDirectory()) proof = hash(String(checkout.ino), String(project.ino));
      }
    } catch { /* An unavailable checkout retains its ordinary Local history. */ }
    proofs.set(row.path, proof);
    return proof;
  };
}

function fingerprint(row: Member, writer: LocalTranscriptWriter, deviceId: string, checkout: string) {
  return hash(writer.profileId, deviceId, row.chatId, row.workspaceId, row.number, row.created,
    row.path, row.repositoryId, row.projectId, row.origin, checkout);
}

function device() {
  const row = openZerosDb().prepare<[string], { value: string }>(
    "SELECT value FROM settings WHERE key = ? AND scope = 'local' AND deprecated_at IS NULL AND user_id IS NULL",
  ).get(installation);
  return z.uuid().safeParse(row?.value).data;
}

export function saveLocalChats<T>(writer: LocalTranscriptWriter, chats: ChatRow[], save: () => T): T {
  const db = openZerosDb();
  return db.transaction(() => {
    const fresh = db.prepare<[string], { id: string }>(`SELECT value AS id FROM json_each(?) AS incoming
      WHERE NOT EXISTS (SELECT 1 FROM chats WHERE id = incoming.value)
        AND NOT EXISTS (SELECT 1 FROM chat_messages WHERE chat_id = incoming.value)
        AND NOT EXISTS (SELECT 1 FROM sync_tombstones WHERE kind IN ('chat','msgreset') AND id = incoming.value)
        AND NOT EXISTS (SELECT 1 FROM turns WHERE chat_id = incoming.value)
        AND NOT EXISTS (SELECT 1 FROM reset_undo WHERE chat_id = incoming.value)
      GROUP BY value HAVING count(*) = 1`).all(JSON.stringify(chats.map(c => c.id)));
    const result = save();
    if (!fresh.length) return result;
    const rows = db.prepare<[string], Member>(members + " AND c.id IN (SELECT value FROM json_each(?))")
      .all(JSON.stringify(fresh.map(c => c.id)));
    if (!rows.length) return result;
    const proof = checkoutProofs();
    const insert = db.prepare("INSERT OR IGNORE INTO settings (key, value, scope, rev) VALUES (?, ?, 'local', ?)");
    let deviceId = device();
    for (const row of rows) {
      const checkout = proof(row);
      if (!checkout || hasBufferedMessages(row.chatId)) continue;
      if (!deviceId) {
        db.prepare("INSERT OR IGNORE INTO settings (key, value, scope) VALUES (?, ?, 'local')").run(installation, randomUUID());
        deviceId = device();
      }
      if (deviceId) insert.run(prefix + row.chatId, fingerprint(row, writer, deviceId, checkout), row.rev);
    }
    return result;
  }).immediate();
}

export function localScopes(writer: LocalTranscriptWriter, ids?: string[]): WorkspaceScope[] {
  const deviceId = device();
  if (!deviceId || ids?.length === 0) return [];
  const query = members + " AND s.value IS NOT NULL" + (ids ? " AND c.id IN (SELECT value FROM json_each(?))" : "");
  const rows = openZerosDb().prepare<string[], Member>(query).all(...(ids ? [JSON.stringify(ids)] : []));
  const scopes: WorkspaceScope[] = [];
  if (!rows.length) return [];
  const proof = checkoutProofs();
  for (const row of rows) {
    const checkout = proof(row);
    if (!checkout || row.binding !== fingerprint(row, writer, deviceId, checkout)) continue;
    const scope = WorkspaceScopeSchema.safeParse({
      placement: "local", accountId: writer.accountId, profileId: writer.profileId, deviceId,
      owner: "personal", ownerId: hash(deviceId, writer.profileId),
      chatId: row.chatId, workspaceId: row.workspaceId, projectId: row.projectId, repositoryId: row.repositoryId,
      accessRevision: hash(writer.generation, row.binding),
    });
    if (scope.success) scopes.push(scope.data);
  }
  return scopes;
}
