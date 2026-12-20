// ──────────────────────────────────────────────────────────
// review-saved-snapshot — the last confirmed Review snapshot, across launches
// ──────────────────────────────────────────────────────────
//
// review-data keeps each PR's snapshot in memory only, so the first Review
// open after a launch waited on GitHub for the title, description, checks and
// comments. This module keeps a small, bounded copy of the last confirmed
// snapshot per workspace and PR on this Mac; review-data seeds a new entry
// from it and the fresh read replaces it.
//
// Storage boundaries:
//   • Local workspaces: one localStorage document on this Mac (like the PR
//     island's last states).
//   • Cloud workspaces: the account-bound presentation cache, so signing out
//     or switching account retires the organization's PR content.
// Both purge with the per-workspace PR cache-forget hook (review-data calls
// forgetSavedReviewSnapshots before it republishes, so a synchronous re-read
// cannot restore a forgotten entry). Storage is untrusted: malformed entries
// are dropped, and every write is best-effort.

import { z } from "zod";

import type { PR, PrChecksResult, PrCommitSummary, PrTimelineItem } from "../../../platform/git";
import {
  accountPresentationGeneration,
  CLOUD_REVIEW_PRESENTATION_KEY,
  getAccountPresentationOwner,
  readAccountPresentation,
  writeAccountPresentation,
} from "../../../platform/account-presentation-cache";
import { isCloudWorkspace, parseCloudScopedId } from "../../../platform/bridge/cloud-workspace-key";

const LOCAL_STORAGE_KEY = "zeros.review.saved-snapshots.v1";
export const SAVED_REVIEW_MAX_ENTRIES = 16;
/** One PR's copy; a larger one drops its commits and timeline, then is not saved. */
export const SAVED_REVIEW_MAX_ENTRY_CHARS = 96_000;
/** Each document (Local, or one account's cloud copies); the oldest go first. */
export const SAVED_REVIEW_MAX_TOTAL_CHARS = 640_000;

export interface SavedReviewSnapshot {
  /** Epoch ms the copy was confirmed by GitHub. */
  at: number;
  pr: PR;
  checks: PrChecksResult | null;
  commits: PrCommitSummary[] | null;
  timeline: PrTimelineItem[] | null;
}

interface SavedEntry extends SavedReviewSnapshot {
  key: string;
  workspaceId: string;
}

const finite = z.number().finite();
const prSchema = z.object({
  number: z.number().int().positive(),
  url: z.string(),
  state: z.enum(["draft", "ready", "merged", "closed"]),
  title: z.string(),
  body: z.string(),
  authorLogin: z.string(),
  baseBranch: z.string(),
  headBranch: z.string(),
  mergeableState: z.string(),
  isMergeable: z.boolean().nullable(),
  createdAt: finite,
  updatedAt: finite,
  mergedAt: finite.nullable(),
}).passthrough();
const checksSchema = z.object({
  checks: z.array(z.object({ name: z.string(), status: z.string(), conclusion: z.string().nullable() }).passthrough()),
  deployments: z.array(z.object({ environment: z.string(), state: z.string() }).passthrough()),
  total: finite,
  passed: finite,
  failed: finite,
  pending: finite,
}).passthrough();
const commitSchema = z.object({
  sha: z.string(),
  abbreviatedSha: z.string(),
  message: z.string(),
  authorName: z.string(),
  date: finite,
  coAuthors: z.array(z.object({ name: z.string() }).passthrough()),
}).passthrough();
const timelineSchema = z.object({
  kind: z.enum(["review", "comment"]),
  id: z.number().int(),
  author: z.string(),
  state: z.string(),
  body: z.string(),
  createdAt: finite,
}).passthrough();
const entrySchema = z.object({
  key: z.string().min(1),
  workspaceId: z.string().min(1),
  at: finite,
  pr: prSchema,
  checks: checksSchema.nullable(),
  commits: z.array(commitSchema).nullable(),
  timeline: z.array(timelineSchema).nullable(),
});

function isCloud(workspaceId: string): boolean {
  return isCloudWorkspace(workspaceId) || !!parseCloudScopedId(workspaceId);
}

function decode(value: unknown): Map<string, SavedEntry> {
  const out = new Map<string, SavedEntry>();
  if (!Array.isArray(value)) return out;
  for (const raw of value.slice(-SAVED_REVIEW_MAX_ENTRIES)) {
    const parsed = entrySchema.safeParse(raw);
    if (parsed.success) out.set(parsed.data.key, parsed.data as unknown as SavedEntry);
  }
  return out;
}

function localStore(): Storage | null {
  // Via `window`: Node's lazy localStorage getter warns on a bare probe.
  try {
    return typeof window === "undefined" ? null : (window.localStorage ?? null);
  } catch {
    return null;
  }
}

let local: Map<string, SavedEntry> | null = null;
let cloud: { owner: string; generation: number; entries: Map<string, SavedEntry> } | null = null;

function localEntries(): Map<string, SavedEntry> {
  if (local) return local;
  let value: unknown = null;
  try {
    value = JSON.parse(localStore()?.getItem(LOCAL_STORAGE_KEY) ?? "null");
  } catch {
    value = null;
  }
  local = new Map([...decode(value)].filter(([, entry]) => !isCloud(entry.workspaceId)));
  return local;
}

/** Null while no account owns cloud presentation (nothing is read or saved then). */
function cloudEntries(): { owner: string; entries: Map<string, SavedEntry> } | null {
  const owner = getAccountPresentationOwner(), generation = accountPresentationGeneration();
  if (!owner) return null;
  if (cloud?.owner !== owner || cloud.generation !== generation) {
    const saved = readAccountPresentation(CLOUD_REVIEW_PRESENTATION_KEY, owner, SAVED_REVIEW_MAX_TOTAL_CHARS * 2 + 1024);
    cloud = { owner, generation, entries: new Map([...decode(saved)].filter(([, entry]) => isCloud(entry.workspaceId))) };
  }
  return cloud;
}

function storeFor(workspaceId: string): { entries: Map<string, SavedEntry>; persist: () => void } | null {
  if (!isCloud(workspaceId)) return { entries: localEntries(), persist: persistLocal };
  const account = cloudEntries();
  return account ? { entries: account.entries, persist: () => persistCloud(account.owner, account.entries) } : null;
}

/** Oldest first; drop the oldest until the document fits its budget. */
function bounded(entries: Map<string, SavedEntry>): string {
  while (entries.size > SAVED_REVIEW_MAX_ENTRIES) entries.delete(entries.keys().next().value!);
  let raw = JSON.stringify([...entries.values()]);
  while (raw.length > SAVED_REVIEW_MAX_TOTAL_CHARS && entries.size > 0) {
    entries.delete(entries.keys().next().value!);
    raw = JSON.stringify([...entries.values()]);
  }
  return raw;
}

function persistLocal(): void {
  const entries = localEntries();
  const raw = bounded(entries);
  try {
    const store = localStore();
    if (entries.size === 0) store?.removeItem(LOCAL_STORAGE_KEY);
    else store?.setItem(LOCAL_STORAGE_KEY, raw);
  } catch {
    // Quota or security errors lose durability only.
  }
}

function persistCloud(owner: string, entries: Map<string, SavedEntry>): void {
  bounded(entries);
  writeAccountPresentation(CLOUD_REVIEW_PRESENTATION_KEY, owner, [...entries.values()], SAVED_REVIEW_MAX_TOTAL_CHARS * 2 + 1024);
}

/** The last confirmed copy of this PR's Review, or null. */
export function readSavedReviewSnapshot(
  key: string,
  workspaceId: string,
  prNumber: number,
): SavedReviewSnapshot | null {
  const entry = storeFor(workspaceId)?.entries.get(key);
  if (!entry || entry.workspaceId !== workspaceId || entry.pr.number !== prNumber) return null;
  return { at: entry.at, pr: entry.pr, checks: entry.checks, commits: entry.commits, timeline: entry.timeline };
}

/** Save a confirmed snapshot. Optimistic comments are never saved. */
export function saveReviewSnapshot(
  key: string,
  workspaceId: string,
  snapshot: {
    pr: PR;
    checks: PrChecksResult | null;
    commits: PrCommitSummary[] | null;
    timeline: Array<PrTimelineItem & { optimistic?: boolean }> | null;
  },
  now: number = Date.now(),
): void {
  const store = storeFor(workspaceId);
  if (!store) return;
  const timeline = snapshot.timeline
    ?.filter((item) => !item.optimistic)
    .map(({ optimistic: _optimistic, ...item }) => item) ?? null;
  const content = { key, workspaceId, pr: snapshot.pr, checks: snapshot.checks, commits: snapshot.commits, timeline };
  let fits = JSON.stringify(content).length <= SAVED_REVIEW_MAX_ENTRY_CHARS ? content : null;
  if (!fits) {
    const trimmed = { ...content, commits: null, timeline: null };
    fits = JSON.stringify(trimmed).length <= SAVED_REVIEW_MAX_ENTRY_CHARS ? trimmed : null;
  }
  const previous = store.entries.get(key);
  if (!fits) {
    if (previous && store.entries.delete(key)) store.persist();
    return;
  }
  if (previous && JSON.stringify({ ...previous, at: 0 }) === JSON.stringify({ ...fits, at: 0 })) return;
  store.entries.delete(key);
  store.entries.set(key, { ...fits, at: now });
  store.persist();
}

/** Purge every saved copy for one workspace (pr-cache-forget). */
export function forgetSavedReviewSnapshots(workspaceId: string): void {
  const store = storeFor(workspaceId);
  if (!store) return;
  let changed = false;
  for (const [key, entry] of store.entries) {
    if (entry.workspaceId !== workspaceId) continue;
    store.entries.delete(key);
    changed = true;
  }
  if (changed) store.persist();
}

/** Drop the in-memory copies so the next read comes from storage, as after a launch. */
export function reloadSavedReviewSnapshotsForTesting(): void {
  local = null;
  cloud = null;
}

export function resetSavedReviewSnapshotsForTesting(): void {
  local = null;
  cloud = null;
  try {
    localStore()?.removeItem(LOCAL_STORAGE_KEY);
  } catch {
    // best-effort
  }
}
