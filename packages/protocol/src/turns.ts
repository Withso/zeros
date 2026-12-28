// Optional transcript summaries let sleeping cloud history render without a VM read.

export type TurnFileStatus = "added" | "modified" | "deleted" | "renamed";

export interface TurnFile {
  path: string;
  oldPath?: string;
  status: TurnFileStatus;
  additions: number;
  deletions: number;
}

export type TurnStatus = "running" | "completed" | "failed" | "cancelled";

/** One model's share retained for accounting and serialized compatibility. */
export interface TurnModelUsage {
  model: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd?: number;
}

/** This wire shape mirrors the engine's persisted TurnUsageJson. */
export interface TurnUsageInfo {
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

/** What ran a turn: the model the agent reported (else the chat's), the
 * chat's effort, and the provider's own API time when it reports one. */
export interface TurnRunInfo {
  model?: string;
  effort?: string;
  apiDurationMs?: number;
}

/** Only well-formed, bounded fields survive a read or a write. */
export function cleanTurnRun(value: unknown): TurnRunInfo | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const text = (field: unknown) => typeof field === "string" && field.trim() && field.length <= 200 ? field.trim() : undefined;
  const model = text(record.model);
  const effort = text(record.effort);
  const apiDurationMs = typeof record.apiDurationMs === "number" && Number.isFinite(record.apiDurationMs) && record.apiDurationMs > 0
    ? Math.round(record.apiDurationMs) : undefined;
  const run: TurnRunInfo = { ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(apiDurationMs ? { apiDurationMs } : {}) };
  return Object.keys(run).length ? run : null;
}

/** One agent request→response cycle. `turnId` = the opening user message id. */
export interface TurnInfo {
  chatId: string;
  turnId: string;
  workspaceId: string | null;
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
  /** Tokens/cost this turn billed (null when none was reported). */
  usage?: TurnUsageInfo | null;
  /** Full SHAs from this turn's own tools, resolved when it settled; legacy rows omit this field. */
  commits?: string[];
  /** Recorded when the turn settles; older rows omit it. */
  run?: TurnRunInfo | null;
}

export interface TurnCommitLink {
  sha: string;
  chatId: string;
  turnId: string;
}

/** A pull request lists at most 250 commits; a lookup names full SHAs only. */
export const TURN_COMMIT_LOOKUP_LIMIT = 250;
export function isTurnCommitSha(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(value);
}

/** Mirrored on the opening prompt; identities come from its owning chat/row. */
export type TurnSummary = Omit<TurnInfo,
  "chatId" | "turnId" | "workspaceId" | "folder" | "preSnapshot" | "postSnapshot">;

export { applyTurnReset, applyTurnSpanReset, undoTurnReset, type TurnResetHost, type ResetFileOutcome, type TurnResetResult, type TurnResetStep } from "./turn-reset";

/** Only the two path-specific failures that allow a turn to retain its other changes.
 * Git quotes unusual names. Never guess at an escaped path, or skip a parent directory. */
export function snapshotObstacle(stderr: string): string | undefined {
  const path = /^error: '([^\0]+)\/' does not have a commit checked out$/m.exec(stderr)?.[1]
    ?? /^error: open\("([^"\r\n]+)"\): (?:Permission denied|Operation not permitted)$/m.exec(stderr)?.[1];
  if (!path || /[\\\0\uFFFD]/.test(path) || path.split("/").some(part => !part || part === ".." || part === "." || part.toLowerCase() === ".git")) return;
  return path;
}

/** Paths missing from either snapshot must never look like additions or deletions. */
export interface SkippedFile { path: string }

export function observedFiles<T extends { path: string }>(files: T[], skipped: SkippedFile[]): T[] {
  return skipped.length ? files.filter(file => !skipped.some(skip =>
    file.path === skip.path || file.path.startsWith(skip.path + "/"))) : files;
}

/** An omission in one turn protects the path across the entire reset and its undo. */
export function resettableSpan<T extends { files: TurnFile[]; skippedFiles?: SkippedFile[] }>(turns: T[]): T[] {
  const skipped = turns.flatMap(turn => turn.skippedFiles ?? []);
  return skipped.length ? turns.map(turn => ({ ...turn, files: observedFiles(turn.files, skipped) })) : turns;
}
