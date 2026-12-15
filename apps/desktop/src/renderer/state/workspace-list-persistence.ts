// ──────────────────────────────────────────────────────────
// Last-confirmed per-repository workspace snapshots
// ──────────────────────────────────────────────────────────
//
// Workspace lists are engine-owned server state, but the last exact-key result
// is safe to paint while that same key revalidates. Keeping a small validated
// mirror makes a cold app reopen show the selected worktree immediately. The
// caller still treats restored rows as provisional for navigation decisions:
// only a live engine response may invalidate a remembered destination.

import type { PrState, Workspace, WorkspaceStatus } from "../platform/git";
import { getSetting, removeSetting, setSetting } from "../platform/settings";
import { isCloudWorkspace } from "../platform/bridge/cloud-workspace-key";
import { isRemoteDestinationValue } from "./remote-destination";

const STORAGE_KEY = "workspace-lists:v1";
const MAX_REPOSITORIES = 32;
const MAX_ROWS_PER_REPOSITORY = 512;
/** Leave headroom in the shared origin quota for chats, drafts, and settings. */
const MAX_SERIALIZED_CHARS = 1_500_000;
const MAX_IDENTITY_CHARS = 4_096;

const VALID_STATUSES = new Set<WorkspaceStatus>([
  "backlog",
  "in-progress",
  "in-review",
  "done",
  "cancelled",
]);
const VALID_PR_STATES = new Set<PrState>([
  "draft",
  "ready",
  "merged",
  "closed",
]);
const VALID_SETUP_STATES = new Set(["running", "passed", "failed", "stopped"]);

interface PersistedWorkspaceList {
  repoSlug: string;
  savedAt: number;
  rows: Workspace[];
}

interface PersistedWorkspaceLists {
  version: 1;
  entries: PersistedWorkspaceList[];
}

function string(value: unknown): string | null {
  return typeof value === "string" && value.length <= MAX_IDENTITY_CHARS
    ? value
    : null;
}

function nullableString(value: unknown): string | null | undefined {
  if (value === null) return null;
  return string(value) ?? undefined;
}

function nullableNumber(value: unknown): number | null | undefined {
  return value === null || (typeof value === "number" && Number.isFinite(value))
    ? value
    : undefined;
}

/** A remote host's row, whatever placement it claims. */
function isRemoteWorkspaceRow(raw: Record<string, unknown>): boolean {
  return raw.placement === "remote" ||
    [raw.id, raw.path, raw.repoRoot, raw.repoSlug, raw.parentWorkspaceId].some(isRemoteDestinationValue);
}

/** Validate and copy a row so corrupt storage cannot leak an object with the
 * wrong owner or shape into hot selectors. */
export function sanitizePersistedWorkspace(
  value: unknown,
  repoSlug: string,
): Workspace | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  // Cloud discovery has its own account authority; the device-wide local
  // repository mirror must never restore another account's cloud rows.
  if (isCloudWorkspace(raw.path) || raw.placement === "cloud") return null;
  // Neither does a remote host's row, even one that omits or misstates its
  // placement: it is never a Local workspace on this Mac.
  if (isRemoteWorkspaceRow(raw)) return null;
  const id = string(raw.id);
  const rowRepoSlug = string(raw.repoSlug);
  const repoRoot = string(raw.repoRoot);
  const branch = string(raw.branch);
  const baseBranch = string(raw.baseBranch);
  const path = string(raw.path);
  const createdAt =
    typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt)
      ? raw.createdAt
      : null;
  const archivedAt = nullableNumber(raw.archivedAt);
  const stashRef = nullableString(raw.stashRef);
  const prNumber = nullableNumber(raw.prNumber);
  const prUrl = nullableString(raw.prUrl);
  const agentId = nullableString(raw.agentId);
  const lastActiveAt = nullableNumber(raw.lastActiveAt);
  // Display identity: an omitted title paints the branch, so dropping it would
  // relabel every row on a cold launch until the engine answers.
  const optional = <T>(key: string, read: (value: unknown) => T | undefined): { ok: boolean; value?: T } =>
    !(key in raw) || raw[key] === undefined ? { ok: true } : (() => {
      const value = read(raw[key]);
      return value === undefined ? { ok: false } : { ok: true, value };
    })();
  const kind = optional("kind", value => value === "code" || value === "design" ? value : undefined);
  const organizationId = optional("organizationId", nullableString);
  const placement = optional("placement", value => value === "local" ? value : undefined);
  const number = optional("number", nullableNumber);
  const title = optional("title", nullableString);
  const prTitle = optional("prTitle", nullableString);
  const parentWorkspaceId = optional("parentWorkspaceId", nullableString);
  if (![kind, organizationId, placement, number, title, prTitle, parentWorkspaceId].every(field => field.ok)) return null;
  if (
    !id ||
    rowRepoSlug !== repoSlug ||
    !repoRoot ||
    branch === null ||
    baseBranch === null ||
    !path ||
    !VALID_STATUSES.has(raw.status as WorkspaceStatus) ||
    createdAt === null ||
    archivedAt === undefined ||
    stashRef === undefined ||
    prNumber === undefined ||
    prUrl === undefined ||
    agentId === undefined ||
    lastActiveAt === undefined
  ) {
    return null;
  }
  const prState = raw.prState;
  if (prState !== null && !VALID_PR_STATES.has(prState as PrState)) return null;
  if (
    raw.setupState !== undefined &&
    raw.setupState !== null &&
    !VALID_SETUP_STATES.has(raw.setupState as string)
  ) {
    return null;
  }
  if (raw.present !== undefined && typeof raw.present !== "boolean")
    return null;
  if (raw.hasChanges !== undefined && typeof raw.hasChanges !== "boolean") {
    return null;
  }

  return {
    id,
    ...(kind.value !== undefined ? { kind: kind.value } : {}),
    ...(organizationId.value !== undefined ? { organizationId: organizationId.value } : {}),
    ...(placement.value !== undefined ? { placement: placement.value } : {}),
    ...(number.value !== undefined ? { number: number.value } : {}),
    ...(title.value !== undefined ? { title: title.value } : {}),
    repoSlug,
    repoRoot,
    branch,
    baseBranch,
    path,
    status: raw.status as WorkspaceStatus,
    createdAt,
    archivedAt,
    stashRef,
    prNumber,
    prState: prState as PrState | null,
    prUrl,
    ...(prTitle.value !== undefined ? { prTitle: prTitle.value } : {}),
    agentId,
    lastActiveAt,
    ...(raw.setupState !== undefined
      ? {
          setupState: raw.setupState as Workspace["setupState"],
        }
      : {}),
    ...(typeof raw.present === "boolean" ? { present: raw.present } : {}),
    ...(typeof raw.hasChanges === "boolean"
      ? { hasChanges: raw.hasChanges }
      : {}),
    ...(parentWorkspaceId.value !== undefined ? { parentWorkspaceId: parentWorkspaceId.value } : {}),
  };
}

function isPersistableLocalRow(row: Workspace): boolean {
  return !isCloudWorkspace(row.path) && row.placement !== "cloud" &&
    !isRemoteWorkspaceRow(row as unknown as Record<string, unknown>);
}

function sanitizeRows(value: unknown, repoSlug: string): Workspace[] | null {
  if (!Array.isArray(value) || value.length > MAX_ROWS_PER_REPOSITORY) {
    return null;
  }
  const rows: Workspace[] = [];
  const ids = new Set<string>();
  for (const valueRow of value) {
    const row = sanitizePersistedWorkspace(valueRow, repoSlug);
    if (!row || ids.has(row.id)) return null;
    ids.add(row.id);
    rows.push(row);
  }
  return rows;
}

function loadEntries(): PersistedWorkspaceList[] {
  const raw = getSetting<unknown>(STORAGE_KEY, null);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const record = raw as Record<string, unknown>;
  if (record.version !== 1 || !Array.isArray(record.entries)) return [];

  const bySlug = new Map<string, PersistedWorkspaceList>();
  for (const value of record.entries.slice(-MAX_REPOSITORIES)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const entry = value as Record<string, unknown>;
    const repoSlug = string(entry.repoSlug);
    const savedAt = entry.savedAt;
    if (!repoSlug || isRemoteDestinationValue(repoSlug) || typeof savedAt !== "number" || !Number.isFinite(savedAt)) {
      continue;
    }
    const rows = sanitizeRows(entry.rows, repoSlug);
    if (!rows) continue;
    bySlug.delete(repoSlug);
    bySlug.set(repoSlug, { repoSlug, savedAt, rows });
  }
  return [...bySlug.values()].slice(-MAX_REPOSITORIES);
}

/** Read the bounded exact-key snapshots in MRU order. */
export function loadPersistedWorkspaceLists(): Map<string, Workspace[]> {
  return new Map(loadEntries().map((entry) => [entry.repoSlug, entry.rows]));
}

/** Store only a complete, valid result. Oversized results are deliberately not
 * truncated: a partial workspace list would be false UI. */
export function persistWorkspaceList(
  repoSlug: string,
  rows: Workspace[],
): void {
  if (!repoSlug || isRemoteDestinationValue(repoSlug)) return;
  const confirmed = sanitizeRows(rows.filter(isPersistableLocalRow), repoSlug);
  if (!confirmed) return;
  const entries = loadEntries().filter((entry) => entry.repoSlug !== repoSlug);
  entries.push({ repoSlug, savedAt: Date.now(), rows: confirmed });
  const bounded = entries.slice(-MAX_REPOSITORIES);
  let payload: PersistedWorkspaceLists = { version: 1, entries: bounded };
  // Evict oldest owners until the complete JSON fits. Never truncate rows, and
  // never replace existing storage if even this single exact-key list is too
  // large—the next boot can safely cold-load that repository instead.
  while (
    payload.entries.length > 1 &&
    JSON.stringify(payload).length > MAX_SERIALIZED_CHARS
  ) {
    payload = { version: 1, entries: payload.entries.slice(1) };
  }
  if (JSON.stringify(payload).length > MAX_SERIALIZED_CHARS) return;
  setSetting(STORAGE_KEY, payload);
}

/** Prune a removed semantic owner immediately. */
export function forgetPersistedWorkspaceList(repoSlug: string): void {
  const entries = loadEntries().filter((entry) => entry.repoSlug !== repoSlug);
  if (entries.length === 0) {
    removeSetting(STORAGE_KEY);
    return;
  }
  setSetting<PersistedWorkspaceLists>(STORAGE_KEY, {
    version: 1,
    entries,
  });
}

export const workspaceListPersistenceLimits = Object.freeze({
  repositories: MAX_REPOSITORIES,
  rowsPerRepository: MAX_ROWS_PER_REPOSITORY,
  serializedChars: MAX_SERIALIZED_CHARS,
});

// ──────────────────────────────────────────────────────────
// Last-confirmed cross-repository Local archive list
// ──────────────────────────────────────────────────────────
//
// The active workspace resolves an archived folder, and tells a Local main
// checkout from a nested archived one, only once the archive list is known.
// Without a saved copy a cold launch painted an empty workspace area for those
// folders until the engine answered. Complete or nothing: a partial list would
// misattribute a folder.

const ARCHIVED_STORAGE_KEY = "workspace-archives:v1";
const MAX_ARCHIVED_ROWS = 512;
const MAX_ARCHIVED_CHARS = 600_000;

interface PersistedArchivedWorkspaces {
  version: 1;
  savedAt: number;
  rows: Workspace[];
}

function sanitizeArchivedRows(value: unknown): Workspace[] | null {
  if (!Array.isArray(value) || value.length > MAX_ARCHIVED_ROWS) return null;
  const rows: Workspace[] = [];
  const ids = new Set<string>();
  for (const valueRow of value) {
    const repoSlug = valueRow && typeof valueRow === "object" ? string((valueRow as Record<string, unknown>).repoSlug) : null;
    const row = repoSlug ? sanitizePersistedWorkspace(valueRow, repoSlug) : null;
    if (!row || row.archivedAt === null || ids.has(row.id)) return null;
    ids.add(row.id);
    rows.push(row);
  }
  return rows;
}

/** The saved Local archive rows, or null when there is no usable copy. */
export function loadPersistedArchivedWorkspaces(): Workspace[] | null {
  const raw = getSetting<unknown>(ARCHIVED_STORAGE_KEY, null);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (record.version !== 1) return null;
  return sanitizeArchivedRows(record.rows);
}

/** Save the confirmed Local archive rows. Cloud rows belong to their account
 * and are never saved. A list too large to save clears the old copy, so a
 * later launch waits for the engine instead of trusting a stale subset. */
export function persistArchivedWorkspaces(rows: Workspace[]): void {
  const local = sanitizeArchivedRows(rows.filter(isPersistableLocalRow));
  const payload: PersistedArchivedWorkspaces | null = local ? { version: 1, savedAt: Date.now(), rows: local } : null;
  if (!payload || JSON.stringify(payload).length > MAX_ARCHIVED_CHARS) {
    removeSetting(ARCHIVED_STORAGE_KEY);
    return;
  }
  setSetting(ARCHIVED_STORAGE_KEY, payload);
}

export const archivedWorkspacePersistenceLimits = Object.freeze({
  rows: MAX_ARCHIVED_ROWS,
  serializedChars: MAX_ARCHIVED_CHARS,
});
