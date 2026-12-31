import { showPendingChange } from "../../pr/pending-remote-change";
import { discardReviewed, reviewedStatus, reviewUntracked } from "../../../platform/bridge/remote-panel-actions";
// The shared model and building blocks behind the workbench Changes tab, plus
// the Changes badge count. Scopes are All changes (the branch vs its base,
// committed and uncommitted; the default), the uncommitted working tree, or one
// commit, remembered per workspace. Files render as one flat list whose badge
// shape is the change type and whose color is the lifecycle. Discard is the
// only write control; commit, push and pull are agent-driven.

import { isCloudWorkspace } from "../../../platform/bridge/cloud-workspace-key";
import { plainGitFailure } from "../../../platform/plain-git-failure";
import { FileItemContextMenu } from "../file-item-menu";
import { upsertProject } from "../../../state/projects-store";
import { notifyProjectsChanged } from "../../../state/use-projects";
import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  ChevronDown,
  ChevronRight,
  FileDiff,
  Folder,
  GitBranch,
  type LucideIcon,
  SearchX,
  Undo2,
} from "lucide-react";
import { EmptyState as SharedEmptyState, EmptyStateError } from "@/renderer/shared/ui/layout/empty-state";

import {
  gitDiff,
  gitShowCommit,
  gitInitInPlace,
  workspaceInspectFolder,
  type Commit,
  type ChangeCounts,
  type FileChange,
  type FileChangeStatus,
} from "@/renderer/platform/git";
import { isNativeRuntime } from "@/renderer/platform/runtime";
import { FileTypeIcon } from "@/renderer/features/agent/composer-editor/file-type-icon";
import { useActiveWorkspace } from "@/renderer/state/use-active-workspace";
import { isLocalMainWorkspace } from "@/renderer/state/local-main-workspace";
import { useWorkspaceDispatch } from "@/renderer/state/store";
import { Button, Tooltip } from "@/renderer/shared/ui/primitives";
import { cn } from "@/renderer/shared/ui/cn";
import { LatestGenerationFlight } from "@/renderer/shared/lib/latest-generation-flight";
import { beginChangeLineObservation } from "../../workspace-change-line-cache";
import { statusForGeneration, changeCountsForGeneration } from "../../git-status-reads";
export { statusForGeneration, changeCountsForGeneration } from "../../git-status-reads";
import { toast } from "@/renderer/shared/ui/primitives/elements";
import { useAddProject } from "../../add-project-provider";
import {
  buildFileTree,
  changedFilesFromDiffResult,
  compareChangedFilePaths,
  parseUnifiedDiffFiles,
  type ChangedFile,
  type TreeNode,
} from "./changes-parse";
import {
  setChangesFolderCollapsed,
  useChangesCollapsedFolders,
} from "./changes-collapsed-folders";
import {
  CHANGE_ROW_HEIGHT,
  LARGE_CHANGE_FILE_LIMIT,
  visibleChangeWindow,
} from "./large-change-set";
import { buildUntrackedFiles } from "./changes-untracked-files";
import { isHistoryScope, type Scope } from "./changes-scope";
import { loadChangesCommits, loadChangesTurns } from "./changes-history-list";
import { trackedFilesForScope } from "./changes-scope-files";
import {
  getChangesFilter,
  setChangesScope,
  setChangesTurnFilter,
  useChangesFilter,
} from "./changes-filter-store";
import { type TurnInfo } from "@/renderer/platform/turns";
import { hashString, isFileViewed, publishChanges } from "./use-viewed-files";
import { useScrollMemoryRef } from "../../scroll-memory";
import { editorDraftStamp, forgetEditorDraft } from "./code-editor/draft-journal";
import { discardPath, type DiscardOutcome } from "./discard-file";
import { primeWorkspaceFileDiff } from "../../workspace-file-data-cache";
import {
  changesSnapshotKey,
  beginChangesSectionsRequest,
  hasChangesSections,
  isCurrentChangesSectionsRequest,
  readChangesCount,
  readChangesSections,
  subscribeChangesSections,
  writeChangesCount,
  writeChangesSections,
  type CachedChangesSection,
  type ChangesSectionKind,
} from "./changes-snapshot-cache";
import { Stack } from "@/renderer/shared/ui/layout/stack";
import { IconButton } from "@/renderer/shared/ui/primitives/icon-button";

/** A Git failure for this tab's banner: one sentence with a next step. The raw
 * text (paths, ids, Git's own words) goes to the log. */
function gitFailureSummary(err: unknown, fallback: string, folder: string | null = null): string {
  const failure = plainGitFailure(err, fallback, { cloud: !!folder && isCloudWorkspace(folder) });
  console.warn(`[changes] ${failure.detail}`);
  return failure.summary;
}

export type ViewMode = "flat" | "tree";
/** One header-less file list per scope (no groups). `changes` = the uncommitted
 *  working tree (conflicts included, sorted first); `committed` = a branch-vs-base
 *  diff (All changes — committed + uncommitted) or a single commit's diff. Both
 *  render flat. */
type SectionKind = ChangesSectionKind;

export type Section = CachedChangesSection;

// Changes stays mounted across common tab/workspace switches. Retain the last
// complete model per git target as a bounded fallback for first render after a
// deck eviction or app-level scope change.
const changesCommitsCache = new Map<string, Commit[]>();
const changesTurnsCache = new Map<string, TurnInfo[]>();
/** Workspaces on another computer whose new files this device may not see. */
const changesTrackedOnly = new Map<string, boolean>();
const trunkGitStateCache = new Map<string, boolean>();
const MAX_CHANGES_CACHE_ENTRIES = 64;

function writeBoundedCache<T>(
  cache: Map<string, T>,
  key: string,
  value: T,
): void {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > MAX_CHANGES_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function sameChangedFile(a: ChangedFile, b: ChangedFile): boolean {
  const left = a as unknown as Record<string, unknown>;
  const right = b as unknown as Record<string, unknown>;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => left[key] === right[key])
  );
}

/** Preserve row and collection identities after a no-op Git refresh. FileRow
 * memoization only helps when the refreshed model reuses the unchanged row. */
function stableSections(previous: Section[], next: Section[]): Section[] {
  const previousFiles = new Map(
    previous
      .flatMap((section) => section.files)
      .map((file) => [file.path, file] as const),
  );
  const stabilized = next.map((section, sectionIndex) => {
    const files = section.files.map((file) => {
      const prior = previousFiles.get(file.path);
      return prior && sameChangedFile(prior, file) ? prior : file;
    });
    const priorSection = previous[sectionIndex];
    if (
      priorSection?.kind === section.kind &&
      priorSection.title === section.title &&
      files.length === priorSection.files.length &&
      files.every((file, index) => file === priorSection.files[index])
    ) {
      return priorSection;
    }
    return { ...section, files };
  });
  return stabilized.length === previous.length &&
    stabilized.every((section, index) => section === previous[index])
    ? previous
    : stabilized;
}

function sectionsCacheKey(
  workspaceId: string,
  scope: Scope,
  baseBranch: string,
): string {
  return changesSnapshotKey(workspaceId, scope, baseBranch);
}

function commitsCacheKey(workspaceId: string, baseBranch: string): string {
  return JSON.stringify([workspaceId, baseBranch]);
}

function pathBaseName(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? path : path.slice(slash + 1);
}

// Coalesce the (up to two) mounted Changes surfaces' turns fetches onto ONE
// request per refresh generation — same in-flight-only dedup as status above.
// Besides halving the IPC, a shared snapshot means the deleted-turn cleanup in
// useChangesModel can't judge a turn picked from one surface's fresher list
// against the other's stale one.
const turnsRequests = new LatestGenerationFlight<TurnInfo[]>();

function turnsForGeneration(
  workspaceId: string,
  refreshKey: number,
  folder: string,
): Promise<TurnInfo[]> {
  return turnsRequests.run(workspaceId, refreshKey, () =>
    loadChangesTurns(workspaceId, folder),
  );
}

const commitRequests = new LatestGenerationFlight<Commit[]>();

function commitsForGeneration(
  workspaceId: string,
  baseBranch: string,
  refreshKey: number,
): Promise<Commit[]> {
  return commitRequests.run(
    commitsCacheKey(workspaceId, baseBranch),
    refreshKey,
    () => loadChangesCommits(workspaceId, baseBranch),
  );
}

/** The git target the source views address: a worktree's id, or Local main's
 *  repoRoot, which the engine resolves to the primary checkout as an editable
 *  target. The trunk has no PR surface, since it is what a PR merges into. */
export function useSourceTarget(): {
  workspace: ReturnType<typeof useActiveWorkspace>["workspace"];
  isLocalMain: boolean;
  workspaceId: string | null;
  changesTarget: string | null;
} {
  // The current repository of a workspace of several; the workspace itself otherwise.
  const { repositoryWorkspace: workspace } = useActiveWorkspace();
  const isLocalMain = !!workspace && isLocalMainWorkspace(workspace);
  const workspaceId = workspace && !isLocalMain ? workspace.id : null;
  const changesTarget = isLocalMain ? workspace?.repoRoot || null : workspaceId;
  return { workspace, isLocalMain, workspaceId, changesTarget };
}

/** All-changes count for the active workspace — exactly the number of rows in
 * the default Changes scope, including committed work. A workspace of several
 * repositories totals every repository's, whichever one is current. */
export function useWorkspaceChangeCount(refreshKey: number): number {
  const { changesTarget } = useSourceTarget();
  const { workspace } = useActiveWorkspace();
  const several = workspace?.repositories && workspace.repositories.length > 1 ? workspace.repositories : null;
  const single = useChangeCount(several ? null : changesTarget, refreshKey);
  const total = useChangeCountTotal(several ? several.map(entry => entry.target) : null, refreshKey);
  return several ? total : single;
}

/** The sum of each target's All Changes count; each keeps its own last confirmed
 * count through a transient failure, exactly as one target does. */
export function useChangeCountTotal(targets: readonly string[] | null, refreshKey: number, active = true): number {
  const key = targets?.join("\0") ?? "";
  const [snapshot, setSnapshot] = useState<{ key: string; total: number }>({ key: "", total: 0 });
  useEffect(() => {
    if (!active || !key) return;
    let cancelled = false;
    const list = key.split("\0");
    void Promise.all(list.map(target => changeCountsForGeneration(target, refreshKey)
      .then(counts => { writeChangesCount(target, counts.all); return counts.all; },
        () => readChangesCount(target) ?? 0)))
      .then(counts => { if (!cancelled) setSnapshot({ key, total: counts.reduce((sum, count) => sum + count, 0) }); });
    return () => { cancelled = true; };
  }, [active, key, refreshKey]);
  if (!key) return 0;
  if (snapshot.key === key) return snapshot.total;
  return key.split("\0").reduce((sum, target) => sum + (readChangesCount(target) ?? 0), 0);
}

const ZERO_CHANGE_COUNTS: ChangeCounts = Object.freeze({
  all: 0,
  uncommitted: 0,
  staged: 0,
  unstaged: 0,
});
export function useChangeCounts(
  workspaceId: string | null,
  refreshKey: number,
  active = true,
): ChangeCounts {
  const [snapshot, setSnapshot] = useState<{
    workspaceId: string;
    counts: ChangeCounts;
  }>({ workspaceId: "", counts: ZERO_CHANGE_COUNTS });
  useEffect(() => {
    if (!active) return;
    if (!workspaceId) {
      setSnapshot({ workspaceId: "", counts: ZERO_CHANGE_COUNTS });
      return;
    }
    let cancelled = false;
    void changeCountsForGeneration(workspaceId, refreshKey)
      .then((counts) => {
        if (cancelled) return;
        writeChangesCount(workspaceId, counts.all);
        setSnapshot({ workspaceId, counts });
      })
      .catch(() => {
        if (!cancelled) {
          // Preserve an exact owner's last confirmed totals on a transient
          // bridge/Git failure. A refresh is not evidence that its data is zero.
          setSnapshot((current) =>
            current.workspaceId === workspaceId
              ? current
              : {
                  workspaceId,
                  counts: {
                    ...ZERO_CHANGE_COUNTS,
                    all: readChangesCount(workspaceId) ?? 0,
                  },
                },
          );
        }
      });
    return () => {
      cancelled = true;
    };
  }, [active, workspaceId, refreshKey]);

  return useMemo(() => {
    if (!workspaceId) return ZERO_CHANGE_COUNTS;
    if (snapshot.workspaceId === workspaceId) return snapshot.counts;
    return {
      ...ZERO_CHANGE_COUNTS,
      all: readChangesCount(workspaceId) ?? 0,
    };
  }, [snapshot, workspaceId]);
}

export function useChangeCount(
  workspaceId: string | null,
  refreshKey: number,
): number {
  return useChangeCounts(workspaceId, refreshKey).all;
}

/** Only a Local folder is probed natively. A cloud trunk reuses the Local main
 *  row with a cloud:// key, which is a device UI identity rather than a path,
 *  and its checkout is always a cloned repository. */
export function nativeTrunkRoot(root: string | null): string | null {
  return root && !/^cloud:\/\//i.test(root) ? root : null;
}

/** Detect a Local main folder that cannot host workspaces yet: not a repo, or a
 *  repo with no commits (`git diff HEAD` fails). The panel offers Initialize /
 *  Publish instead of a raw error. `checked` gates rendering until the probe
 *  resolves so that error never flashes; it re-runs on `refreshKey`. */
export function useTrunkGitState(
  trunkRoot: string | null,
  refreshKey: number,
  active = true,
): { nonGit: boolean; checked: boolean } {
  const root = nativeTrunkRoot(trunkRoot);
  const [state, setState] = useState<{
    root: string;
    nonGit: boolean;
    checked: boolean;
  }>(() => {
    const cached = root ? trunkGitStateCache.get(root) : undefined;
    return {
      root: root ?? "",
      nonGit: cached ?? false,
      checked: !root || !isNativeRuntime() || cached !== undefined,
    };
  });
  useEffect(() => {
    if (!active) return;
    if (!root || !isNativeRuntime()) {
      setState({ root: root ?? "", nonGit: false, checked: true });
      return;
    }
    let cancelled = false;
    void workspaceInspectFolder(root)
      .then((res) => {
        if (cancelled) return;
        const nonGit = !!res && (!res.isRepo || res.hasCommits === false);
        writeBoundedCache(trunkGitStateCache, root, nonGit);
        setState({ root, nonGit, checked: true });
      })
      .catch(() => {
        if (!cancelled) {
          const cached = trunkGitStateCache.get(root);
          setState({
            root,
            nonGit: cached ?? false,
            checked: cached !== undefined,
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [active, root, refreshKey]);
  if (!root || !isNativeRuntime()) return { nonGit: false, checked: true };
  if (state.root === root) {
    if (state.checked) return state;
    const cached = trunkGitStateCache.get(root);
    return cached === undefined
      ? { nonGit: false, checked: false }
      : { nonGit: cached, checked: true };
  }
  const cached = trunkGitStateCache.get(root);
  return cached === undefined
    ? { nonGit: false, checked: false }
    : { nonGit: cached, checked: true };
}

/** Empty state shown until a project folder has a usable first commit. Offers
 *  the local initialization path and the existing Publish-to-GitHub flow. */
export function NotAGitRepo({
  repoRoot,
  defaultName,
  onInitialized,
}: {
  repoRoot: string;
  defaultName?: string;
  onInitialized: () => void;
}) {
  const { publishToGithub } = useAddProject();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const initialize = useCallback(async () => {
    if (!repoRoot || busy) return;
    setBusy(true);
    setError(null);
    try {
      await gitInitInPlace(repoRoot);
      upsertProject({ repoRoot, isGitRepository: true });
      notifyProjectsChanged();
      onInitialized(); // bumps refreshKey → re-inspect clears this state
    } catch (e) {
      setError(gitFailureSummary(e, "Try again."));
      setBusy(false);
    }
  }, [repoRoot, busy, onInitialized]);

  return (
    <Stack
      gap={3}
      align="center"
      justify="center"
      className="h-full min-h-0 px-6 text-center"
    >
      <GitBranch
        className="text-fg3 size-10"
        strokeWidth={1}
        aria-hidden
      />
      <div className="flex items-center gap-2">
        <Button
          variant="secondary"
          disabled={busy}
          onClick={() => void initialize()}
        >
          {busy ? "Initializing…" : "Initialize Git"}
        </Button>
        <Button
          variant="secondary"
          disabled={busy}
          onClick={() => publishToGithub(repoRoot, defaultName)}
        >
          Publish to GitHub
        </Button>
      </div>
      <div className="text-fg2 max-w-sm text-xs">
        Repository needs initializing
      </div>
      {/* The empty-state failure: one red line under the text. */}
      {error && <EmptyStateError>{`Couldn’t initialize Git: ${error}`}</EmptyStateError>}
    </Stack>
  );
}

/** Conflicted (unmerged) files → ChangedFile rows: no ± (they need resolving, not
 *  diffing), always rendered first and red. Shared by Uncommitted and All. */
function buildConflictedFiles(conflicted: FileChange[]): ChangedFile[] {
  return conflicted.map((f) => ({
    path: f.path,
    status: "conflicted" as FileChangeStatus,
    additions: 0,
    deletions: 0,
    patch: "",
    binary: false,
    staged: false,
  }));
}

/** The Changes DATA MODEL behind the Changes tab: the persisted scope + turn
 *  filters, the commits/turns dropdown data, the scope-driven file sections
 *  (published to the Viewed store), and the sidebar discard flow. Selection
 *  and layout stay with the caller (ChangesWorkbenchSurface). */
export interface ChangesModel {
  scope: Scope;
  setScope: (s: Scope) => void;
  turnFilter: TurnInfo | null;
  selectTurnFilter: (t: TurnInfo | null) => void;
  turns: TurnInfo[];
  commits: Commit[];
  commitsLoading: boolean;
  turnsLoading: boolean;
  commitsError: string | null;
  turnsError: string | null;
  /** The scope-driven lists (empty while a turn filter overrides them). */
  sections: Section[];
  /** What to render: the selected turn's authored files, else `sections`. */
  effectiveSections: Section[];
  loading: boolean;
  error: string | null;
  busy: boolean;
  refreshing: boolean;
  hasContent: boolean;
  /** New files are left out of these lists, which an empty one has to say. */
  trackedOnly: boolean;
  reload: () => Promise<void>;
  retrySources: () => Promise<void>;
  discardTarget: ChangedFile | null;
  setDiscardTarget: (f: ChangedFile | null) => void;
  runDiscard: (f: ChangedFile) => void;
  /** Live totals for every non-historical scope, independent of selection. */
  changeCounts: ChangeCounts;
}

interface LoadedChangesSection {
  files: ChangedFile[];
  kind: SectionKind;
  observation: number;
}

const changesSectionRequests =
  new LatestGenerationFlight<LoadedChangesSection>();

export function useChangesModel({
  active,
  workspaceId,
  baseBranch,
  folder,
  refreshKey,
  onChanged,
}: {
  active: boolean;
  workspaceId: string;
  baseBranch: string;
  folder: string;
  refreshKey: number;
  onChanged: (changedCwd?: string) => void;
}): ChangesModel {
  const dispatch = useWorkspaceDispatch();
  // Scope + turn filter live in the SHARED per-target store (see
  // changes-filter-store): multiple Changes surfaces can be mounted at once
  // for the same workspace, and per-instance copies would let their lists
  // diverge and race conflicting Viewed-store publishes. First
  // visit → "All changes"; after that the persisted choice, per git target.
  const { scope, turn: turnFilterId } = useChangesFilter(workspaceId);
  const sectionKey = sectionsCacheKey(workspaceId, scope, baseBranch);
  const commitKey = commitsCacheKey(workspaceId, baseBranch);
  // Cached dropdown rows paint in the same render as a workspace switch; their
  // effects below replace them atomically in the background.
  const [turnsSnapshot, setTurnsSnapshot] = useState<{
    workspaceId: string;
    turns: TurnInfo[];
  }>(() => ({
    workspaceId,
    turns: changesTurnsCache.get(workspaceId) ?? [],
  }));
  const turns = useMemo(
    () =>
      turnsSnapshot.workspaceId === workspaceId
        ? turnsSnapshot.turns
        : (changesTurnsCache.get(workspaceId) ?? []),
    [turnsSnapshot, workspaceId],
  );
  const setScope = useCallback(
    // Also clears the turn filter — scope + turn are mutually exclusive.
    (s: Scope) => setChangesScope(workspaceId, s),
    [workspaceId],
  );
  const selectTurnFilter = useCallback(
    (t: TurnInfo | null) =>
      setChangesTurnFilter(
        workspaceId,
        t ? { chatId: t.chatId, turnId: t.turnId } : null,
      ),
    [workspaceId],
  );
  // Turn filter: when set, the list shows one turn's agent-authored changes
  // instead of the scope. An unloaded, reset or deleted turn resolves to null so
  // the scope applies. The same TurnInfo reference is kept across reloads, so
  // derived rows don't churn.
  const turnFilterRef = useRef<TurnInfo | null>(null);
  const turnFilter = useMemo(() => {
    if (!turnFilterId) {
      turnFilterRef.current = null;
      return null;
    }
    const prev = turnFilterRef.current;
    if (
      prev &&
      prev.chatId === turnFilterId.chatId &&
      prev.turnId === turnFilterId.turnId
    ) {
      return prev;
    }
    const resolved =
      turns.find(
        (t) =>
          t.chatId === turnFilterId.chatId && t.turnId === turnFilterId.turnId,
      ) ?? null;
    turnFilterRef.current = resolved;
    return resolved;
  }, [turnFilterId, turns]);
  // Every retained surface for this exact scope observes one immutable
  // renderer-wide snapshot. A response published by either surface therefore
  // updates both atomically (including an authoritative empty array).
  const subscribeSections = useCallback(
    (listener: () => void) => subscribeChangesSections(sectionKey, listener),
    [sectionKey],
  );
  const getSectionsSnapshot = useCallback(
    () => readChangesSections(sectionKey),
    [sectionKey],
  );
  const cachedSections = useSyncExternalStore(
    subscribeSections,
    getSectionsSnapshot,
    getSectionsSnapshot,
  );
  const sections = useMemo(() => cachedSections ?? [], [cachedSections]);
  const setSections = useCallback(
    (next: React.SetStateAction<Section[]>, observation?: number) => {
      const current = readChangesSections(sectionKey) ?? [];
      const resolved = typeof next === "function" ? next(current) : next;
      writeChangesSections(
        workspaceId,
        scope,
        stableSections(current, resolved),
        baseBranch,
        observation,
      );
    },
    [scope, sectionKey, workspaceId, baseBranch],
  );
  // Recent commit rows power the scope menu before its refresh completes.
  const [commitsSnapshot, setCommitsSnapshot] = useState<{
    key: string;
    commits: Commit[];
  }>(() => ({
    key: commitKey,
    commits: changesCommitsCache.get(commitKey) ?? [],
  }));
  const commits =
    commitsSnapshot.key === commitKey
      ? commitsSnapshot.commits
      : (changesCommitsCache.get(commitKey) ?? []);
  const [commitRequest, setCommitRequest] = useState({
    key: commitKey,
    loading: !changesCommitsCache.has(commitKey),
    error: null as string | null,
  });
  const [turnRequest, setTurnRequest] = useState({
    key: workspaceId,
    loading: !changesTurnsCache.has(workspaceId),
    error: null as string | null,
  });
  const [discardTarget, setDiscardTarget] = useState<ChangedFile | null>(null);
  // Loading/error also carry their source key. A newly selected cold target
  // therefore cannot flash the previous target's rows, error, or false empty
  // state before the reload effect starts.
  const [requestSnapshot, setRequestSnapshot] = useState<{
    key: string;
    loading: boolean;
    error: string | null;
  }>(() => ({
    key: sectionKey,
    loading: !hasChangesSections(sectionKey),
    error: null,
  }));
  const loading =
    !hasChangesSections(sectionKey) &&
    (requestSnapshot.key === sectionKey ? requestSnapshot.loading : true);
  const error =
    requestSnapshot.key === sectionKey ? requestSnapshot.error : null;
  const setLoading = useCallback(
    (next: boolean) => {
      setRequestSnapshot((current) => ({
        key: sectionKey,
        loading: next,
        error: current.key === sectionKey ? current.error : null,
      }));
    },
    [sectionKey],
  );
  const setError = useCallback(
    (next: string | null) => {
      setRequestSnapshot((current) => ({
        key: sectionKey,
        loading:
          current.key === sectionKey
            ? current.loading
            : !hasChangesSections(sectionKey),
        error: next,
      }));
    },
    [sectionKey],
  );
  const [busy, setBusy] = useState(false);
  // Monotonic request id: a slower pre-discard/pre-refresh response must never
  // overwrite a newer authoritative list and resurrect a removed file.
  const reloadRequest = useRef(0);

  const historyRetries = useRef<{
    commits?: () => Promise<void>;
    turns?: () => Promise<void>;
  }>({});
  const retrySources = useCallback(async () => {
    await Promise.allSettled([
      historyRetries.current.commits?.(),
      historyRetries.current.turns?.(),
    ]);
  }, []);

  // Commits this worktree added on top of its base (`base..HEAD`, newest
  // first) — NOT the base branch's whole history. Reloaded per workspace /
  // base / refresh.
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    const retries = historyRetries.current;
    const load = () => {
      setCommitRequest((current) => ({
        key: commitKey,
        loading: true,
        error: current.key === commitKey ? current.error : null,
      }));
      return commitsForGeneration(workspaceId, baseBranch, refreshKey)
        .then((c) => {
          if (!cancelled) {
            writeBoundedCache(changesCommitsCache, commitKey, c);
            setCommitsSnapshot({ key: commitKey, commits: c });
            setCommitRequest({ key: commitKey, loading: false, error: null });
          }
        })
        .catch((error) => {
          // A transient git error must not blank a confirmed scope menu.
          if (!cancelled)
            setCommitRequest({
              key: commitKey,
              loading: false,
              error: gitFailureSummary(error, "Couldn't load this workspace's commits. Refresh to try again.", folder),
            });
        });
    };
    retries.commits = load;
    void load();
    return () => {
      cancelled = true;
      retries.commits = undefined;
    };
  }, [active, workspaceId, baseBranch, commitKey, refreshKey, folder]);

  // Turns for this workspace (newest first) — powers the turn-filter dropdown.
  // The selected turn resolves against this fresh list (see `turnFilter`
  // above); a stored selection whose turn was since reset/deleted is cleared
  // here — only once the FRESH list confirms it's gone, never preemptively
  // while the list is still loading.
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    const retries = historyRetries.current;
    const load = () => {
      setTurnRequest((current) => ({
        key: workspaceId,
        loading: true,
        error: current.key === workspaceId ? current.error : null,
      }));
      return turnsForGeneration(workspaceId, refreshKey, folder)
        .then((t) => {
          if (cancelled) return;
          writeBoundedCache(changesTurnsCache, workspaceId, t);
          setTurnsSnapshot({ workspaceId, turns: t });
          setTurnRequest({ key: workspaceId, loading: false, error: null });
          const saved = getChangesFilter(workspaceId).turn;
          if (
            saved &&
            !t.some(
              (x) => x.chatId === saved.chatId && x.turnId === saved.turnId,
            )
          ) {
            setChangesTurnFilter(workspaceId, null);
          }
        })
        .catch((error) => {
          // Preserve the last confirmed turn menu until a later refresh succeeds.
          if (!cancelled)
            setTurnRequest({
              key: workspaceId,
              loading: false,
              error: gitFailureSummary(error, "Couldn't load this chat's turns. Refresh to try again.", folder),
            });
        });
    };
    retries.turns = load;
    void load();
    return () => {
      cancelled = true;
      retries.turns = undefined;
    };
  }, [active, workspaceId, refreshKey, folder]);

  // Build the file list, per scope:
  //  • Uncommitted / Staged / Unstaged: the full patch for that exact Git
  //    comparison is authoritative for tracked rows. Status only enriches those
  //    rows and supplies untracked/conflict membership. This is crucial for AD:
  //    it cancels out of Uncommitted but remains visible on both index sides.
  //  • All changes: this branch's whole contribution vs its fork point, COMMITTED
  //    and uncommitted, in one list — a `worktree-vs-base` diff (fork point → the
  //    working tree) plus the untracked files from `gitStatus`. Files that still
  //    have uncommitted work read grey; fully-committed ones colour by type.
  //  • A commit: that commit's own diff (`gitShowCommit`).
  const reload = useCallback(async () => {
    const requestId = ++reloadRequest.current;
    const publicationToken = beginChangesSectionsRequest(
      sectionKey,
      refreshKey,
    );
    setLoading(true);
    setError(null);
    try {
      const { files, kind, observation } = await changesSectionRequests.run(
        sectionKey,
        refreshKey,
        async () => {
          const observation = beginChangeLineObservation();
          let files: ChangedFile[];
          let kind: SectionKind;
          if (
            scope.kind === "uncommitted" ||
            scope.kind === "staged" ||
            scope.kind === "unstaged"
          ) {
            const mode =
              scope.kind === "staged"
                ? "index-vs-head"
                : scope.kind === "unstaged"
                  ? "worktree-vs-index"
                  : "worktree-vs-head";
            const [status, scopeDiff] = await Promise.all([
              statusForGeneration(workspaceId, refreshKey, folder),
              gitDiff({
                workspaceId,
                mode,
                rawPatch: true,
                summaryLimit: LARGE_CHANGE_FILE_LIMIT,
              }),
            ]);
            writeBoundedCache(changesTrackedOnly, workspaceId, !!status.trackedOnly);
            const tracked = trackedFilesForScope(
              changedFilesFromDiffResult(scopeDiff),
              status,
            );
            const remote = scope.kind === "uncommitted" && reviewedStatus.get(status);
            const index = status.indexFingerprint;
            const includeUntracked = scope.kind === "uncommitted" || scope.kind === "unstaged";
            const untracked = includeUntracked ? await buildUntrackedFiles(folder, status.untracked,
              remote && index ? (path, text) => reviewUntracked(remote, path, text, index) : undefined) : [];
            if (remote && index && (tracked.length || untracked.length)) {
              const may = await remote.access().then(access => access.may, () => undefined);
              const edit = may?.capabilities.includes("edit");
              const clean = edit && may?.untrackedFiles && await remote.supports("git.clean", 2);
              if (!clean) for (const file of untracked) delete file.discardRemote;
              if (edit && await remote.supports("git.diff", 2) && await remote.supports("git.discard", 1)) {
                for (const file of tracked) {
                  if (!file.patch || file.binary || (file.isNewFile && !clean) ||
                      (file.oldPath && file.oldPath !== file.path) || file.status === "renamed") continue;
                  file.discardRemote = () => discardReviewed(remote, file.path, file.patch, index, file.isNewFile);
                }
              }
            }
            const conflicted = buildConflictedFiles(status.conflicted);
            const flat = [...tracked, ...untracked].sort((a, b) =>
              compareChangedFilePaths(a.path, b.path),
            );
            // One flat, header-less list — conflicts first, then the exact scope.
            files = [...conflicted, ...flat];
            kind = "changes";
          } else if (scope.kind === "all") {
            // The whole branch vs its fork point — committed AND uncommitted — in one
            // flat list. `worktree-vs-base` diffs the fork point against the WORKING
            // TREE, so a file changed by a commit AND edited since shows ONCE with its
            // net diff. `gitStatus` adds the untracked files (in no diff) and tells us
            // which tracked paths still have uncommitted work, so those read grey
            // (in-progress) while fully-committed changes colour by type.
            const [diffRes, status] = await Promise.all([
              gitDiff({
                workspaceId,
                mode: "worktree-vs-base",
                base: baseBranch,
                rawPatch: true,
                summaryLimit: LARGE_CHANGE_FILE_LIMIT,
              }),
              statusForGeneration(workspaceId, refreshKey, folder),
            ]);
            writeBoundedCache(changesTrackedOnly, workspaceId, !!status.trackedOnly);
            const conflictedPaths = new Set(
              status.conflicted.map((f) => f.path),
            );
            const dirty = new Set<string>([
              ...status.staged.map((f) => f.path),
              ...status.unstaged.map((f) => f.path),
              ...status.untracked,
            ]);
            const newPaths = new Set(
              [...status.staged, ...status.unstaged]
                .filter((f) => f.status === "added")
                .map((f) => f.path),
            );
            const tracked = changedFilesFromDiffResult(diffRes)
              // Conflicts render separately (red, first) — drop them here so a
              // mid-merge file isn't listed twice.
              .filter((f) => !conflictedPaths.has(f.path))
              .map((f) => ({
                ...f,
                committed: !dirty.has(f.path),
                // worktree-vs-base patch hash → the Viewed auto-unmark key (matches
                // the workbench viewer, which also diffs vs base).
                hash: hashString(f.patch),
                isNewFile: newPaths.has(f.path),
              }));
            const untracked = await buildUntrackedFiles(
              folder,
              status.untracked,
            );
            const conflicted = buildConflictedFiles(status.conflicted);
            const flat = [...tracked, ...untracked].sort((a, b) =>
              compareChangedFilePaths(a.path, b.path),
            );
            files = [...conflicted, ...flat];
            kind = "committed";
          } else if (isHistoryScope(scope)) {
            const result = await gitDiff({
              workspaceId,
              history: scope,
              ...(scope.kind === "commits" ? { base: baseBranch } : {}),
              rawPatch: true,
              summaryLimit: LARGE_CHANGE_FILE_LIMIT,
            });
            files = changedFilesFromDiffResult(result)
              .map((file) => ({
                ...file,
                hash: hashString(file.patch),
                committed: true,
              }))
              .sort((a, b) => compareChangedFilePaths(a.path, b.path));
            kind = "committed";
          } else {
            // A single commit — its own diff.
            const patch = (await gitShowCommit({ workspaceId, sha: scope.sha }))
              .patch;
            files = parseUnifiedDiffFiles(patch ?? "")
              .map((f) => ({
                ...f,
                hash: hashString(f.patch),
              }))
              .sort((a, b) => compareChangedFilePaths(a.path, b.path));
            kind = "committed";
          }
          return { files, kind, observation };
        },
      );
      if (
        requestId !== reloadRequest.current ||
        !isCurrentChangesSectionsRequest(sectionKey, publicationToken)
      ) {
        return;
      }
      // FileViewer addresses the same scope with an exact keyed query. Prime
      // every parsed patch before publishing rows so the first click can render
      // the completed diff in the selection commit (no loading interstitial).
      for (const file of files) {
        // An empty aggregate patch is authoritative only for a known new file
        // (untracked content is synthesized by FileViewer). Conflicts and rare
        // status-only tracked rows still need the per-path Git fallback.
        if (!file.patch && !file.isNewFile && file.status !== "untracked") {
          continue;
        }
        primeWorkspaceFileDiff(
          {
            workspaceId,
            path: file.path,
            diffScope: isHistoryScope(scope) ? "history" : scope.kind,
            ...(scope.kind === "all" || scope.kind === "commits"
              ? { baseBranch }
              : {}),
            ...(isHistoryScope(scope) ? { diffHistory: scope } : {}),
            ...(scope.kind === "commit" ? { diffSha: scope.sha } : {}),
          },
          file.patch ?? "",
        );
      }
      // Publish the ordered change set + per-file hashes for the Viewed flow
      // (row dimming + the auto-advance sweep + auto-unmark-on-change). The hash
      // is authoritative only in "All changes" (full = the complete change set).
      publishChanges(
        workspaceId,
        files.map((f) => ({ path: f.path, hash: f.hash ?? "" })),
        scope.kind === "all",
      );
      setSections(files.length ? [{ kind, title: null, files }] : [], observation);
    } catch (e) {
      if (
        requestId !== reloadRequest.current ||
        !isCurrentChangesSectionsRequest(sectionKey, publicationToken)
      ) {
        return;
      }
      setError(gitFailureSummary(e, "Couldn't read this workspace's changes. Refresh to try again.", folder));
      // Keep the complete prior list behind the error. Clearing it here makes
      // a transient bridge/git failure look like rows disappeared one by one.
    } finally {
      if (
        requestId === reloadRequest.current &&
        (isCurrentChangesSectionsRequest(sectionKey, publicationToken) ||
          hasChangesSections(sectionKey))
      ) {
        setLoading(false);
      }
    }
  }, [
    workspaceId,
    sectionKey,
    scope,
    folder,
    baseBranch,
    refreshKey,
    setSections,
    setLoading,
    setError,
  ]);

  useEffect(() => {
    if (!active) return;
    void reload();
    return () => {
      // Invalidates an in-flight request on scope/target/refresh changes and on
      // unmount. The next effect's reload claims the following request id.
      reloadRequest.current += 1;
    };
  }, [active, reload]);

  // A confirmation can stay open while an agent/terminal refresh lands. If
  // that path disappeared, became fully committed, or the user left the only
  // discardable scope, dismiss the stale dialog instead of letting Confirm run
  // a pathspec operation against an obsolete row.
  useEffect(() => {
    if (!active) return;
    if (!discardTarget || loading) return;
    const live = sections
      .flatMap((section) => section.files)
      .find((file) => file.path === discardTarget.path);
    if (discardTarget.discardRemote ? !live?.discardRemote || live.patch !== discardTarget.patch || live.hash !== discardTarget.hash : scope.kind !== "all" || live?.committed !== false) {
      setDiscardTarget(null);
    }
  }, [active, discardTarget, loading, scope.kind, sections]);

  // Scope totals refresh independently of the selected historical/turn filter.
  // The headline badge consumes `.all`; each menu row consumes its own exact
  // comparison, so an AD path reads 0 / 0 / 1 / 1 as Git actually represents it.
  const changeCounts = useChangeCounts(workspaceId, refreshKey, active);

  // The only write control: Discard reverts a tracked file to HEAD or deletes an
  // untracked or staged-new one. Both are destructive, so the row confirms first.
  const runDiscard = useCallback(
    (file: ChangedFile) => {
      setDiscardTarget(null);
      setBusy(true);
      void (async () => {
        try {
          // No status hint — discardPath self-resolves from `git status`, so a
          // file the diff-vs-base parser labelled "added" but that's actually
          // committed (tracked) gets reverted, not silently skipped.
          let outcome: DiscardOutcome | null = null;
          if (file.discardRemote) {
            const confirmed = editorDraftStamp();
            await file.discardRemote();
            if (forgetEditorDraft(folder, file.path, confirmed)) outcome = file.isNewFile ? "removed" : "reverted";
          } else {
            outcome = await discardPath(workspaceId, file.path, { cwd: folder, expectedNew: file.isNewFile === true });
          }
          // Target the workspace where this async operation began. If the user
          // switched worktrees while git ran, a same-named tab there is safe.
          if (outcome) dispatch({
            type: "RECONCILE_WORKBENCH_FILE_DISCARD",
            scope: folder,
            path: file.path,
            outcome,
          });
          // Remove the confirmed path synchronously; the generation refresh
          // below replaces this optimistic list with authoritative git state.
          // This eliminates the clickable stale-row window after deletion.
          setSections((current) =>
            current
              .map((section) => ({
                ...section,
                files: section.files.filter(
                  (entry) => entry.path !== file.path,
                ),
              }))
              .filter((section) => section.files.length > 0),
          );
          onChanged(folder);
        } catch (e) {
          if (file.discardRemote && showPendingChange(e, workspaceId, "Discard")) return;
          const failure = plainGitFailure(e, "Refresh the changes, then try again.", { cloud: isCloudWorkspace(folder) });
          console.warn(`[changes] discard failed: ${failure.detail}`);
          if (!file.discardRemote) setError(failure.summary);
          toast.error(`Couldn't discard ${pathBaseName(file.path)}`, {
            description: failure.summary,
            details: failure.detail,
          });
          // Staged-new discard is unstage → clean. If clean fails, the index
          // still changed; refresh the authoritative generation on failures as
          // well so a partially completed operation never leaves stale rows.
          onChanged(folder);
        } finally {
          setBusy(false);
        }
      })();
    },
    [workspaceId, folder, dispatch, onChanged, setSections, setError],
  );

  // The list source: a selected turn's authored files override the scope-driven
  // `sections`. Mapped to ChangedFile rows (committed-style: coloured by type,
  // no discard — a turn view is read-only).
  const turnSections: Section[] = useMemo(() => {
    if (!turnFilter) return [];
    return [
      {
        kind: "committed",
        title: null,
        files: turnFilter.files.map((f) => ({
          path: f.path,
          oldPath: f.oldPath,
          tooLarge: f.tooLarge,
          status: f.status as FileChangeStatus,
          additions: f.additions,
          deletions: f.deletions,
          patch: "",
          binary: false,
          staged: false,
          committed: true,
        })),
      },
    ];
  }, [turnFilter]);
  const effectiveSections = turnFilter ? turnSections : sections;

  return {
    scope,
    setScope,
    turnFilter,
    selectTurnFilter,
    turns,
    commits,
    commitsLoading:
      commitRequest.key === commitKey
        ? commitRequest.loading
        : !changesCommitsCache.has(commitKey),
    turnsLoading:
      turnRequest.key === workspaceId
        ? turnRequest.loading
        : !changesTurnsCache.has(workspaceId),
    commitsError: commitRequest.key === commitKey ? commitRequest.error : null,
    turnsError: turnRequest.key === workspaceId ? turnRequest.error : null,
    sections,
    effectiveSections,
    loading,
    error,
    busy,
    refreshing: requestSnapshot.key === sectionKey && requestSnapshot.loading,
    hasContent: hasChangesSections(sectionKey) || !!turnFilter,
    trackedOnly: changesTrackedOnly.get(workspaceId) ?? false,
    reload,
    retrySources,
    discardTarget,
    setDiscardTarget,
    runDiscard,
    changeCounts,
  };
}

/** The changed-file list body — error / loading / empty / flat list / folder
 *  tree. The Changes tab's sidebar list body. */
export function ChangesList({
  sections,
  detailEmptyStateVisible,
  view,
  loading,
  error,
  showError = true,
  turnFilterActive,
  rowActions,
  scrollKey,
  searchQuery = "",
  foldKey = "",
}: {
  sections: Section[];
  detailEmptyStateVisible: boolean;
  view: ViewMode;
  loading: boolean;
  error: string | null;
  showError?: boolean;
  /** Loading never blanks an active turn view — its rows come from the turn
   *  record, not the in-flight scope reload. */
  turnFilterActive: boolean;
  rowActions: RowActions;
  /** Keyed scroll memory (see shell/scroll-memory). The list remounts on
   *  every workspace switch (per-target ChangesSurface key), so a key scoped
   *  to the worktree restores the reader's place on return. */
  scrollKey?: string;
  /** A path search reveals matching folders without overwriting their normal
   * expansion state. Very large results keep the usual collapsed default. */
  searchQuery?: string;
  /** Git target whose folded folders persist (changes-collapsed-folders). */
  foldKey?: string;
}) {
  const memoryRef = useScrollMemoryRef(scrollKey ?? null);
  const foldedFolders = useChangesCollapsedFolders(foldKey);
  const [scrollElement, setScrollElement] = useState<HTMLElement | null>(null);
  const listScrollRef = useCallback(
    (node: HTMLDivElement | null) => {
      memoryRef(node);
      setScrollElement(node);
    },
    [memoryRef],
  );
  const flatFileCount = sections.reduce(
    (total, section) => total + section.files.length,
    0,
  );
  const virtualizeFlat =
    view === "flat" &&
    flatFileCount > LARGE_CHANGE_FILE_LIMIT &&
    sections.every((section) => section.title == null);
  const { viewedKey, viewedVersion } = rowActions;
  const virtualFiles = useMemo(() => {
    if (!virtualizeFlat) return [];
    return sections.flatMap((section) => section.files).sort(
      (left, right) =>
        Number(isFileViewed(viewedKey, left.path)) -
        Number(isFileViewed(viewedKey, right.path)),
    );
    // The viewed registry is mutable; its published version invalidates the sort.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sections, virtualizeFlat, viewedKey, viewedVersion]);
  const pendingFocus = useRef<string | null>(null);
  const emptyState = searchQuery ? (
    <SharedEmptyState icon={SearchX} className="py-6">
      No files match your search
    </SharedEmptyState>
  ) : detailEmptyStateVisible ? null : (
    <SharedEmptyState icon={FileDiff} className="py-6">
      No changes
    </SharedEmptyState>
  );

  function handleFileKey(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented || event.nativeEvent.isComposing ||
        event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    const list = event.currentTarget;
    const target = event.target;
    if (!(target instanceof HTMLElement) || (target !== list && !target.hasAttribute("data-change-file"))) return;
    if (!["ArrowUp", "ArrowDown", "Home", "End", "Enter", " "].includes(event.key)) return;

    const rows = Array.from(list.querySelectorAll<HTMLElement>("[data-change-file]"));
    const count = virtualizeFlat ? virtualFiles.length : rows.length;
    if (count === 0) return;
    const currentPath = target.dataset.changeFile ?? rowActions.selected;
    const current = virtualizeFlat
      ? virtualFiles.findIndex((file) => file.path === currentPath)
      : rows.findIndex((row) => row.dataset.changeFile === currentPath);
    let index = Math.max(0, current);
    switch (event.key) {
      case "ArrowUp": index = current < 0 ? count - 1 : Math.max(0, current - 1); break;
      case "ArrowDown": index = Math.min(count - 1, current + 1); break;
      case "Home": index = 0; break;
      case "End": index = count - 1; break;
    }
    event.preventDefault();
    const file = virtualizeFlat ? virtualFiles[index] : undefined;
    const row = file ? rows.find((item) => item.dataset.changeFile === file.path) : rows[index];
    if (row) {
      row.click();
      row.scrollIntoView({ block: "nearest" });
    } else if (file) {
      // Focus the row once scrolling brings it into the virtual window.
      pendingFocus.current = file.path;
      list.focus({ preventScroll: true });
      list.scrollTop = index * CHANGE_ROW_HEIGHT;
      rowActions.onSelect(file);
    }
  }
  return (
    <div
      ref={listScrollRef}
      className="@container/changes min-h-0 flex-1 overflow-auto"
      role="group"
      aria-label="Changed files"
      data-zeros-arrow-navigation=""
      aria-busy={loading || undefined}
      tabIndex={flatFileCount > 0 ? 0 : undefined}
      onKeyDown={handleFileKey}
    >
      {error && showError && (
        <div className="bg-red-bg text-red-on-bg m-3 rounded-md px-3 py-2 text-xs">
          {error}
        </div>
      )}
      {loading && !turnFilterActive && sections.length === 0 ? null : error &&
        sections.length === 0 ? null : sections.length === 0 ? (
        emptyState
      ) : virtualizeFlat ? (
        <VirtualizedFlatFiles
          files={virtualFiles}
          scrollElement={scrollElement}
          pendingFocus={pendingFocus}
          {...rowActions}
        />
      ) : view === "flat" ? (
        sections.map((s) => (
          <FileSection key={s.kind} section={s} {...rowActions} />
        ))
      ) : (
        sections.map((s) => (
          <TreeSection
            key={s.kind}
            section={s}
            searchQuery={
              flatFileCount <= LARGE_CHANGE_FILE_LIMIT ? searchQuery : ""
            }
            foldKey={foldKey}
            foldedFolders={foldedFolders}
            {...rowActions}
          />
        ))
      )}
    </div>
  );
}

/** Keep dependency-sized flat views to a few dozen mounted rows. Paths remain
 * complete in the model (selection, counts, and tree mode stay authoritative);
 * only offscreen DOM is elided. */
function VirtualizedFlatFiles({
  files,
  scrollElement,
  pendingFocus,
  selected,
  viewedKey,
  ...actions
}: {
  files: ChangedFile[];
  scrollElement: HTMLElement | null;
  pendingFocus: React.MutableRefObject<string | null>;
} & RowActions) {
  const [viewport, setViewport] = useState({ scrollTop: 0, height: 700 });
  useLayoutEffect(() => {
    if (!scrollElement) return;
    const measure = () => {
      setViewport((current) => {
        const next = {
          scrollTop: scrollElement.scrollTop,
          height: scrollElement.clientHeight || current.height,
        };
        return next.scrollTop === current.scrollTop &&
          next.height === current.height
          ? current
          : next;
      });
    };
    measure();
    scrollElement.addEventListener("scroll", measure, { passive: true });
    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(measure);
    observer?.observe(scrollElement);
    return () => {
      scrollElement.removeEventListener("scroll", measure);
      observer?.disconnect();
    };
  }, [scrollElement]);
  const window = visibleChangeWindow({
    itemCount: files.length,
    scrollTop: viewport.scrollTop,
    viewportHeight: viewport.height,
  });
  const visible = files.slice(window.start, window.end);
  useLayoutEffect(() => {
    const path = pendingFocus.current;
    if (!path || !scrollElement) return;
    const focused = scrollElement.ownerDocument.activeElement;
    if (!scrollElement.contains(focused)) {
      pendingFocus.current = null;
      return;
    }
    const row = scrollElement.querySelector<HTMLElement>(`[data-change-file="${CSS.escape(path)}"]`);
    if (!row) return;
    pendingFocus.current = null;
    row.focus({ preventScroll: true });
  }, [pendingFocus, scrollElement, window.start, window.end]);
  return (
    <div className="relative" style={{ height: window.totalHeight }}>
      <div
        className="absolute inset-x-0 top-0"
        style={{ transform: `translateY(${window.offset}px)` }}
      >
        {visible.map((file) => (
          <FileRow
            key={file.path}
            file={file}
            depth={1}
            showDir
            isSelected={selected === file.path}
            viewed={isFileViewed(viewedKey, file.path)}
            {...actions}
          />
        ))}
      </div>
    </div>
  );
}

export interface RowActions {
  itemFolder?: string;
  selected: string | null;
  busy: boolean;
  /** Section default for the badge colour + A/M/D letter: a committed scope (a
   *  single commit, or All changes) hides the letter and colours by type;
   *  uncommitted leaves it grey with the letter. A row may override the COLOUR
   *  via `file.committed` (All changes, which mixes both). */
  committed: boolean;
  /** "All changes" filter on a writable (non-trunk) worktree → Discard is
   *  available on hover, but only per-file when the row has uncommitted work
   *  (`file.committed === false`); a fully-committed file has nothing to
   *  discard, so its hover Discard is hidden. */
  interactive: boolean;
  /** Git target key for the Viewed store (dims rows the user marked viewed). */
  viewedKey: string;
  /** Changes only when the external viewed-file store publishes. Used to
   * memoize ordering without re-sorting on ordinary file selection. */
  viewedVersion: number;
  onSelect: (f: ChangedFile) => void;
  /** Intent prefetch: warms content and a hidden virtualized diff before the
   * click's urgent selection update. */
  onPrefetch?: (f: ChangedFile) => void;
  onDiscard: (f: ChangedFile) => void;
}

/** A collapsible group header (Conflicts / Files changed). The flat `changes`
 *  list has `title === null` and renders no header at all. */
function SectionHeader({
  open,
  title,
  count,
  onToggle,
}: {
  open: boolean;
  title: string;
  count: number;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onToggle}
      className="text-fg2 hover:bg-bg2-hover/40 flex w-full items-center gap-1.5 px-2 py-1.5 text-left text-xs font-medium transition-colors"
    >
      {open ? (
        <ChevronDown className="size-3" />
      ) : (
        <ChevronRight className="size-3" />
      )}
      {title}
      <span className="text-fg2">{count}</span>
    </button>
  );
}

function FileSection({
  section,
  selected,
  viewedKey,
  viewedVersion,
  ...actions
}: { section: Section } & RowActions) {
  const [open, setOpen] = useState(true);
  // Viewed files sink to the bottom (still dimmed) so the review sweep always
  // works top-to-bottom — the next unviewed change is the topmost row. Stable
  // sort keeps each group in its original order.
  const ordered = useMemo(
    () =>
      [...section.files].sort(
        (x, y) =>
          Number(isFileViewed(viewedKey, x.path)) -
          Number(isFileViewed(viewedKey, y.path)),
      ),
    // `isFileViewed` reads an external mutable registry. Its published version
    // is intentionally the dependency that invalidates this derived ordering.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [section.files, viewedKey, viewedVersion],
  );
  const rows = ordered.map((f) => (
    <FileRow
      key={f.path}
      file={f}
      depth={1}
      showDir
      isSelected={selected === f.path}
      viewed={isFileViewed(viewedKey, f.path)}
      {...actions}
    />
  ));
  if (section.title == null) return <div>{rows}</div>;
  return (
    <div>
      <SectionHeader
        open={open}
        title={section.title}
        count={section.files.length}
        onToggle={() => setOpen((o) => !o)}
      />
      {open && rows}
    </div>
  );
}

/** In a narrow list the name gets the room. Screen readers still read what steps back. */
const NARROW_LIST_HIDES = "@max-xs/changes:sr-only";

const FileRow = React.memo(function FileRow({
  file,
  itemFolder,
  depth,
  showDir,
  isSelected,
  viewed,
  busy,
  committed,
  interactive,
  onSelect,
  onPrefetch,
  onDiscard,
}: {
  file: ChangedFile;
  depth: number;
  isSelected: boolean;
  viewed: boolean;
  /** Flat list → show the dimmed directory prefix; tree → basename only. */
  showDir?: boolean;
} & Omit<RowActions, "selected" | "viewedKey" | "viewedVersion">) {
  // Discard on hover only when the row has uncommitted work — a fully-committed
  // file (committed === true) has nothing to discard, so hide it.
  const canDiscard = !!file.discardRemote || (interactive && file.committed === false);
  const isRename =
    file.status === "renamed" && !!file.oldPath && file.oldPath !== file.path;
  const row = (
    <div
      data-change-file={file.path}
      data-zeros-arrow-navigation=""
      role="group"
      aria-label={file.path}
      aria-current={isSelected || undefined}
      tabIndex={-1}
      onClick={(event) => {
        event.currentTarget.focus({ preventScroll: true });
        onSelect(file);
      }}
      onPointerEnter={() => onPrefetch?.(file)}
      onFocus={() => onPrefetch?.(file)}
      className={cn(
        "group/change-row focus-visible:inset-ring focus-visible:inset-ring-accent flex min-h-7 cursor-pointer items-center gap-2 py-1 pr-3 text-xs leading-4.5 transition-colors focus-visible:outline-none",
        // Selection is a step above the surface's hover.
        isSelected ? "bg-selected-bg" : "hover:bg-bg1-hover",
      )}
      style={{ paddingLeft: 4 + depth * 14 }} // check:ui ignore-line (18px left at depth 1 (flat Changes list); 12px right via pr-3)
    >
      {/* Viewed dims only the icon and the name; counts and the square keep
          their full strength. */}
      {!showDir && (
        <span className={cn("inline-flex shrink-0", viewed && "opacity-50")}>
          <FileTypeIcon name={file.path} />
        </span>
      )}
      {isRename ? (
        // Moved file → "old/path → new/path" (both dirs dimmed, names bright);
        // the tree shows only the new name.
        <Tooltip label={`${file.oldPath} → ${file.path}`}>
          {showDir ? (
            <span className="flex min-w-0 flex-1 items-center">
              <span className="min-w-0 truncate">
                <PathLabel path={file.oldPath!} showDir viewed={viewed} />
              </span>
              <span className="text-fg2 shrink-0 px-1.5">→</span>
              <span className="min-w-0 truncate">
                <PathLabel path={file.path} showDir viewed={viewed} />
              </span>
            </span>
          ) : (
            <span className="relative min-w-0 flex-1 truncate">
              <span className="sr-only">{file.oldPath} → </span>
              <PathLabel path={file.path} viewed={viewed} />
            </span>
          )}
        </Tooltip>
      ) : (
        <Tooltip label={file.path}>
          <span className="min-w-0 flex-1 truncate">
            <PathLabel path={file.path} showDir={showDir} viewed={viewed} />
          </span>
        </Tooltip>
      )}

      {/* Right side: status glyph + ± counts + state dot, with Discard stacked
          on top and revealed on hover/focus. Both layers keep one fixed grid
          cell, and the action remains the pointer target even while transparent:
          moving from the row into the icon can no longer bounce pointer events
          back to the hidden status SVG and collapse the hover state. */}
      <div className="grid min-w-5 shrink-0 items-center">
        <span
          className={cn(
            "relative col-start-1 row-start-1 flex items-center justify-end gap-1.5 transition-opacity",
            canDiscard &&
              "pointer-events-none group-hover/change-row:opacity-0",
          )}
        >
          <span className={cn("flex items-center gap-1.5", NARROW_LIST_HIDES)}>
            {!committed && <StatusGlyph status={file.status} />}
            {file.lineCountsKnown === false ? (
              <span className="text-2xxs tabular-nums" />
            ) : (
              <LineCounts additions={file.additions} deletions={file.deletions} />
            )}
          </span>
          {/* Square COLOUR is per-file when the scope sets it (All changes mixes
              committed + uncommitted), else the section default. */}
          <StatusSquare
            status={file.status}
            committed={file.committed ?? committed}
          />
        </span>
        {canDiscard && (
          <div className="relative z-10 col-start-1 row-start-1 flex items-center justify-self-end opacity-0 transition-opacity group-hover/change-row:opacity-100 focus-within:opacity-100">
            <RowBtn
              title={file.isNewFile ? "Delete untracked file" : "Discard"}
              disabled={busy}
              onClick={() => onDiscard(file)}
            >
              <Undo2 className="size-3.5" />
            </RowBtn>
          </div>
        )}
      </div>
    </div>
  );
  return itemFolder ? (
    <FileItemContextMenu cwd={itemFolder} path={file.path} deleted={file.status === "deleted"}>
      {row}
    </FileItemContextMenu>
  ) : row;
});

/** "+N −M" in the file row's green/red count style; zero sides are omitted. */
export function LineCounts({
  additions,
  deletions,
  className,
}: {
  additions: number;
  deletions: number;
  className?: string;
}) {
  return (
    <span className={cn("text-2xxs shrink-0 tabular-nums", className)}>
      {additions > 0 && <span className="text-green-text">+{additions}</span>}
      {deletions > 0 && (
        <span className={cn("text-red-text", additions > 0 && "ml-1")}>
          −{deletions}
        </span>
      )}
    </span>
  );
}

function RowBtn({
  title,
  disabled,
  onClick,
  className,
  children,
}: {
  title: string;
  disabled?: boolean;
  onClick: () => void;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <Tooltip label={title} className="pointer-events-none">
      <IconButton
        type="button"
        label={title}
        disabled={disabled}
        onClick={(e) => {
          e.stopPropagation();
          onClick();
        }}
        className={cn("flex disabled:opacity-30", className)}
      >
        {children}
      </IconButton>
    </Tooltip>
  );
}

/** The change TYPE behind a row's badge. created = added/untracked (＋),
 *  modified = modified/renamed (•), deleted (−), conflicted (•, always red). */
type ChangeKind = "created" | "modified" | "deleted" | "conflicted";

function changeKind(status: FileChangeStatus): ChangeKind {
  if (status === "conflicted") return "conflicted";
  if (status === "added" || status === "untracked") return "created";
  if (status === "deleted") return "deleted";
  return "modified"; // modified | renamed
}

const KIND_STYLE: Record<
  ChangeKind,
  { committedColor: string; label: string }
> = {
  created: { committedColor: "text-green-text", label: "Created" },
  modified: { committedColor: "text-yellow-text", label: "Modified" },
  deleted: { committedColor: "text-red-text", label: "Deleted" },
  conflicted: { committedColor: "text-red-text", label: "Conflicted" },
};

/** A 12px square badge (square-plus/-dot/-minus are not in lucide-react 1.17,
 *  so they're inlined). Shape is the change type, color the lifecycle: grey
 *  while uncommitted, then green/gold/red once committed; conflicts are always
 *  red. */
function StatusSquare({
  status,
  committed,
}: {
  status: FileChangeStatus;
  committed: boolean;
}) {
  const kind = changeKind(status);
  const { committedColor, label } = KIND_STYLE[kind];
  const color =
    kind === "conflicted"
      ? "text-red-text"
      : committed
        ? committedColor
        : "text-fg2";
  return (
    <svg
      role="img"
      aria-label={label}
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn("shrink-0", color)}
    >
      <rect width="18" height="18" x="3" y="3" rx="2" />
      {kind === "created" && (
        <>
          <path d="M8 12h8" />
          <path d="M12 8v8" />
        </>
      )}
      {kind === "deleted" && <path d="M8 12h8" />}
      {(kind === "modified" || kind === "conflicted") && (
        <circle cx="12" cy="12" r="1" />
      )}
    </svg>
  );
}

/** A file path as a dimmed directory prefix + a bright basename (flat list);
 *  tree rows pass showDir=false to show just the basename. */
function PathLabel({
  path,
  showDir,
  viewed = false,
}: {
  path: string;
  showDir?: boolean;
  /** A viewed file's name steps back to fg2. */
  viewed?: boolean;
}) {
  const slash = path.lastIndexOf("/");
  const dir = slash >= 0 ? path.slice(0, slash + 1) : "";
  const name = slash >= 0 ? path.slice(slash + 1) : path;
  return (
    <>
      {showDir && dir && <span className="text-fg2">{dir}</span>}
      <span className={viewed ? "text-fg2" : "text-fg1"}>{name}</span>
    </>
  );
}

/** A/M/D/R/U/! — uniform 12px --fg1 letters (the change TYPE, read off the
 *  letter not a colour; the square-dot beside it carries the lifecycle STATE). */
function StatusGlyph({ status }: { status: FileChangeStatus }) {
  const ch: Record<FileChangeStatus, string> = {
    added: "A",
    modified: "M",
    deleted: "D",
    renamed: "R",
    untracked: "U",
    conflicted: "!",
  };
  return (
    <span className="text-fg1 w-3.5 shrink-0 text-center text-xs font-medium">
      {ch[status]}
    </span>
  );
}

function useTreeExpansion(defaultOpen: boolean, searchQuery: string) {
  const [open, setOpen] = useState(defaultOpen);
  const [collapsedSearch, setCollapsedSearch] = useState<string | null>(null);
  const expanded = searchQuery ? collapsedSearch !== searchQuery : open;
  const toggle = () => {
    if (searchQuery) setCollapsedSearch(expanded ? searchQuery : null);
    else setOpen((value) => !value);
  };
  return { expanded, toggle };
}

type FolderFolds = {
  /** Empty for a list without persisted folds. */
  foldKey: string;
  foldedFolders: ReadonlySet<string>;
};

/** A folder's fold: persisted per workspace, except while a search reveals
 *  matches or a very large list keeps its session-only collapsed default. */
function useFolderExpansion(
  path: string | undefined,
  collapseFolders: boolean,
  searchQuery: string,
  { foldKey, foldedFolders }: FolderFolds,
) {
  const session = useTreeExpansion(!collapseFolders, searchQuery);
  if (!foldKey || !path || collapseFolders || searchQuery) return session;
  const expanded = !foldedFolders.has(path);
  return {
    expanded,
    toggle: () => setChangesFolderCollapsed(foldKey, path, expanded),
  };
}

function TreeSection({
  section,
  searchQuery,
  ...a
}: { section: Section; searchQuery: string } & FolderFolds & RowActions) {
  const tree = useMemo(() => buildFileTree(section.files), [section.files]);
  const { expanded, toggle } = useTreeExpansion(true, searchQuery);
  const collapseFolders = section.files.length > LARGE_CHANGE_FILE_LIMIT;
  const rows = tree.map((node) => (
    <TreeRow
      key={node.name + (node.path ?? "")}
      node={node}
      depth={1}
      collapseFolders={collapseFolders}
      searchQuery={searchQuery}
      {...a}
    />
  ));
  if (section.title == null) return <div>{rows}</div>;
  return (
    <div>
      <SectionHeader
        open={expanded}
        title={section.title}
        count={section.files.length}
        onToggle={toggle}
      />
      {expanded && rows}
    </div>
  );
}

function TreeRow({
  node,
  depth,
  collapseFolders,
  searchQuery,
  foldKey,
  foldedFolders,
  selected,
  viewedKey,
  viewedVersion,
  ...actions
}: {
  node: TreeNode;
  depth: number;
  collapseFolders: boolean;
  searchQuery: string;
} & FolderFolds & RowActions) {
  const { expanded, toggle } = useFolderExpansion(
    node.path,
    collapseFolders,
    searchQuery,
    { foldKey, foldedFolders },
  );
  if (node.file) {
    return (
      <FileRow
        file={node.file}
        depth={depth}
        isSelected={selected === node.file.path}
        viewed={isFileViewed(viewedKey, node.file.path)}
        {...actions}
      />
    );
  }
  return (
    <div>
      <button
        type="button"
        onClick={toggle}
        aria-expanded={expanded}
        className="text-fg2 hover:bg-bg2-hover/40 relative flex w-full items-center gap-1.5 py-1 pr-3 text-left text-xs transition-colors"
        style={{ paddingLeft: 4 + depth * 14 }} // check:ui ignore-line (tree folder row — same 4+depth*14 indent as FileRow so files/folders align)
      >
        {expanded ? (
          <ChevronDown className="size-3" />
        ) : (
          <ChevronRight className="size-3" />
        )}
        <Folder className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate">{node.name}</span>
        {/* A folded folder sums its files, aligned with the file rows' counts
            (the spacer stands in for their status square). */}
        {!expanded && (
          <>
            <LineCounts
              additions={node.additions ?? 0}
              deletions={node.deletions ?? 0}
              className={NARROW_LIST_HIDES}
            />
            <span aria-hidden className="size-3 shrink-0" />
          </>
        )}
      </button>
      {expanded &&
        node.children.map((c) => (
          <TreeRow
            key={c.name + (c.path ?? "")}
            node={c}
            depth={depth + 1}
            collapseFolders={collapseFolders}
            searchQuery={searchQuery}
            foldKey={foldKey}
            foldedFolders={foldedFolders}
            selected={selected}
            viewedKey={viewedKey}
            viewedVersion={viewedVersion}
            {...actions}
          />
        ))}
    </div>
  );
}

/** The tab's empty state: the shared block, one line under the branch mark. */
export function EmptyState({
  title,
  icon = GitBranch,
}: {
  title: string;
  /** Glyph above the line — defaults to the source-view branch mark. */
  icon?: LucideIcon;
}) {
  return <SharedEmptyState icon={icon}>{title}</SharedEmptyState>;
}
