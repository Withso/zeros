import { chatSpeed, type ChatSpeed } from "@zeros/protocol/codex-service-tiers";
// ──────────────────────────────────────────────────────────
// Chats — the sidebar chat list in the unified Zeros DB
// ──────────────────────────────────────────────────────────
//
// The renderer's chat list (ChatThread / ChatRowWire) lived only in the
// Electron-main `zeros-agent-history.db`, reachable solely via IPC — so a relay
// client could not see the user's chats. This serves the chat list from the
// engine over the bridge instead. Desktop writes its chats through here, and
// optional remote relay clients read them.
//
// Shape mirrors the renderer's ChatRowWire (agent-history-client.ts) 1:1 —
// camelCase on the wire, snake_case in the table, numeric (ms) timestamps.
//
// NOTE: `bulkUpsert` is a MERGE, not a wholesale replace. The engine is a SHARED
// store (a remote client may create chats too); a destructive replace driven by one
// client's dbReplaceAllChats would clobber another client's chats. Deletes flow
// explicitly through deleteChat. Cross-client reconciliation uses revision sync.
// ──────────────────────────────────────────────────────────

import { localLineageIndex } from "./local-orchestration";
import { openZerosDb } from "./index";
import { composerModeSchema, type ComposerMode, type ComposerModeSnapshot } from "@zeros/protocol/composer-mode";
import { WORKSPACE_NAME_LIMIT } from "@zeros/protocol/workspace-display-name";
import { decodeStoredAgentMessage } from "@zeros/protocol/agent-messages";
import { isQuietTranscriptNotice } from "@zeros/protocol/provider-notice-policy";
import { nextRev, recordTombstone, clearTombstone, isChatErased } from "./sync";
import {
  coerceProviderBinding,
  coerceProviderMetadata,
  sameProviderBinding,
  type ProviderBinding,
  type ProviderMetadata,
} from "@zeros/protocol/identities";

// ── workspace_id stamping (v11) ────────────────────────────
//
// `chats.workspace_id` is a denormalized CACHE of the owning workspace,
// derived from `folder` (the agent cwd). The engine is the authority on the
// folder→workspace mapping (it holds the registry), so it injects a resolver
// here once at startup — `db/chats.ts` stays a dumb persister and never imports
// the workspace service (avoids a layering cycle). Same module-level-setter
// idiom as git/github.ts setTokenStore. When unset (e.g. a unit test that calls
// upsertChat directly), workspace_id falls back to NULL. The resolver maps:
// primary checkout → LOCAL_MAIN id, managed worktree → its id, plain/empty
// folder → null (no workspace). It is engine-authoritative: a remote client
// never supplies workspace_id — every upsert recomputes it from `folder`.
let resolveChatWorkspaceId: ((folder: string) => string | null) | null = null;

/** Wire the engine's authoritative folder→workspaceId resolver (called once at
 *  engine start with `(folder) => workspace.workspaceIdForCwd(folder)`). Pass
 *  `null` to clear it (test isolation). */
export function setChatWorkspaceResolver(
  fn: ((folder: string) => string | null) | null,
): void {
  resolveChatWorkspaceId = fn;
}

/** Resolve `folder` → owning workspace id for the cache column. Defensive:
 *  persistence must NEVER throw, so a resolver error degrades to NULL. */
/** The workspace a folder belongs to now, through the wired engine resolver. A
 * chat's cached workspace id can lag: create saves the chat before the new
 * workspace is listed. */
export function resolveWorkspaceIdForFolder(folder: string | null | undefined): string | null {
  return workspaceIdForChat(folder);
}

function workspaceIdForChat(folder: string | null | undefined): string | null {
  if (!resolveChatWorkspaceId) return null;
  try {
    return resolveChatWorkspaceId(folder ?? "") ?? null;
  } catch {
    return null;
  }
}

/** Mirrors the renderer's ChatRowWire. */
export interface ChatRow {
  id: string;
  /** Engine-owned; ordinary chat upserts never change authoring authority. */
  composerMode?: ComposerMode;
  composerModeRevision?: number;
  folder: string;
  agentId: string | null;
  agentName: string | null;
  model: string | null;
  effort: string;
  permissionMode: string;
  /** The EXACT agent mode id the user last selected in-session (lossless,
   *  unlike `permissionMode`), so bypass/auto survive a restart. null ≡ unset. */
  lastModeId: string | null;
  /** The mode to return to when the Plan toggle is switched off. null ≡ unset. */
  prePlanModeId: string | null;
  fast: boolean;
  speed?: ChatSpeed;
  /** Extra dirs Claude can access beyond `folder` (the `/add-dir` command).
   *  Absolute paths; persisted as a JSON-array TEXT column. */
  additionalDirectories: string[];
  title: string;
  createdAt: number;
  updatedAt: number;
  /** Deprecated compatibility locator for builds before the identity model.
   * Never use this as a live execution route. */
  sessionId: string | null;
  /** Optional on the wire for protocol-v8/legacy renderer compatibility. */
  providerBinding?: ProviderBinding | null;
  /** Optional on the wire for protocol-v8/legacy renderer compatibility. */
  providerMetadata?: ProviderMetadata | null;
  pinned: boolean;
  archived: boolean;
  sourceChatId: string | null;
  kind: string | null;
  /** Read-only lineage from `zeros local` links; never written by upserts. */
  parentChatId?: string | null;
  rootChatId?: string | null;
}

/** Stamp each chat with the parent and root recorded by Local orchestration. */
export function withChatLineage(rows: readonly ChatRow[]): ChatRow[] {
  const lineage = localLineageIndex();
  if (lineage.size === 0) return [...rows];
  return rows.map((row) => {
    const link = lineage.get(row.id);
    return link ? { ...row, parentChatId: link.parentChatId, rootChatId: link.rootChatId } : row;
  });
}

interface ChatDbRow {
  id: string;
  composer_mode: ComposerMode;
  composer_mode_revision: number;
  folder: string | null;
  agent_id: string | null;
  agent_name: string | null;
  model: string | null;
  effort: string | null;
  permission_mode: string | null;
  last_mode_id: string | null;
  pre_plan_mode_id: string | null;
  fast: number | null;
  speed: string | null;
  additional_directories: string | null;
  title: string | null;
  created_at: number | null;
  updated_at: number | null;
  session_id: string | null;
  provider_binding: string | null;
  provider_metadata: string | null;
  pinned: number;
  archived: number;
  source_chat_id: string | null;
  kind: string | null;
}

/** Parse a JSON-array TEXT column into a clean string[] (de-duped, non-empty).
 *  Tolerant: a NULL/legacy/corrupt value yields []. */
function parseDirs(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const v of parsed) {
      if (typeof v !== "string") continue;
      const p = v.trim();
      if (!p || seen.has(p)) continue;
      seen.add(p);
      out.push(p);
    }
    return out;
  } catch {
    return [];
  }
}

function safeJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function toChatRow(r: ChatDbRow): ChatRow {
  const parsedBinding = coerceProviderBinding(
    r.provider_binding ? safeJson(r.provider_binding) : null,
  );
  const providerBinding =
    parsedBinding && parsedBinding.providerId === r.agent_id
      ? parsedBinding
      : null;
  return {
    id: r.id,
    composerMode: r.composer_mode === "design" ? "design" : "code",
    composerModeRevision: r.composer_mode_revision ?? 0,
    folder: r.folder ?? "",
    agentId: r.agent_id,
    agentName: r.agent_name,
    model: r.model,
    effort: r.effort ?? "",
    permissionMode: r.permission_mode ?? "",
    lastModeId: r.last_mode_id ?? null,
    prePlanModeId: r.pre_plan_mode_id ?? null,
    fast: r.fast === 1,
    ...(r.fast === 1 && r.speed === "ultrafast" ? { speed: "ultrafast" as const } : {}),
    additionalDirectories: parseDirs(r.additional_directories),
    title: r.title ?? "",
    createdAt: r.created_at ?? 0,
    updatedAt: r.updated_at ?? 0,
    sessionId: r.session_id,
    providerBinding,
    providerMetadata: providerBinding
      ? coerceProviderMetadata(r.provider_metadata)
      : null,
    pinned: r.pinned === 1,
    archived: r.archived === 1,
    sourceChatId: r.source_chat_id,
    kind: r.kind,
  };
}

function toDbParams(c: ChatRow): Record<string, string | number | null> {
  const parsedBinding = coerceProviderBinding(c.providerBinding);
  const providerBinding =
    parsedBinding && parsedBinding.providerId === c.agentId
      ? parsedBinding
      : null;
  const providerMetadata = providerBinding
    ? coerceProviderMetadata(c.providerMetadata)
    : null;
  // Keep the old column as a downgrade locator, never as the canonical route.
  // Migrated Claude rows retain their old directory locator; new native
  // bindings mirror the provider resume id and never a current execution id.
  const compatibilitySessionId = providerBinding
    ? (providerBinding.legacySessionId ?? providerBinding.resumeId)
    : (c.sessionId ?? null);
  return {
    id: c.id,
    folder: c.folder ?? "",
    agent_id: c.agentId ?? null,
    agent_name: c.agentName ?? null,
    model: c.model ?? null,
    effort: c.effort ?? "",
    permission_mode: c.permissionMode ?? "",
    last_mode_id: c.lastModeId ?? null,
    pre_plan_mode_id: c.prePlanModeId ?? null,
    // SQLite values 0 and 1 retain the legacy Fast boolean encoding.
    fast: Number(chatSpeed(c.speed, c.fast) !== "off"),
    speed: c.speed === "ultrafast" ? c.speed : null,
    additional_directories: JSON.stringify(
      Array.isArray(c.additionalDirectories) ? c.additionalDirectories : [],
    ),
    title: c.title ?? "",
    created_at: typeof c.createdAt === "number" ? c.createdAt : 0,
    updated_at: typeof c.updatedAt === "number" ? c.updatedAt : 0,
    session_id: compatibilitySessionId,
    provider_binding: providerBinding ? JSON.stringify(providerBinding) : null,
    provider_metadata: providerMetadata
      ? JSON.stringify(providerMetadata)
      : null,
    pinned: c.pinned ? 1 : 0,
    archived: c.archived ? 1 : 0,
    source_chat_id: c.sourceChatId ?? null,
    kind: c.kind ?? null,
    // Engine-authoritative cache (v11): always recomputed from `folder`, never
    // taken from the client. NULL until the resolver is wired / for a folder
    // with no owning workspace.
    workspace_id: workspaceIdForChat(c.folder),
  };
}

const UPSERT_SQL = `
INSERT INTO chats (id, folder, agent_id, agent_name, model, effort, permission_mode,
                   last_mode_id, pre_plan_mode_id, fast, speed,
                   additional_directories, title,
                   created_at, updated_at, session_id, provider_binding, provider_metadata,
                   pinned, archived, source_chat_id, kind,
                   workspace_id, rev)
VALUES (@id, @folder, @agent_id, @agent_name, @model, @effort, @permission_mode,
        @last_mode_id, @pre_plan_mode_id, @fast, @speed,
        @additional_directories, @title,
        @created_at, @updated_at, @session_id, @provider_binding, @provider_metadata,
        @pinned, @archived, @source_chat_id, @kind,
        @workspace_id, @rev)
ON CONFLICT(id) DO UPDATE SET
  folder=excluded.folder, agent_id=excluded.agent_id, agent_name=excluded.agent_name,
  model=excluded.model, effort=excluded.effort, permission_mode=excluded.permission_mode,
  last_mode_id=excluded.last_mode_id, pre_plan_mode_id=excluded.pre_plan_mode_id,
  fast=excluded.fast, speed=excluded.speed, additional_directories=excluded.additional_directories,
  title=excluded.title, updated_at=excluded.updated_at,
  session_id=excluded.session_id, provider_binding=excluded.provider_binding,
  provider_metadata=excluded.provider_metadata,
  pinned=excluded.pinned, archived=excluded.archived,
  source_chat_id=excluded.source_chat_id, kind=excluded.kind,
  workspace_id=excluded.workspace_id, rev=excluded.rev`;
// NOTE: created_at is intentionally NOT in the UPDATE set. It is immutable after
// first insert — a coerced/streaming upsert from a remote client (coerceChatRow
// defaults a missing createdAt to 0) or a desktop write-through replaying
// renderer state would otherwise reset the real creation time, corrupting
// sort/age. The original INSERT value is preserved on every conflict.

/** Coerce an untrusted wire object (from a remote client) into a ChatRow, or
 *  null if it has no usable id. Defensive at the trust boundary. */
export function coerceChatRow(o: unknown): ChatRow | null {
  if (!o || typeof o !== "object") return null;
  const r = o as Record<string, unknown>;
  if (typeof r.id !== "string" || !r.id) return null;
  const str = (v: unknown): string => (typeof v === "string" ? v : "");
  const strOrNull = (v: unknown): string | null =>
    typeof v === "string" ? v : null;
  const num = (v: unknown): number =>
    typeof v === "number" && Number.isFinite(v) ? v : 0;
  const agentId = strOrNull(r.agentId);
  const providerBinding = coerceProviderBinding(r.providerBinding);
  return {
    id: r.id,
    folder: str(r.folder),
    composerMode: r.composerMode === "design" ? "design" : "code",
    composerModeRevision: typeof r.composerModeRevision === "number" && Number.isSafeInteger(r.composerModeRevision) && r.composerModeRevision >= 0 ? r.composerModeRevision : 0,
    agentId,
    agentName: strOrNull(r.agentName),
    model: strOrNull(r.model),
    effort: str(r.effort),
    permissionMode: str(r.permissionMode),
    lastModeId: strOrNull(r.lastModeId),
    prePlanModeId: strOrNull(r.prePlanModeId),
    fast: chatSpeed(r.speed, r.fast === true) !== "off",
    ...(r.speed === "ultrafast" ? { speed: r.speed } : {}),
    // Wire form is already a string[] (renderer threadToRow), but a remote
    // client is untrusted — keep only the string entries, drop the rest.
    additionalDirectories: Array.isArray(r.additionalDirectories)
      ? r.additionalDirectories.filter(
          (d): d is string => typeof d === "string",
        )
      : [],
    title: str(r.title),
    createdAt: num(r.createdAt),
    updatedAt: num(r.updatedAt),
    sessionId: strOrNull(r.sessionId),
    // A binding is owned by the selected provider. Refuse a cross-provider
    // binding at the untrusted relay boundary instead of handing it to an
    // adapter with different credentials/storage semantics.
    providerBinding:
      providerBinding && providerBinding.providerId === agentId
        ? providerBinding
        : null,
    providerMetadata:
      providerBinding && providerBinding.providerId === agentId
        ? coerceProviderMetadata(r.providerMetadata)
        : null,
    pinned: r.pinned === true,
    archived: r.archived === true,
    sourceChatId: strOrNull(r.sourceChatId),
    kind: strOrNull(r.kind),
  };
}

export function listChats(): ChatRow[] {
  const db = openZerosDb();
  const rows = db
    .prepare(
      `SELECT id, composer_mode, composer_mode_revision, folder, agent_id, agent_name, model, effort, permission_mode,
              last_mode_id, pre_plan_mode_id, fast, speed,
              additional_directories, title,
              created_at, updated_at, session_id, provider_binding, provider_metadata,
              pinned, archived, source_chat_id, kind
       FROM chats ORDER BY updated_at DESC`,
    )
    .all() as ChatDbRow[];
  return rows.map(toChatRow);
}

/** Read a single chat by id, or null. Used at the remote trust boundary to
 *  preserve host-only fields (`additionalDirectories`, `fast`) that a relay
 *  client may not set on upsert. */
export function getChat(id: string): ChatRow | null {
  if (!id) return null;
  const db = openZerosDb();
  const row = db
    .prepare(
      `SELECT id, composer_mode, composer_mode_revision, folder, agent_id, agent_name, model, effort, permission_mode,
              last_mode_id, pre_plan_mode_id, fast, speed,
              additional_directories, title,
              created_at, updated_at, session_id, provider_binding, provider_metadata,
              pinned, archived, source_chat_id, kind
       FROM chats WHERE id = ?`,
    )
    .get(id) as ChatDbRow | undefined;
  return row ? toChatRow(row) : null;
}

const CHAT_COLUMNS = `id, composer_mode, composer_mode_revision, folder, agent_id, agent_name, model, effort, permission_mode,
              last_mode_id, pre_plan_mode_id, fast, speed,
              additional_directories, title,
              created_at, updated_at, session_id, provider_binding, provider_metadata,
              pinned, archived, source_chat_id, kind`;

export function listChatsForFolder(folder: string, order: "updated" | "created" = "updated"): ChatRow[] {
  if (!folder) return [];
  // Match CHAT_SUMMARIES_SQL before toChatRow turns a missing creation time into zero.
  const orderBy = order === "created" ? "created_at DESC, rowid DESC" : "updated_at DESC";
  const rows = openZerosDb()
    .prepare(`SELECT ${CHAT_COLUMNS} FROM chats WHERE folder = ? ORDER BY ${orderBy}`)
    .all(folder) as ChatDbRow[];
  return rows.map(toChatRow).filter(row => !row.archived);
}

export type FolderChatClaim =
  | { status: "saved"; chat: ChatRow }
  | { status: "foreign" | "unbound" | "tombstoned" };

/**
 * Saves a chat only when it already lives in `folder` or never existed, in one
 * immediate transaction, so two writers can't both claim an absent id. Unlike
 * `upsertChat`, it never moves a chat between folders, adopts a chat with no
 * folder, or revives a deleted id. `build` receives the stored row (or null)
 * read inside the same transaction and returns the row to write.
 */
export function upsertChatIfOwnedOrAbsent(
  id: string,
  folder: string,
  build: (existing: ChatRow | null) => ChatRow,
): FolderChatClaim {
  if (!id || !folder) return { status: "unbound" };
  const db = openZerosDb();
  const tx = db.transaction((): FolderChatClaim => {
    const existing = getChat(id);
    if (existing && !existing.folder) return { status: "unbound" };
    if (existing && existing.folder !== folder) return { status: "foreign" };
    if (!existing && wasChatDeleted(id)) return { status: "tombstoned" };
    const row = build(existing);
    if (row.id !== id || row.folder !== folder) throw new Error("A claimed chat keeps its id and folder.");
    const params = toDbParams(row);
    db.prepare(UPSERT_SQL).run({ ...params, rev: nextRev() });
    adoptWorkspaceTitle(db, chatWorkspaceId(params), row);
    const saved = getChat(id);
    if (!saved) throw new Error("The chat was not saved.");
    return { status: "saved", chat: saved };
  });
  return tx.immediate();
}

export function wasChatDeleted(id: string): boolean {
  return !!openZerosDb().prepare("SELECT 1 FROM sync_tombstones WHERE kind = 'chat' AND id = ?").get(id);
}

/** Trusted durable-record restore only. Ordinary renderer upserts deliberately
 * ignore these fields so stale sidebar writes cannot change tool authority. */
export function restoreChatComposerModes(chats: readonly ChatRow[]): void {
  const db = openZerosDb();
  const update = db.prepare("UPDATE chats SET composer_mode = ?, composer_mode_revision = ?, rev = ? WHERE id = ?");
  db.transaction(() => {
    for (const chat of chats) {
      const mode = composerModeSchema.parse(chat.composerMode ?? "code");
      const revision = chat.composerModeRevision ?? 0;
      if (!Number.isSafeInteger(revision) || revision < 0) throw new Error("Invalid composer mode revision.");
      update.run(mode, revision, nextRev(), chat.id);
    }
  })();
}

/** Atomic compare-and-set for agent switches. Manual selection may omit the
 * revision; delayed agent requests must never overwrite a newer user choice. */
export function setChatComposerMode(
  id: string,
  mode: ComposerMode,
  expectedRevision?: number,
): ComposerModeSnapshot {
  composerModeSchema.parse(mode);
  const db = openZerosDb();
  return db.transaction(() => {
    const chat = getChat(id);
    if (!chat || chat.archived || chat.kind === "terminal")
      throw new Error("This conversation is unavailable for Design mode.");
    const revision = chat.composerModeRevision ?? 0;
    if (expectedRevision !== undefined && expectedRevision !== revision)
      throw new Error("Composer mode changed. Read design_capabilities before requesting another switch.");
    if ((chat.composerMode ?? "code") === mode) return { mode, revision };
    if (revision >= Number.MAX_SAFE_INTEGER) throw new Error("Composer mode revision exhausted.");
    db.prepare("UPDATE chats SET composer_mode = ?, composer_mode_revision = ?, rev = ? WHERE id = ?")
      .run(mode, revision + 1, nextRev(), id);
    return { mode, revision: revision + 1 };
  })();
}

/** The chat's agent cwd (`folder`) and cached owning workspace id
 *  (`workspace_id`, v11) — what the turns recorder needs to snapshot in the
 *  right directory and tag a turn with the workspace the Changes tab keys on.
 *  Returns null when the chat row is absent. */
export function getChatLocation(
  id: string,
): { folder: string | null; workspaceId: string | null } | null {
  if (!id) return null;
  const row = openZerosDb()
    .prepare("SELECT folder, workspace_id FROM chats WHERE id = ? LIMIT 1")
    .get(id) as
    | { folder: string | null; workspace_id: string | null }
    | undefined;
  return row ? { folder: row.folder, workspaceId: row.workspace_id } : null;
}

/** Titles a chat carries before it is named; they never name a workspace. */
const UNNAMED_CHAT_TITLES = new Set(["", "Untitled", "New chat"]);

/** The title a workspace takes from this chat: its first real name. Terminal
 *  tabs and archived chats never name a workspace. */
export function workspaceTitleFromChat(
  chat: Pick<ChatRow, "title" | "kind" | "archived">,
): string | null {
  if (chat.kind === "terminal" || chat.archived) return null;
  const title = (chat.title ?? "").normalize("NFC").replace(/\s+/g, " ").trim();
  if (UNNAMED_CHAT_TITLES.has(title)) return null;
  return Array.from(title).slice(0, WORKSPACE_NAME_LIMIT).join("");
}

function chatWorkspaceId(params: ReturnType<typeof toDbParams>): string | null {
  return typeof params.workspace_id === "string" ? params.workspace_id : null;
}

/** A new workspace is "Untitled" until one of its chats is first named (the
 *  first prompt's title, or the user's rename); it keeps that name after.
 *  Returns the workspace that adopted a title, if one did. */
function adoptWorkspaceTitle(
  db: ReturnType<typeof openZerosDb>,
  workspaceId: string | null,
  chat: ChatRow,
): string | null {
  const title = workspaceId ? workspaceTitleFromChat(chat) : null;
  if (!workspaceId || !title) return null;
  const adopted = db
    .prepare("UPDATE workspaces SET title = ? WHERE id = ? AND title IS NULL")
    .run(title, workspaceId);
  return adopted.changes > 0 ? workspaceId : null;
}

/** Persist a chat. Returns the workspace whose title it just set, if any. */
export function upsertChat(c: ChatRow): string | null {
  if (!c?.id) return null;
  const db = openZerosDb();
  const tx = db.transaction(() => {
    if (isChatErased(c.id)) return null;
    const params = toDbParams(c);
    db.prepare(UPSERT_SQL).run({ ...params, rev: nextRev() });
    // A (re)created chat is alive again — drop any stale tombstone so a later pull
    // doesn't delete it.
    clearTombstone("chat", c.id);
    return adoptWorkspaceTitle(db, chatWorkspaceId(params), c);
  });
  return tx();
}

/** A name somebody gave from another device. Narrow and with a newer `updated_at`, like the changes below.
 * Null: the chat isn't in that folder. `titled`: the workspace that took the name over. */
export function renameChat(id: string, folder: string, title: string): { titled: string | null } | null {
  const db = openZerosDb();
  return db.transaction(() => {
    const chat = getChat(id);
    if (!chat || chat.folder !== folder || chat.archived) return null;
    if (chat.title === title) return { titled: null };
    db.prepare("UPDATE chats SET title = ?, updated_at = MAX(?, updated_at + 1), rev = ? WHERE id = ?").run(title, Date.now(), nextRev(), id);
    return { titled: adoptWorkspaceTitle(db, resolveWorkspaceIdForFolder(folder), { ...chat, title }) };
  }).immediate();
}

/** Engine-owned permission posture change (an approved plan returns a chat to
 * its pre-plan mode). Narrow, so a concurrent provider-identity write is never
 * rolled back by a stale full-row copy; `updated_at` moves so renderers adopt
 * it over their older mirror. */
export function updateChatPermissionMode(
  id: string,
  mode: { permissionMode: string; lastModeId: string | null; prePlanModeId: string | null },
  now = Date.now(),
): boolean {
  const db = openZerosDb();
  const result = db
    .prepare(
      "UPDATE chats SET permission_mode = ?, last_mode_id = ?, pre_plan_mode_id = ?, updated_at = ?, rev = ? WHERE id = ?",
    )
    .run(mode.permissionMode, mode.lastModeId, mode.prePlanModeId, now, nextRev(), id);
  return result.changes > 0;
}

/** Persist a provider resume handle learned after session creation (Claude
 * publishes its native id from the first streamed init event). This narrow
 * engine-owned update avoids round-tripping the whole chat row through the
 * renderer, which can unmount on tab close before its effect runs.
 *
 * The selected agent remains authoritative and every identity column changes
 * in one SQL statement. Omitted metadata means "not refined by this event",
 * not "erase the last confirmed snapshot". */
export function updateChatProviderIdentity(
  chatId: string,
  agentId: string,
  binding: ProviderBinding,
  metadata?: ProviderMetadata | null,
): boolean {
  if (!chatId || !agentId) return false;
  const providerBinding = coerceProviderBinding(binding);
  if (!providerBinding || providerBinding.providerId !== agentId) return false;
  const hasMetadata = metadata !== undefined;
  const providerMetadata = hasMetadata
    ? coerceProviderMetadata(metadata)
    : null;
  const compatibilitySessionId =
    providerBinding.legacySessionId ?? providerBinding.resumeId;
  const result = openZerosDb()
    .prepare(
      `UPDATE chats
       SET session_id = @session_id,
           provider_binding = @provider_binding,
           provider_metadata = CASE
             WHEN @has_metadata = 1 THEN @provider_metadata
             ELSE provider_metadata
           END,
           rev = @rev
       WHERE id = @id AND agent_id = @agent_id`,
    )
    .run({
      id: chatId,
      agent_id: agentId,
      session_id: compatibilitySessionId,
      provider_binding: JSON.stringify(providerBinding),
      provider_metadata: providerMetadata
        ? JSON.stringify(providerMetadata)
        : null,
      has_metadata: hasMetadata ? 1 : 0,
      rev: nextRev(),
    });
  return result.changes > 0;
}

/** Attach the provider result of a fork to an already-created Zeros
 * conversation. The destination's Zeros identity and lifecycle metadata exist
 * first; this compare-and-set only fills its previously-empty opaque provider
 * reference. The transaction also verifies the source still has the exact
 * folder and binding that was forked, so a concurrent source rebind cannot
 * attach an obsolete provider child. */
export function attachChatProviderIdentityIfUnbound(
  chatId: string,
  agentId: string,
  expectedSourceChatId: string,
  expectedSourceFolder: string,
  expectedDestinationFolder: string,
  expectedSourceBinding: ProviderBinding,
  binding: ProviderBinding,
): boolean {
  if (
    !chatId ||
    !agentId ||
    !expectedSourceChatId ||
    !expectedSourceFolder ||
    !expectedDestinationFolder
  )
    return false;
  const providerBinding = coerceProviderBinding(binding);
  const sourceBinding = coerceProviderBinding(expectedSourceBinding);
  if (
    !providerBinding ||
    !sourceBinding ||
    providerBinding.kind !== "native" ||
    sourceBinding.kind !== "native" ||
    providerBinding.providerId !== agentId ||
    sourceBinding.providerId !== agentId ||
    sameProviderBinding(providerBinding, sourceBinding)
  ) {
    return false;
  }
  const compatibilitySessionId =
    providerBinding.legacySessionId ?? providerBinding.resumeId;
  const db = openZerosDb();
  const tx = db.transaction(() => {
    const source = db
      .prepare(
        `SELECT agent_id, folder, provider_binding
           FROM chats
          WHERE id = ?
          LIMIT 1`,
      )
      .get(expectedSourceChatId) as
      | {
          agent_id: string | null;
          folder: string | null;
          provider_binding: string | null;
        }
      | undefined;
    const persistedSourceBinding = coerceProviderBinding(
      source?.provider_binding ? safeJson(source.provider_binding) : null,
    );
    if (
      source?.agent_id !== agentId ||
      source.folder !== expectedSourceFolder ||
      !sameProviderBinding(persistedSourceBinding, sourceBinding)
    ) {
      return false;
    }
    const result = db
      .prepare(
        `UPDATE chats
          SET session_id = @session_id,
              provider_binding = @provider_binding,
              provider_metadata = NULL,
              rev = @rev
        WHERE id = @id
          AND agent_id = @agent_id
          AND source_chat_id = @source_chat_id
          AND folder = @folder
          AND session_id IS NULL
          AND provider_binding IS NULL`,
      )
      .run({
        id: chatId,
        agent_id: agentId,
        source_chat_id: expectedSourceChatId,
        folder: expectedDestinationFolder,
        session_id: compatibilitySessionId,
        provider_binding: JSON.stringify(providerBinding),
        rev: nextRev(),
      });
    return result.changes > 0;
  });
  return tx();
}

/** Explicitly detach a provider conversation after that provider confirmed it
 * no longer exists (or the user reset a pristine same-agent chat). The
 * compare-and-clear guard prevents a delayed renderer write from erasing a
 * newer binding learned by the engine after the reset was requested. */
export function clearChatProviderIdentity(
  chatId: string,
  agentId: string,
  expected: string | ProviderBinding,
): boolean {
  const expectedBinding = coerceProviderBinding(expected);
  const expectedResumeId =
    typeof expected === "string" ? expected : expectedBinding?.resumeId;
  if (!chatId || !agentId || !expectedResumeId) return false;
  const db = openZerosDb();
  const tx = db.transaction(() => {
    const row = db
      .prepare(
        "SELECT session_id, provider_binding FROM chats WHERE id = ? AND agent_id = ?",
      )
      .get(chatId, agentId) as
      | { session_id: string | null; provider_binding: string | null }
      | undefined;
    const binding = coerceProviderBinding(
      row?.provider_binding ? safeJson(row.provider_binding) : null,
    );
    const providerMatches = expectedBinding
      ? sameProviderBinding(binding, expectedBinding)
      : binding?.providerId === agentId &&
        binding.resumeId === expectedResumeId;
    const legacyMatches =
      !expectedBinding && !binding && row?.session_id === expectedResumeId;
    if (!providerMatches && !legacyMatches) {
      return false;
    }
    const result = db
      .prepare(
        `UPDATE chats
            SET session_id = NULL,
                provider_binding = NULL,
                provider_metadata = NULL,
                rev = @rev
          WHERE id = @id AND agent_id = @agent_id`,
      )
      .run({ id: chatId, agent_id: agentId, rev: nextRev() });
    return result.changes > 0;
  });
  return tx();
}

export function deleteChat(id: string): void {
  if (!id) return;
  const db = openZerosDb();
  const tx = db.transaction(() => {
    db.prepare("DELETE FROM chats WHERE id = ?").run(id);
    recordTombstone("chat", id); // so the delete propagates on the next pull
  });
  tx();
}

/** Merge a batch (the desktop's dbReplaceAllChats write-through). Non-destructive
 *  — never deletes chats it doesn't see (those may belong to another client). */
export function bulkUpsertChats(chats: ChatRow[]): string[] {
  const db = openZerosDb();
  const stmt = db.prepare(UPSERT_SQL);
  const tx = db.transaction((rows: ChatRow[]) => {
    const titled: string[] = [];
    for (const c of rows) {
      if (!c?.id || isChatErased(c.id)) continue;
      const params = toDbParams(c);
      stmt.run({ ...params, rev: nextRev() });
      clearTombstone("chat", c.id);
      const adopted = adoptWorkspaceTitle(db, chatWorkspaceId(params), c);
      if (adopted) titled.push(adopted);
    }
    return titled;
  });
  return tx(chats);
}

/** Name every still-Untitled workspace from its earliest named chat. Covers
 *  workspaces whose chats were named before workspaces had titles, and chats
 *  whose owning workspace was resolved after they were saved. Idempotent. */
export function adoptWorkspaceTitlesFromChats(): string[] {
  const db = openZerosDb();
  const rows = db
    .prepare(
      `SELECT c.workspace_id AS workspaceId, c.title AS title, c.kind AS kind, c.archived AS archived
         FROM chats c JOIN workspaces w ON w.id = c.workspace_id
        WHERE w.title IS NULL
        ORDER BY c.workspace_id, c.created_at, c.rowid`,
    )
    .all() as { workspaceId: string; title: string | null; kind: string | null; archived: number }[];
  const titles = new Map<string, string>();
  for (const row of rows) {
    if (titles.has(row.workspaceId)) continue;
    const title = workspaceTitleFromChat({ title: row.title ?? "", kind: row.kind, archived: row.archived === 1 });
    if (title) titles.set(row.workspaceId, title);
  }
  if (titles.size === 0) return [];
  const adopt = db.prepare("UPDATE workspaces SET title = ? WHERE id = ? AND title IS NULL");
  return db.transaction(() =>
    [...titles].flatMap(([workspaceId, title]) => (adopt.run(title, workspaceId).changes > 0 ? [workspaceId] : [])),
  )();
}

/** One-time backfill of `workspace_id` for chats that predate v11 (the column
 *  defaults to NULL). Resolves each NULL row's `folder` through the wired engine
 *  resolver. Idempotent + cheap after the first pass (the `WHERE workspace_id IS
 *  NULL` filter narrows to plain-folder chats, which legitimately stay NULL).
 *  Deliberately does NOT bump `rev`: this is a cache fill, not a user-visible
 *  change, so it must not trigger a full re-pull on every relay client — the id
 *  rides along on each chat's next natural upsert instead. No-op until the
 *  resolver is wired (setChatWorkspaceResolver). */
export function backfillChatWorkspaceIds(): number {
  if (!resolveChatWorkspaceId) return 0;
  const db = openZerosDb();
  const rows = db
    .prepare("SELECT id, folder FROM chats WHERE workspace_id IS NULL")
    .all() as { id: string; folder: string | null }[];
  if (rows.length === 0) return 0;
  const upd = db.prepare("UPDATE chats SET workspace_id = ? WHERE id = ?");
  let filled = 0;
  const tx = db.transaction(() => {
    for (const r of rows) {
      const wsId = workspaceIdForChat(r.folder);
      if (wsId) {
        upd.run(wsId, r.id);
        filled += 1;
      }
    }
  });
  tx();
  return filled;
}

/** Move every chat anchored at `oldFolder` (the folder itself OR any subfolder)
 *  to `newFolder`, re-stamping the cached `workspace_id` from the new location.
 *  Used when a worktree is RESTORED to a different on-disk path than it was
 *  archived from (the "always succeeds" restore can fork a new path on a
 *  collision): without this the chats stay bound to the old, now-
 *  nonexistent folder and EVERY agent spawn fails the cwd-exists gate
 *  (gateway.ts resolveAgentCwd) with "the chat's folder no longer exists".
 *  Bumps `rev` so the move propagates to relay clients. Returns the count moved. */
export function rebindChatsFolder(
  oldFolder: string,
  newFolder: string,
  workspaceIdOverride?: string,
  owns?: (folder: string) => boolean,
): number {
  if (!oldFolder || !newFolder || oldFolder === newFolder) return 0;
  const db = openZerosDb();
  const prefix = oldFolder.endsWith("/") ? oldFolder : oldFolder + "/";
  // Escape LIKE metacharacters in the literal prefix (real paths contain `_` —
  // e.g. the `ws_<id>` basename — and `_`/`%` would otherwise act as wildcards
  // and over-match sibling folders). One pass, backslash-prefixing `\`/`%`/`_`,
  // paired with the ESCAPE clause below; the trailing `%` stays a real wildcard.
  const likePrefix = prefix.replace(/[\\%_]/g, "\\$&");
  const rows = db
    .prepare(
      "SELECT id, folder, updated_at FROM chats WHERE folder = ? OR folder LIKE ? ESCAPE '\\'",
    )
    .all(oldFolder, likePrefix + "%") as {
    id: string;
    folder: string | null;
    updated_at: number;
  }[];
  const owned = rows.filter(({ folder }) => folder && (folder === oldFolder || folder.startsWith(prefix)) && (!owns || owns(folder)));
  if (owned.length === 0) return 0;
  const upd = db.prepare(
    "UPDATE chats SET folder = ?, workspace_id = ?, updated_at = ?, rev = ? WHERE id = ?",
  );
  const tx = db.transaction(() => {
    for (const r of owned) {
      // Exact match → newFolder; a subfolder → re-root its tail under newFolder
      // so a chat opened in a worktree subdir keeps its relative location.
      const folder =
        r.folder === oldFolder
          ? newFolder
          : newFolder + (r.folder ?? "").slice(oldFolder.length);
      upd.run(
        folder,
        workspaceIdOverride ?? workspaceIdForChat(folder),
        Math.max(Date.now(), r.updated_at + 1),
        nextRev(),
        r.id,
      );
    }
  });
  tx();
  return owned.length;
}

export interface ChatSummaryRow {
  chatId: string;
  title: string;
  folder: string;
  summary: string;
  summaryAt: number;
  agentId: string | null;
  agentName: string | null;
  /** Prompts the user sent to this agent — nothing else.
   *
   *  This was `COUNT(*)` over the persisted rows until 2026-07-30, and that
   *  number was indefensible on a pill: tool calls and reasoning each persist
   *  a row, so a chat the user could see was two questions long reported "55
   *  messages". A count nobody can reproduce by looking at the chat is worse
   *  than no count, and the founder's call was to count the one thing that IS
   *  legible — how many times you asked.
   *
   *  It is also now the SAME set the `summary` subquery draws its text from,
   *  and the same set `groupMessagesIntoTurns` opens a turn for — so the pill's
   *  number, the pill's label and the concise transcript the pill attaches all
   *  describe one thing.
   *
   *  Auto-actions (Create PR, Commit & Push — see AgentTextMessage.autoAction)
   *  ARE counted. Zeros sent the text, but it occupies a real user turn in the
   *  timeline and in the transcript, and excluding it would make this number
   *  disagree with the document it advertises. */
  userMessageCount: number;
  /** Epoch ms of the newest message, or 0 for a chat with none. Drives the
   *  "last active" line in the transcript hover preview and NOTHING else —
   *  deliberately not the sort key (see below). */
  lastMessageAt: number;
}

/** Prior chats in a folder that have ≥1 user message, each carrying its FIRST
 *  user message as the "summary" — feeds the empty chat's transcript pill row.
 *  Explicit summaries were never written (the Summarize button is unwired), so
 *  the value is always the first user message; summaryAt 0.
 *
 *  ORDERING (2026-07-30). This used to be `ORDER BY chats.updated_at DESC`,
 *  which looked like activity order and was not: `updated_at` is bumped only by
 *  title/settings writes and the `TOUCH_CHAT` reducer, and TOUCH_CHAT has zero
 *  dispatch sites. The persist-on-emit path writes `chat_messages` and never
 *  touches the parent row, so the key was effectively "when the AI title
 *  landed" — near-creation order with jitter from later renames.
 *
 *  It is now creation order, newest first, for two reasons:
 *
 *   • `created_at` is the one column here that cannot drift. It is
 *     deliberately excluded from the upsert's ON CONFLICT DO UPDATE set (see
 *     the note on CHAT_UPSERT_SQL) precisely so a coerced remote write can't
 *     corrupt sort/age.
 *   • It holds still. `MAX(created_at)` activity order re-sorts the row under
 *     the user's cursor every time a background agent finishes a turn — you
 *     reach for the second pill and click the third.
 *
 *  The `rowid` tiebreak is load-bearing, not decoration: `created_at` is
 *  INTEGER with no NOT NULL and no default, and `coerceChatRow` defaults a
 *  missing createdAt to 0, so legacy and coerced rows collapse into one tie
 *  that would otherwise order arbitrarily per query. rowid is insertion order.
 *
 *  ARCHIVED chats are included. A chat's transcript does not become less
 *  useful when its tab is closed — it is usually MORE useful, because you
 *  closed the tab when the work finished. Open-vs-closed is not a distinction
 *  this list makes anywhere.
 *
 *  The SQL is a named constant, and exported, ONLY so db.test.ts can run
 *  EXPLAIN QUERY PLAN over the exact text that ships: the user-prompt count's
 *  cost hangs on a partial index whose use SQLite decides syntactically, and
 *  the query returns identical rows with or without it — just two orders of
 *  magnitude slower. A behavioural test cannot see that; the plan can. */
export const CHAT_SUMMARIES_SQL = `SELECT chats.id AS chatId, chats.title AS title, chats.folder AS folder,
              chats.agent_id AS agentId, chats.agent_name AS agentName,
              (SELECT json_extract(cm.payload, '$.text') FROM chat_messages cm
                 WHERE cm.chat_id = chats.id AND cm.kind = 'text'
                   AND json_extract(cm.payload, '$.role') = 'user'
                   AND json_extract(cm.payload, '$.text') IS NOT NULL
                 ORDER BY cm.ord ASC LIMIT 1) AS summary,
              -- The one term here that cannot short-circuit, so it is the one
              -- that needs an index: idx_chat_messages_user_text (migration
              -- 25) is PARTIAL on exactly this predicate. SQLite only uses a
              -- partial index when it can syntactically prove the query
              -- implies the index's WHERE, so keep these two terms in this
              -- order and in this spelling — a rewrite silently falls back to
              -- a full scan of every message in the folder with no error.
              -- db.test.ts pins the plan.
              (SELECT COUNT(*) FROM chat_messages cm
                 WHERE cm.chat_id = chats.id AND cm.kind = 'text'
                   AND json_extract(cm.payload, '$.role') = 'user') AS userMessageCount,
              latest.msg_id AS msgId, latest.kind, latest.payload, latest.created_at AS lastMessageAt
         FROM chats
         JOIN chat_messages latest ON latest.rowid = (SELECT cm.rowid FROM chat_messages cm
           WHERE cm.chat_id = chats.id ORDER BY cm.created_at DESC LIMIT 1)
        WHERE chats.folder = ? AND chats.id != ?
          AND EXISTS (SELECT 1 FROM chat_messages cm WHERE cm.chat_id = chats.id
                        AND cm.kind = 'text' AND json_extract(cm.payload, '$.role') = 'user')
        ORDER BY chats.created_at DESC, chats.rowid DESC`;

/** What names a chat: its first real prompt — a person's message or another
 * agent's brief, never a Zeros Local note — and whether the agent has
 * answered it (a reply or a tool call; a model-fallback notice is not one).
 * The renderer names Untitled chats from this, open or not. */
export interface ChatTitleSeed {
  chatId: string;
  messageId: string;
  prompt: string;
  answered: boolean;
}

const MAX_TITLE_SEED_CHATS = 50;

export function chatTitleSeeds(chatIds: readonly string[]): ChatTitleSeed[] {
  if (chatIds.length > MAX_TITLE_SEED_CHATS) throw new Error(`Ask for at most ${MAX_TITLE_SEED_CHATS} chats at a time.`);
  const db = openZerosDb();
  // Keep the first two predicates in this order and spelling so the partial
  // index idx_chat_messages_user_text applies (see CHAT_SUMMARIES_SQL).
  const first = db.prepare(
    `SELECT cm.msg_id AS messageId, cm.ord AS ord, json_extract(cm.payload, '$.text') AS prompt
       FROM chat_messages cm
      WHERE cm.chat_id = ? AND cm.kind = 'text'
        AND json_extract(cm.payload, '$.role') = 'user'
        AND json_extract(cm.payload, '$.localNote') IS NULL
        AND json_extract(cm.payload, '$.text') IS NOT NULL
      ORDER BY cm.ord ASC LIMIT 1`,
  );
  // Answered: the agent replied or used a tool, or the prompt's turn ended
  // (a failed first turn still names its chat, as it does on screen).
  const answered = db.prepare(
    `SELECT (EXISTS (SELECT 1 FROM chat_messages cm
                      WHERE cm.chat_id = ? AND cm.ord > ?
                        AND (cm.kind = 'tool'
                             OR (cm.kind = 'text' AND json_extract(cm.payload, '$.role') = 'agent'
                                 AND json_extract(cm.payload, '$.modelFallback') IS NULL
                                 AND json_extract(cm.payload, '$.wakeupNotice') IS NULL
                                 AND length(trim(coalesce(json_extract(cm.payload, '$.text'), ''))) > 0)))
             OR EXISTS (SELECT 1 FROM turns t WHERE t.chat_id = ? AND t.turn_id = ? AND t.status != 'running')) AS answered`,
  );
  const out: ChatTitleSeed[] = [];
  for (const chatId of new Set(chatIds)) {
    if (!chatId) continue;
    const row = first.get(chatId) as { messageId: string; ord: number; prompt: unknown } | undefined;
    if (!row || typeof row.prompt !== "string" || !row.prompt.trim()) continue;
    const reply = answered.get(chatId, row.ord, chatId, row.messageId) as { answered: number };
    out.push({ chatId, messageId: row.messageId, prompt: row.prompt, answered: reply.answered === 1 });
  }
  return out;
}

export function summariesForFolder(
  folder: string,
  excludeChatId?: string,
): ChatSummaryRow[] {
  if (!folder) return [];
  const db = openZerosDb();
  const rows = db
    .prepare(CHAT_SUMMARIES_SQL)
    .all(folder, excludeChatId ?? "") as {
    chatId: string;
    title: string | null;
    folder: string | null;
    agentId: string | null;
    agentName: string | null;
    summary: string | null;
    userMessageCount: number | null;
    lastMessageAt: number | null;
    msgId: string;
    kind: string;
    payload: string;
  }[];
  const trailingRows = db.prepare("SELECT msg_id AS msgId, kind, payload, created_at AS createdAt FROM chat_messages WHERE chat_id = ? ORDER BY created_at DESC");
  const lastVisibleAt = (row: typeof rows[number]): number => {
    const createdAt = row.lastMessageAt ?? 0;
    if (!isQuietTranscriptNotice(decodeStoredAgentMessage({ ...row, createdAt }, "local"))) return createdAt;
    for (const tail of trailingRows.iterate(row.chatId) as Iterable<Parameters<typeof decodeStoredAgentMessage>[0]>) {
      if (!isQuietTranscriptNotice(decodeStoredAgentMessage(tail, "local"))) return tail.createdAt;
    }
    return 0;
  };
  return rows.map((r) => ({
    chatId: r.chatId,
    title: r.title ?? "",
    folder: r.folder ?? "",
    summary: r.summary ?? "",
    summaryAt: 0,
    agentId: r.agentId,
    agentName: r.agentName,
    // The EXISTS gate above uses the IDENTICAL predicate, so every row that
    // reaches here has at least one — the pill can never draw a 0.
    userMessageCount: r.userMessageCount ?? 0,
    lastMessageAt: lastVisibleAt(r),
  }));
}

/** Chats changed since a pull cursor (rev > since), oldest-change first. The delta
 *  half of db.pull — paired with tombstonesSince('chat', since) for deletes. */
export function listChatsSince(since: number): ChatRow[] {
  const rows = openZerosDb()
    .prepare(
      `SELECT id, composer_mode, composer_mode_revision, folder, agent_id, agent_name, model, effort, permission_mode,
              last_mode_id, pre_plan_mode_id, fast, speed,
              additional_directories, title,
              created_at, updated_at, session_id, provider_binding, provider_metadata,
              pinned, archived, source_chat_id, kind
       FROM chats WHERE rev > ? ORDER BY rev`,
    )
    .all(since) as ChatDbRow[];
  return rows.map(toChatRow);
}
