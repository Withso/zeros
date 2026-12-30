// ──────────────────────────────────────────────────────────
// Turns — agent request→response cycles in the unified Zeros DB (v13)
// ──────────────────────────────────────────────────────────
//
// A turn = one `prompt()` call: a user message, the agent's work (tools,
// thinking, narration) and a concluding answer, plus the set of files the agent
// itself edited. The renderer always GROUPED messages into turns at display time
// (turn-container.ts); this records the turn as a durable row so we can show a
// per-turn footer (duration + file pills), filter the Changes tab to a turn, and
// "reset to this point".
//
// `turnId` = the opening user message's msg_id — stable, unique, and already the
// key truncateChatMessagesFrom() truncates from (the transcript half of reset).
// `pre_snapshot`/`post_snapshot` are hidden snapshot-commit OIDs (see
// git/turns-git.ts); null when the chat folder isn't a git work tree.
// ──────────────────────────────────────────────────────────

import { openZerosDb } from "./index";
import { isChatErased, nextRev } from "./sync";
import {
  turnHistoryCursorSchema,
  type TurnHistoryCursor,
} from "@zeros/protocol/changes-history";
import {
  isTurnCommitSha,
  TURN_COMMIT_LOOKUP_LIMIT,
  cleanTurnRun,
  type TurnCommitLink,
  observedFiles, type SkippedFile,
  type TurnRunInfo,
} from "@zeros/protocol/turns";

export type TurnFileStatus = "added" | "modified" | "deleted" | "renamed";

export interface TurnFile {
  path: string;
  tooLarge?: boolean;
  oldPath?: string;
  status: TurnFileStatus;
  additions: number;
  deletions: number;
}

export type TurnStatus = "running" | "completed" | "failed" | "cancelled";

/** One model's share of a turn's bill (the usage popover rows). */
export interface TurnModelUsage {
  model: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd?: number;
}

/** Per-turn token/cost usage, persisted as JSON on the turn row so
 *  the footer's usage popover survives reloads. Mirrors core TurnUsage
 *  (reasoningTokens deliberately never rendered — 2026-07-13 decision). */
export interface TurnUsageJson {
  accountingVersion?: 1;
  revision?: number;
  costKind?: "estimated" | "reported";
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  totalCostUsd?: number;
  perModel?: TurnModelUsage[];
}

export interface TurnRow {
  chatId: string;
  turnId: string;
  /** Owning workspace (matches chats.workspace_id — the Changes-tab key). null
   *  for a chat in a plain/non-git folder. */
  workspaceId: string | null;
  /** The agent cwd this turn ran in (chats.folder). */
  folder: string | null;
  agentId: string | null;
  ord: number;
  summary: string | null;
  startedAt: number;
  endedAt: number | null;
  stopReason: string | null;
  status: TurnStatus;
  preSnapshot: string | null;
  postSnapshot: string | null;
  files: TurnFile[];
  beforeUntracked?: string[];
  skippedFiles?: SkippedFile[];
  /** Tokens/cost for this turn (null when the agent reported none). */
  usage: TurnUsageJson | null;
  /** Full SHAs this turn's own tools committed (see TurnInfo.commits). */
  commits: string[];
  /** The model, effort and API time it ran with (see TurnInfo.run). */
  run: TurnRunInfo | null;
}

export interface TurnDbRow {
  chat_id: string;
  turn_id: string;
  workspace_id: string | null;
  folder: string | null;
  agent_id: string | null;
  ord: number;
  summary: string | null;
  started_at: number;
  ended_at: number | null;
  stop_reason: string | null;
  status: string;
  pre_snapshot: string | null;
  post_snapshot: string | null;
  files: string | null;
  usage: string | null;
  /** Absent from reset-undo rows captured before migration v45. */
  commits?: string | null;
  observation?: string | null;
  /** Absent from reset-undo rows captured before migration v48. */
  run?: string | null;
  rev: number;
}

function parseCommits(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(isTurnCommitSha) : [];
  } catch {
    return [];
  }
}

function readStoredFiles(raw: string | null): TurnFile[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed as TurnFile[] : [];
  } catch {
    return [];
  }
}

function readRun(raw: string | null | undefined): TurnRunInfo | null {
  if (!raw) return null;
  try { return cleanTurnRun(JSON.parse(raw)); } catch { return null; }
}

type TurnObservation = Pick<TurnRow, "files" | "postSnapshot" | "skippedFiles" | "beforeUntracked">;

function readObservation(raw: string | null | undefined): TurnObservation | undefined {
  if (!raw) return;
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed?.files)) return parsed as TurnObservation;
  } catch { /* The legacy columns still provide a usable turn. */ }
}

type StoredTurnUsage = TurnUsageJson & {
  _sources?: Array<{ id: string; usage: TurnUsageJson }>;
};
function parseUsage(raw: string | null, includeSources = false): StoredTurnUsage | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    if (includeSources) return parsed as StoredTurnUsage;
    const { _sources: _receipts, ...usage } = parsed;
    return usage as TurnUsageJson;
  } catch { return null; }
}

const USAGE_COUNTERS = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens", "totalCostUsd"] as const;
function sumUsageSources(usages: TurnUsageJson[]): TurnUsageJson {
  if (usages.length === 1) return { ...usages[0] };
  const result: TurnUsageJson = { accountingVersion: 1 };
  for (const key of USAGE_COUNTERS) {
    if (usages.every((u) => typeof u[key] === "number")) {
      result[key] = Math.round(usages.reduce((sum, u) => sum + u[key]!, 0) * 1e12) / 1e12;
    }
  }
  if (usages.some((u) => u.costKind === "estimated")) result.costKind = "estimated";
  else if (usages.some((u) => u.costKind === "reported")) result.costKind = "reported";
  return result;
}

export function toTurnRow(r: TurnDbRow, resettableOnly = false): TurnRow {
  const stored = readObservation(r.observation);
  const observation = resettableOnly ? undefined : stored;
  return {
    chatId: r.chat_id,
    turnId: r.turn_id,
    workspaceId: r.workspace_id,
    folder: r.folder,
    agentId: r.agent_id,
    ord: r.ord,
    summary: r.summary,
    startedAt: r.started_at,
    endedAt: r.ended_at,
    stopReason: r.stop_reason,
    status: (r.status as TurnStatus) ?? "completed",
    preSnapshot: r.pre_snapshot,
    postSnapshot: observation ? observation.postSnapshot : r.post_snapshot,
    files: observation?.files ?? readStoredFiles(r.files),
    ...(resettableOnly && stored?.beforeUntracked ? { beforeUntracked: stored.beforeUntracked } : {}),
    ...(resettableOnly && r.observation != null && !stored ? { skippedFiles: [{ path: "" }] }
      : resettableOnly && stored?.skippedFiles !== undefined ? { skippedFiles: stored.skippedFiles } : {}),
    usage: parseUsage(r.usage),
    commits: parseCommits(r.commits),
    run: readRun(r.run),
  };
}

const SELECT_COLS = `chat_id, turn_id, workspace_id, folder, agent_id, ord, summary,
  started_at, ended_at, stop_reason, status, pre_snapshot, post_snapshot, files, usage, commits, observation, run, rev`;

function preObservation(input: { beforeUntracked?: string[]; skippedFiles?: SkippedFile[] }) {
  return input.skippedFiles?.length || input.beforeUntracked?.length
    ? JSON.stringify({ files: [], postSnapshot: null, skippedFiles: input.skippedFiles, beforeUntracked: input.beforeUntracked }) : null;
}

/** A reset, a later attempt or a completed turn must win over a late capture. */
export function attachTurnSnapshot(input: {
  chatId: string; turnId: string; startedAt: number; folder: string; preSnapshot: string | null;
  skippedFiles: SkippedFile[]; beforeUntracked?: string[];
}): boolean {
  return openZerosDb().prepare(
    `UPDATE turns SET folder = ?, pre_snapshot = ?, observation = ?, rev = ?
     WHERE chat_id = ? AND turn_id = ? AND started_at = ? AND status = 'running' AND pre_snapshot IS NULL`,
  ).run(input.folder, input.preSnapshot, preObservation(input), nextRev(), input.chatId, input.turnId, input.startedAt).changes === 1;
}

/** Record a turn as it STARTS (status='running'), before the agent runs. `ord`
 *  is MAX+1 within the chat so turns sort chronologically even across sessions.
 *  Idempotent on (chat_id, turn_id): a retried start updates the running row
 *  rather than duplicating it. */
export function startTurn(input: {
  chatId: string;
  turnId: string;
  workspaceId: string | null;
  folder: string | null;
  agentId: string | null;
  summary: string | null;
  startedAt: number;
  preSnapshot: string | null;
  beforeUntracked?: string[];
  skippedFiles?: SkippedFile[];
}): void {
  if (!input.chatId || !input.turnId || isChatErased(input.chatId)) return;
  const observation = preObservation(input);
  const db = openZerosDb();
  const existing = db
    .prepare("SELECT ord FROM turns WHERE chat_id = ? AND turn_id = ? LIMIT 1")
    .get(input.chatId, input.turnId) as { ord: number } | undefined;
  if (existing) {
    db.prepare(
      `UPDATE turns SET workspace_id = ?, folder = ?, agent_id = ?, summary = ?,
        started_at = ?, status = 'running', ended_at = NULL, stop_reason = NULL,
        pre_snapshot = ?, post_snapshot = NULL, files = NULL, observation = ?, rev = ?
       WHERE chat_id = ? AND turn_id = ?`,
    ).run(
      input.workspaceId,
      input.folder,
      input.agentId,
      input.summary,
      input.startedAt,
      input.preSnapshot,
      observation,
      nextRev(),
      input.chatId,
      input.turnId,
    );
    return;
  }
  const maxRow = db
    .prepare("SELECT MAX(ord) AS max FROM turns WHERE chat_id = ?")
    .get(input.chatId) as { max: number | null };
  const nextOrd = (maxRow?.max ?? 0) + 1;
  db.prepare(
    `INSERT INTO turns (chat_id, turn_id, workspace_id, folder, agent_id, ord, summary,
      started_at, status, pre_snapshot, observation, rev)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?)`,
  ).run(
    input.chatId,
    input.turnId,
    input.workspaceId,
    input.folder,
    input.agentId,
    nextOrd,
    input.summary,
    input.startedAt,
    input.preSnapshot,
    observation,
    nextRev(),
  );
}

/** Turn rows still marked `running` — at engine boot these are necessarily
 *  crash orphans (no prompt can be in flight yet). The boot janitor walks them
 *  to finish attribution (post snapshot + authored files from the persisted
 *  transcript) before settling them `failed`, so a crashed turn's file changes
 *  stay visible to "Reset to this point" instead of silently escaping it. */
export function listRunningTurns(): TurnRow[] {
  const rows = openZerosDb()
    .prepare(`SELECT ${SELECT_COLS} FROM turns WHERE status = 'running'`)
    .all() as TurnDbRow[];
  return rows.map(row => toTurnRow(row, true));
}

/** One unattributed finished turn plus the `rev` that ordered it in the page —
 * the walk's resume cursor. */
export interface UnattributedTurn {
  turn: TurnRow;
  rev: number;
  observation?: TurnObservation;
}

/** One page of finished turns that retained both snapshots but recorded no
 * authored files. finishTurn deliberately keeps those refs when the trees
 * differ: they are the recovery net for a provider/tool shape that escaped
 * attribution. A boot repair can safely revisit this set and compare-and-set
 * its file list without disturbing a concurrently corrected row.
 *
 * Paged and cursored rather than returned whole, because the repair cannot mark
 * the rows it leaves alone (see db/janitor-state.ts) and this set is NOT small:
 * a turn that merely ran while another agent wrote to the same worktree lands
 * in it legitimately, up to the per-chat snapshot retention cap.
 *
 * `afterRev` walks by `rev`, not by `started_at`: `rev` comes from the global
 * monotonic sequence at FINISH time, so a turn that settles after a pass always
 * sorts after that pass's cursor. Ordering by start time instead would let a
 * long-running turn — or a crash orphan settled at the next boot, which keeps
 * its original `started_at` — land behind the cursor and never be seen. */
export function listUnattributedFinishedTurns(
  options: { afterRev?: number; limit?: number } = {},
): UnattributedTurn[] {
  const afterRev = Math.max(0, options.afterRev ?? 0);
  const limit = Math.max(1, Math.trunc(options.limit ?? 500));
  const rows = openZerosDb()
    .prepare(
      `SELECT ${SELECT_COLS} FROM turns
       WHERE status <> 'running'
         AND pre_snapshot IS NOT NULL
         AND post_snapshot IS NOT NULL
         AND (files IS NULL OR files = '[]')
         AND rev > ?
       ORDER BY rev ASC
       LIMIT ?`,
    )
    .all(afterRev, limit) as TurnDbRow[];
  // `rev` rides alongside the row rather than on TurnRow itself: turns.list
  // hands TurnRow straight to clients, and the internal sync counter is not
  // part of that wire shape.
  return rows.map((row) => ({
    turn: toTurnRow(row, true), rev: row.rev, observation: readObservation(row.observation),
  }));
}

/** Repair both projections only while the captured checkpoints are current. */
export function repairTurnFiles(
  { turn, rev }: UnattributedTurn,
  files: TurnFile[],
  observation: TurnObservation | undefined,
): boolean {
  if (files.length === 0) return false;
  const result = openZerosDb()
    .prepare(
      `UPDATE turns SET files = ?, observation = ?, rev = ?
       WHERE chat_id = ? AND turn_id = ? AND rev = ?
         AND (files IS NULL OR files = '[]')`,
    )
    .run(JSON.stringify(files), observation ? JSON.stringify(observation) : null,
      nextRev(), turn.chatId, turn.turnId, rev);
  return result.changes > 0;
}

/** Apply an absolute usage snapshot to an existing exact owner only. */
export function updateTurnUsage(chatId: string, turnId: string, agentId: string, usage: TurnUsageJson, executionId = agentId): boolean {
  if (!usage || usage.accountingVersion !== 1 || !Number.isSafeInteger(usage.revision) || (usage.revision ?? 0) < 1) return false;
  for (const key of USAGE_COUNTERS) {
    const value = usage[key];
    if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value) || value < 0)) return false;
  }
  const turn = getTurn(chatId, turnId);
  if (!turn || turn.agentId !== agentId) return false;
  const row = openZerosDb().prepare("SELECT usage FROM turns WHERE chat_id = ? AND turn_id = ?").get(chatId, turnId) as { usage: string | null };
  const stored = parseUsage(row.usage, true);
  const sources = stored?._sources ?? [];
  const previous = sources.find((source) => source.id === executionId);
  if (previous && (previous.usage.revision ?? 0) >= usage.revision!) return false;
  const sourceUsage = { ...usage } as StoredTurnUsage;
  delete sourceUsage._sources;
  if (previous) previous.usage = sourceUsage;
  else sources.push({ id: executionId, usage: sourceUsage });
  // The engine rejects retired execution routes. Fold old immutable receipts
  // to bound pathological repeated rebuilds of the same user prompt.
  if (sources.length > 16) {
    const oldest = sources.splice(0, 2);
    sources.unshift({ id: "retired", usage: sumUsageSources(oldest.map((s) => s.usage)) });
  }
  const next: StoredTurnUsage = { ...sumUsageSources(sources.map((s) => s.usage)),
    revision: Math.max((stored?.revision ?? 0) + 1, usage.revision!), _sources: sources };
  openZerosDb().prepare("UPDATE turns SET usage = ?, rev = ? WHERE chat_id = ? AND turn_id = ?")
    .run(JSON.stringify(next), nextRev(), chatId, turnId);
  return true;
}

/** Finalize a turn when the agent's `prompt()` resolves (or fails). Sets the end
 *  time, stop reason, status, post-snapshot, and the authored file set. A no-op
 *  if the start row never landed (defensive). */
export function finishTurn(
  chatId: string,
  turnId: string,
  patch: {
    endedAt: number;
    stopReason: string | null;
    status: TurnStatus;
    postSnapshot: string | null;
    files: TurnFile[];
    skippedFiles?: SkippedFile[];
    resettablePaths?: ReadonlySet<string>;
    resetBaseline?: TurnObservation;
    /** Tokens/cost this turn billed; omitted/null when the agent
     *  reported none. Existing newer snapshots survive finalization. */
    usage?: TurnUsageJson | null;
    /** Resolved full SHAs this turn committed; omitted/empty when none. */
    commits?: string[];
    /** What ran the turn; omitted keeps what an earlier settle recorded. */
    run?: TurnRunInfo | null;
  },
): void {
  if (!chatId || !turnId) return;
  const db = openZerosDb();
  const row = db.prepare("SELECT usage FROM turns WHERE chat_id = ? AND turn_id = ?").get(chatId, turnId) as { usage: string | null } | undefined;
  const existing = parseUsage(row?.usage ?? null, true);
  // A result may have been persisted before a failure, or a background result
  // may have extended it while the post-turn Git snapshot was being captured.
  const usage = existing?._sources || !patch.usage || (existing?.revision ?? 0) > (patch.usage.revision ?? 0)
    ? existing : patch.usage;
  // Previous desktop versions read these two columns directly for Reset.
  const { resetBaseline, resettablePaths } = patch;
  const skippedFiles = patch.skippedFiles?.length ? patch.skippedFiles : undefined;
  const files = observedFiles(resetBaseline?.files ??
    (resettablePaths ? patch.files.filter(file => resettablePaths.has(file.path)) : patch.files), skippedFiles ?? []);
  const postSnapshot = resetBaseline ? resetBaseline.postSnapshot : patch.postSnapshot;
  const observation = skippedFiles || postSnapshot !== patch.postSnapshot || files.length !== patch.files.length
    ? JSON.stringify({ files: patch.files, postSnapshot: patch.postSnapshot, skippedFiles }) : null;
  db.prepare(
    `UPDATE turns SET ended_at = ?, stop_reason = ?, status = ?, post_snapshot = ?,
       files = ?, observation = ?, usage = ?, commits = ?, run = COALESCE(?, run), rev = ?
     WHERE chat_id = ? AND turn_id = ?`,
  ).run(
    patch.endedAt,
    patch.stopReason,
    patch.status,
    postSnapshot,
    JSON.stringify(files),
    observation,
    usage ? JSON.stringify(usage) : null,
    patch.commits?.length ? JSON.stringify(patch.commits) : null,
    (() => { const run = cleanTurnRun(patch.run); return run ? JSON.stringify(run) : null; })(),
    nextRev(),
    chatId,
    turnId,
  );
}

export function getTurn(chatId: string, turnId: string, options?: { resettableOnly: boolean }): TurnRow | null {
  const r = openZerosDb()
    .prepare(
      `SELECT ${SELECT_COLS} FROM turns WHERE chat_id = ? AND turn_id = ? LIMIT 1`,
    )
    .get(chatId, turnId) as TurnDbRow | undefined;
  return r ? toTurnRow(r, options?.resettableOnly) : null;
}

/** Which turn rows belong to a workspace. The primary checkout also owns its
 * legacy 'local-main' rows; a managed one also owns rows with no workspace id
 * recorded in its own checkout. */
function turnOwner(
  workspaceId: string,
  options: { localMainRoots?: string[]; unownedRoots?: string[] },
): { owner: string; params: string[] } {
  const roots = options.localMainRoots;
  if (roots?.length)
    return {
      owner: `(workspace_id IN (?, 'local-main') AND folder IN (${roots.map(() => "?").join(",")}))`,
      params: [workspaceId, ...roots],
    };
  const unowned = options.unownedRoots ?? [];
  return unowned.length
    ? { owner: `(workspace_id = ? OR (workspace_id IS NULL AND folder IN (${unowned.map(() => "?").join(",")})))`,
        params: [workspaceId, ...unowned] }
    : { owner: "workspace_id = ?", params: [workspaceId] };
}

/** File-changing turns for a workspace, NEWEST first (the Changes dropdown).
 *  No-op/conversational/denied turns remain in the per-chat timeline so reset
 *  can still truncate the transcript correctly, but they are not change
 *  filters and must never appear as misleading "0 files" entries here. Ordered
 *  by wall-clock start — `ord` is per-CHAT (MAX+1 within a chat) so it can't order
 *  ACROSS the chats that share a workspace; `started_at` is the cross-chat
 *  signal. Immutable identities break ties: updating a row's rev must never
 *  move it across a pagination cursor or change an inclusive range. */
export function listTurnsForWorkspace(
  workspaceId: string,
  limit = 200,
  offset = 0,
  before = Number.MAX_SAFE_INTEGER,
  options: {
    localMainRoots?: string[];
    after?: TurnHistoryCursor;
    /** A managed workspace's checkout roots. A turn recorded before its chat
     * knew the workspace (the first turn of a new one) has no workspace id;
     * its folder is this checkout. */
    unownedRoots?: string[];
  } = {},
): TurnRow[] {
  if (
    !Number.isSafeInteger(limit) ||
    limit < -1 ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(before)
  )
    throw new Error("Invalid turn history pagination");
  if (!workspaceId) return [];
  if (options.after) turnHistoryCursorSchema.parse(options.after);
  const { owner, params: ownerParams } = turnOwner(workspaceId, options);
  const cursor = options.after;
  const rows = openZerosDb()
    .prepare(
      `SELECT ${SELECT_COLS} FROM turns
       WHERE ${owner} AND started_at <= ? AND (
         CASE WHEN json_valid(observation) THEN json_array_length(observation, '$.files') > 0
              ELSE files IS NOT NULL AND files <> '[]' END
       )
       ${cursor ? "AND (started_at, chat_id, turn_id) < (?, ?, ?)" : ""}
       ORDER BY started_at DESC, chat_id DESC, turn_id DESC LIMIT ? OFFSET ?`,
    )
    .all(
      ...ownerParams,
      before,
      ...(cursor ? [cursor.startedAt, cursor.chatId, cursor.turnId] : []),
      limit,
      cursor ? 0 : offset,
    ) as TurnDbRow[];
  return rows.map(row => toTurnRow(row)).filter((turn) => turn.files.length > 0);
}

/** All turns for a single chat, OLDEST first (ord asc) — reset walks these. */
export function listTurnsForChat(chatId: string, options?: { resettableOnly: boolean }): TurnRow[] {
  if (!chatId) return [];
  const rows = openZerosDb()
    .prepare(
      `SELECT ${SELECT_COLS} FROM turns WHERE chat_id = ? ORDER BY ord ASC`,
    )
    .all(chatId) as TurnDbRow[];
  return rows.map(row => toTurnRow(row, options?.resettableOnly));
}

/** Whether another chat had a turn in this worktree during the observation window. */
export function hasOverlappingSiblingTurn(folder: string, chatId: string, since: number, through: number): boolean {
  return !!openZerosDb().prepare(
    `SELECT 1 FROM turns WHERE folder = ? AND chat_id <> ?
      AND started_at <= ? AND (ended_at IS NULL OR ended_at >= ?) LIMIT 1`,
  ).get(folder, chatId, through, since);
}

/** Whether any chat of this workspace had a turn at some moment between the two times. */
export function hasTurnDuring(workspace: { id: string; path: string }, since: number, through: number): boolean {
  return !!openZerosDb().prepare(
    "SELECT 1 FROM turns WHERE (workspace_id = ? OR folder = ?) AND started_at <= ? AND (ended_at IS NULL OR ended_at >= ?) LIMIT 1",
  ).get(workspace.id, workspace.path, through, since);
}

/** Delete a turn and every LATER turn of the same chat (ord >= the target's).
 *  This is the turns-table half of "reset to this point" — paired with
 *  truncateChatMessagesFrom for the transcript. Returns the deleted turn ids so
 *  the caller can drop their snapshot refs. */
export function deleteTurnsFrom(
  chatId: string,
  turnId: string,
): { turnIds: string[] } {
  if (!chatId || !turnId) return { turnIds: [] };
  const db = openZerosDb();
  const cursor = db
    .prepare("SELECT ord FROM turns WHERE chat_id = ? AND turn_id = ? LIMIT 1")
    .get(chatId, turnId) as { ord: number } | undefined;
  if (!cursor) return { turnIds: [] };
  const ids = db
    .prepare("SELECT turn_id FROM turns WHERE chat_id = ? AND ord >= ?")
    .all(chatId, cursor.ord) as { turn_id: string }[];
  db.prepare("DELETE FROM turns WHERE chat_id = ? AND ord >= ?").run(
    chatId,
    cursor.ord,
  );
  return { turnIds: ids.map((r) => r.turn_id) };
}

/** Delete every turn row for a chat — the turns table has no FK to chats, so a
 *  chat deletion doesn't cascade here. The chat's hidden snapshot refs are
 *  cleaned separately (git/turns-git.deleteAllChatSnapshotRefs). */
export function deleteTurnsForChat(chatId: string): void {
  if (!chatId) return;
  openZerosDb().prepare("DELETE FROM turns WHERE chat_id = ?").run(chatId);
}

/** Turn ids of this chat OUTSIDE the newest `keep`, that still carry a snapshot
 *  ref — i.e. the ones whose snapshots the retention cap should prune. Caller
 *  deletes the refs (deleteSnapshotRefs) then calls clearTurnSnapshots so the
 *  row stays (dropdown/footer still list it) but stops pointing at gc-able
 *  commits. */
export function turnsWithSnapshotsBeyond(
  chatId: string,
  keep: number,
  options: { preserveAuthored?: boolean } = {},
): string[] {
  if (!chatId) return [];
  // All Turns and explicit ranges depend on authored snapshots throughout the
  // chat's lifetime. Only unattributed recovery checkpoints may expire.
  const candidate = options.preserveAuthored
    ? "AND (files IS NULL OR files = '[]') AND observation IS NULL"
    : "";
  const rows = openZerosDb()
    .prepare(
      `SELECT turn_id FROM turns
       WHERE chat_id = ?
         ${candidate}
         AND (pre_snapshot IS NOT NULL OR post_snapshot IS NOT NULL)
         AND turn_id NOT IN (
           SELECT turn_id FROM turns
           WHERE chat_id = ?
             ${candidate}
             AND (pre_snapshot IS NOT NULL OR post_snapshot IS NOT NULL)
           ORDER BY ord DESC LIMIT ?
         )`,
    )
    .all(chatId, chatId, keep) as { turn_id: string }[];
  return rows.map((r) => r.turn_id);
}

/** Null the snapshot OIDs of turns whose refs were pruned, so the row remains
 *  for the dropdown/footer but no longer references commits that can be gc'd. */
export function clearTurnSnapshots(chatId: string, turnIds: string[]): void {
  if (!chatId || turnIds.length === 0) return;
  const db = openZerosDb();
  const stmt = db.prepare(
    `UPDATE turns SET pre_snapshot = NULL, post_snapshot = NULL,
       observation = CASE WHEN observation IS NOT NULL THEN json_set(observation, '$.postSnapshot', NULL) END, rev = ?
     WHERE chat_id = ? AND turn_id = ?`,
  );
  const tx = db.transaction((ids: string[]) => {
    for (const id of ids) stmt.run(nextRev(), chatId, id);
  });
  tx(turnIds);
}

/** Raw turn rows from `turnId` onward (ord ≥ its ord), oldest-first — the
 *  reset-undo capture (stashed before deleteTurnsFrom so undo can re-insert). */
export function getRawTurnsFrom(chatId: string, turnId: string): TurnDbRow[] {
  if (!chatId || !turnId) return [];
  const db = openZerosDb();
  const cursor = db
    .prepare("SELECT ord FROM turns WHERE chat_id = ? AND turn_id = ? LIMIT 1")
    .get(chatId, turnId) as { ord: number } | undefined;
  if (!cursor) return [];
  return db
    .prepare(
      `SELECT ${SELECT_COLS} FROM turns WHERE chat_id = ? AND ord >= ? ORDER BY ord ASC`,
    )
    .all(chatId, cursor.ord) as TurnDbRow[];
}

/** Re-insert captured raw turn rows verbatim at their original ords (reset undo),
 *  bumping `rev`. INSERT OR REPLACE so a partial overlap is harmless. */
export function reinsertTurns(rows: TurnDbRow[]): void {
  if (rows.length === 0 || isChatErased(rows[0].chat_id)) return;
  const db = openZerosDb();
  const stmt = db.prepare(
    `INSERT OR REPLACE INTO turns
       (chat_id, turn_id, workspace_id, folder, agent_id, ord, summary,
        started_at, ended_at, stop_reason, status, pre_snapshot, post_snapshot,
        files, usage, commits, observation, run, rev)
     VALUES
       (@chat_id, @turn_id, @workspace_id, @folder, @agent_id, @ord, @summary,
        @started_at, @ended_at, @stop_reason, @status, @pre_snapshot,
        @post_snapshot, @files, @usage, @commits, @observation, @run, @rev)`,
  );
  const tx = db.transaction((items: TurnDbRow[]) => {
    // Older Undo records omit columns added after they were captured.
    for (const r of items) {
      stmt.run({ ...r, usage: r.usage ?? null, commits: r.commits ?? null,
        observation: r.observation ?? null, run: r.run ?? null, rev: nextRev() });
    }
  });
  tx(rows);
}

/** Which turn made each of these commits, among this workspace's turns. A
 *  commit made again by another turn (a cherry-pick) keeps the first turn. */
export function listTurnCommitLinks(
  workspaceId: string,
  shas: string[],
  options: { localMainRoots?: string[]; unownedRoots?: string[] } = {},
): TurnCommitLink[] {
  const wanted = new Set(shas.filter(isTurnCommitSha).slice(0, TURN_COMMIT_LOOKUP_LIMIT));
  if (!workspaceId || wanted.size === 0) return [];
  const { owner, params: ownerParams } = turnOwner(workspaceId, options);
  const rows = openZerosDb()
    .prepare(
      `SELECT chat_id, turn_id, commits FROM turns
       WHERE ${owner} AND commits IS NOT NULL
       ORDER BY started_at ASC, chat_id ASC, turn_id ASC`,
    )
    .all(...ownerParams) as Array<{ chat_id: string; turn_id: string; commits: string | null }>;
  const links = new Map<string, TurnCommitLink>();
  for (const row of rows) {
    for (const sha of parseCommits(row.commits)) {
      if (wanted.has(sha) && !links.has(sha)) links.set(sha, { sha, chatId: row.chat_id, turnId: row.turn_id });
    }
  }
  return [...links.values()];
}
