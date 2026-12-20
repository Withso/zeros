// ──────────────────────────────────────────────────────────
// Last-confirmed Local turn rows for the first frame after a restart
// ──────────────────────────────────────────────────────────
//
// A Local chat's turn footer ("Files Changed", duration, stop reason) reads the
// engine's recorded turn row. A settled row changes only through reset/undo,
// which invalidate it, so a saved copy can paint the first frame while the
// engine confirms it. Cloud chats paint the same card from their cached
// transcript (`turnSummary`), so only Local rows are kept here.

import type { TurnInfo } from "../platform/turns";
import { getSetting, setSetting } from "../platform/settings";
import { parseCloudScopedId } from "../platform/bridge/cloud-workspace-key";

const STORAGE_KEY = "turn-rows:v1";
const MAX_ROWS = 400;
/** A turn that touched more files is read from the engine; never truncated. */
const MAX_FILES_PER_ROW = 200;
const MAX_SERIALIZED_CHARS = 600_000;
const MAX_TEXT_CHARS = 4_096;
const PERSIST_DELAY_MS = 1_000;
const STATUSES = new Set(["completed", "failed", "cancelled"]);
const FILE_STATUSES = new Set(["added", "modified", "deleted", "renamed"]);

interface PersistedTurnRows { version: 1; entries: { key: string; row: TurnInfo }[] }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown) => typeof value === "string" && value.length <= MAX_TEXT_CHARS;
const nullableText = (value: unknown) => value === null || text(value);
const finite = (value: unknown) => typeof value === "number" && Number.isFinite(value);
const optionalFinite = (record: Record<string, unknown>, keys: readonly string[]) =>
  keys.every(key => record[key] === undefined || record[key] === null || finite(record[key]));

function isUsage(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (!isRecord(value)) return false;
  const tokens = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"];
  return optionalFinite(value, [...tokens, "reasoningTokens", "totalCostUsd", "accountingVersion", "revision"]) &&
    (value.costKind === undefined || value.costKind === null || text(value.costKind)) &&
    (value.perModel === undefined || value.perModel === null || Array.isArray(value.perModel) &&
      value.perModel.every(model => isRecord(model) && text(model.model) && optionalFinite(model, [...tokens, "costUsd"])));
}

function rowKey(chatId: string, turnId: string): string {
  return `${chatId}\u0000${turnId}`;
}

function persistable(key: string, value: unknown): value is TurnInfo {
  if (!isRecord(value) || !text(value.chatId) || !text(value.turnId)) return false;
  if (rowKey(value.chatId as string, value.turnId as string) !== key || parseCloudScopedId(value.chatId)) return false;
  if (!STATUSES.has(value.status as string) || !finite(value.ord) || !finite(value.startedAt)) return false;
  if (!(value.endedAt === null || finite(value.endedAt))) return false;
  if (![value.workspaceId, value.folder, value.agentId, value.summary, value.stopReason, value.preSnapshot, value.postSnapshot]
    .every(nullableText)) return false;
  if (!Array.isArray(value.files) || value.files.length > MAX_FILES_PER_ROW) return false;
  if (!value.files.every(file => isRecord(file) && text(file.path) && FILE_STATUSES.has(file.status as string) &&
    finite(file.additions) && finite(file.deletions) && (file.oldPath === undefined || text(file.oldPath)))) return false;
  if (value.commits !== undefined && !(Array.isArray(value.commits) && value.commits.every(text))) return false;
  if (value.run != null && !(isRecord(value.run) && [value.run.model, value.run.effort].every(field => field === undefined || text(field)) &&
    optionalFinite(value.run, ["apiDurationMs"]))) return false;
  return isUsage(value.usage);
}

let rows: Map<string, TurnInfo> | null = null;
let persistTimer: ReturnType<typeof setTimeout> | null = null;

function loaded(): Map<string, TurnInfo> {
  if (rows) return rows;
  rows = new Map();
  const raw = getSetting<unknown>(STORAGE_KEY, null);
  if (isRecord(raw) && raw.version === 1 && Array.isArray(raw.entries)) {
    for (const entry of raw.entries.slice(-MAX_ROWS)) {
      if (!isRecord(entry) || typeof entry.key !== "string" || !persistable(entry.key, entry.row)) continue;
      rows.delete(entry.key);
      rows.set(entry.key, entry.row);
    }
  }
  return rows;
}

/** The saved row for an exact key, paint-only: `updatedAt: 0` makes the first
 * mount still confirm it with the engine. */
export function loadPersistedTurnRow(key: string): { data: TurnInfo; updatedAt: number } | undefined {
  const row = loaded().get(key);
  return row ? { data: row, updatedAt: 0 } : undefined;
}

/** Record an engine-confirmed row. A missing, running or unpersistable row
 * removes any saved copy so a restart cannot paint it. */
export function rememberTurnRow(key: string, row: TurnInfo | null): void {
  const saved = loaded();
  const had = saved.delete(key);
  if (row && persistable(key, row)) saved.set(key, row);
  else if (!had) return;
  while (saved.size > MAX_ROWS) saved.delete(saved.keys().next().value!);
  persistTimer ??= setTimeout(flushPersistedTurnRows, PERSIST_DELAY_MS);
}

/** Drop every saved row (a reset or undo can rewrite any later turn). */
export function forgetPersistedTurnRows(chatId?: string): void {
  const saved = loaded();
  const prefix = chatId === undefined ? null : rowKey(chatId, "");
  let changed = false;
  for (const key of [...saved.keys()]) if (prefix === null || key.startsWith(prefix)) changed = saved.delete(key) || changed;
  if (changed) persistTimer ??= setTimeout(flushPersistedTurnRows, PERSIST_DELAY_MS);
}

/** Write a pending save now (page hide / app quit). Oldest rows give way
 * until the payload fits the budget. */
export function flushPersistedTurnRows(): void {
  if (!persistTimer) return;
  clearTimeout(persistTimer);
  persistTimer = null;
  let entries = [...loaded()].map(([key, row]) => ({ key, row }));
  let payload: PersistedTurnRows = { version: 1, entries };
  while (entries.length > 0 && JSON.stringify(payload).length > MAX_SERIALIZED_CHARS) {
    entries = entries.slice(Math.max(1, Math.floor(entries.length / 8)));
    payload = { version: 1, entries };
  }
  setSetting(STORAGE_KEY, payload);
}

export const turnRowPersistenceLimits = Object.freeze({
  maxRows: MAX_ROWS,
  maxFilesPerRow: MAX_FILES_PER_ROW,
  serializedChars: MAX_SERIALIZED_CHARS,
});
