// Create records a source; only the Create button performs a workspace action.
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { defaultRangeExtractor, useVirtualizer } from "@tanstack/react-virtual";
import { repositoryRemoteUrl } from "../../features/repositories/use-repository-remote";
import { IconButton } from "@/renderer/shared/ui/primitives/icon-button";
import {
  Check,
  ChevronDown,
  CircleDot,
  GitBranch,
  GitPullRequest,
  Laptop,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import { Button, GithubIcon } from "../../shared/ui";
import { cn } from "../../shared/ui/cn";
import { ZerosSpinner } from "../../shared/ui/loading";
import { Tooltip } from "../../shared/ui/primitives";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "../../shared/ui/primitives/popover";
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "../../shared/ui/primitives/tabs";
import {
  ghPrList,
  gitListAllBranches,
  gitRepoBranchCatalog,
  isGitErrorShape,
  type Branch,
  type PR,
} from "../../platform/git";
import { LOCAL_ISSUES } from "../../platform/github-issues";
import type { Project } from "../../state/projects-store";
import {
  createLocalBranchesCache,
  createBranchCatalogCache,
  createRemoteCatalogCache,
  GIT_READ_MAX_AGE_MS,
  GITHUB_READ_MAX_AGE_MS,
  openPrsCache,
} from "../../state/read-caches";
import { useRecoveringRead } from "../../state/use-recovering-read";
import { useBridgeStatus } from "../../platform/bridge/use-bridge";
import { RepositoryIcon } from "../../features/repositories/repository-icon";
import { relativeAge } from "../../features/settings/cloud-computer-model";
import { useDelayedPending } from "../../shared/lib/use-delayed-pending";
import { toast } from "../../shared/ui/primitives/elements";
import {
  branchBase,
  defaultDispatcherBase,
  linkedBranchBase,
  searchBranches,
  searchPullRequests,
  type DispatcherBase,
} from "./dispatcher-source";
import { rememberCreateSourceTab, rememberedCreateSourceTab } from "./create-source-tab";

import { CreateTargetPicker } from "./create-target-picker";
import { useCreateIssues, warmIssues, type IssueActions } from "./use-create-issues";

export type { DispatcherBase } from "./dispatcher-source";
const NO_BRANCHES: Branch[] = [];
const NO_PRS: PR[] = [];
const BRANCH_ROW_HEIGHT = 32;
const BRANCH_VIEWPORT_ROWS = 9; // 300px viewport, including list padding.
type Tab = "local" | "remote" | "prs" | "issues";

function localPullRequestSource(
  pr: PR,
  remote: string,
): NonNullable<DispatcherBase["localPullRequest"]> {
  const sameRepository =
    pr.headRepository &&
    pr.url.toLowerCase() ===
      `https://github.com/${pr.headRepository}/pull/${pr.number}`.toLowerCase();
  // Continue the PR: push to its head branch, target its base, link it. A
  // fork's head is in another repository, so its pushes are refused.
  return {
    number: pr.number,
    remote,
    headSha: pr.headSha ?? "",
    targetBranch: pr.baseBranch,
    headBranch: pr.headBranch,
    url: pr.url,
    ...(!sameRepository ? { headRepository: pr.headRepository || "a fork" } : {}),
  };
}

function sourceReadError(error: unknown): Error {
  return error instanceof Error
    ? error
    : new Error(isGitErrorShape(error) ? error.message : String(error));
}

async function readCatalog(key: string, fetch = false) {
  const [repoRoot] = JSON.parse(key) as [string, string | null];
  try {
    const catalog = await gitRepoBranchCatalog({ repoRoot, fetch });
    if (!catalog) throw new Error("Repository branches are unavailable.");
    return catalog;
  } catch (error) {
    throw sourceReadError(error);
  }
}
async function readLocalBranches(key: string) {
  const [repoRoot, repoSlug] = JSON.parse(key) as [string, string];
  return gitListAllBranches({ repoRoot, repoSlug }).catch((error: unknown) => {
    throw sourceReadError(error);
  });
}

/** Project intent warms local metadata; only the selected project fetches. */
export function warmCreateSourceProject(project: Project): void {
  if (project.isGitRepository === false) return;
  const catalogKey = JSON.stringify([project.repoRoot, project.originUrl]);
  const localKey = JSON.stringify([project.repoRoot, project.repoSlug]);
  void createBranchCatalogCache
    .load(catalogKey, () => readCatalog(catalogKey), {
      maxAgeMs: GIT_READ_MAX_AGE_MS,
    })
    .catch(() => {});
  void createLocalBranchesCache
    .load(localKey, () => readLocalBranches(localKey), {
      maxAgeMs: GIT_READ_MAX_AGE_MS,
    })
    .catch(() => {});
}

interface CreateFromSourceProps {
  project: Project | null;
  value: DispatcherBase | null;
  onChange: (base: DispatcherBase | null) => void;
  active?: boolean;
  disabled?: boolean;
  /** One-shot request to open the picker (a repository's "Create from…").
   *  Each new id opens it once; the caller clears it via onOpenRequestHandled. */
  openRequestId?: number | null;
  onOpenRequestHandled?: () => void;
  /** A Create link's branch to choose once this project's branches are read. */
  branchRequest?: { id: number; branch: string } | null;
  onBranchRequestHandled?: (id: number) => void;
  issueActions: IssueActions;
}

export function CreateFromSource({
  project,
  value,
  onChange,
  active = true,
  disabled = false,
  openRequestId = null,
  onOpenRequestHandled,
  branchRequest = null,
  onBranchRequestHandled,
  issueActions,
}: CreateFromSourceProps) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<Tab | null>(null);
  const [query, setQuery] = useState("");
  const repoRoot = project?.repoRoot ?? null;
  const connected = useBridgeStatus(repoRoot) === "connected";
  const catalogKey = project
    ? JSON.stringify([project.repoRoot, project.originUrl])
    : null;
  const localKey = project
    ? JSON.stringify([project.repoRoot, project.repoSlug])
    : null;
  const catalogRead = useRecoveringRead(
    createBranchCatalogCache,
    catalogKey,
    readCatalog,
    { enabled: active, maxAgeMs: GIT_READ_MAX_AGE_MS, connected },
  );
  const remoteRead = useRecoveringRead(
    createRemoteCatalogCache,
    catalogKey,
    (key) => readCatalog(key, true),
    { enabled: active && (open || !!branchRequest), maxAgeMs: GITHUB_READ_MAX_AGE_MS, connected },
  );
  const branchesRead = useRecoveringRead(
    createLocalBranchesCache,
    localKey,
    readLocalBranches,
    { enabled: active, maxAgeMs: GIT_READ_MAX_AGE_MS, connected },
  );
  // Network refresh never hides the fast local-ref snapshot. A later settings
  // or Git invalidation may publish a newer fast snapshot, which wins in turn.
  const catalog =
    remoteRead.data && remoteRead.updatedAt > catalogRead.updatedAt
      ? remoteRead.data
      : catalogRead.data;
  const branches = branchesRead.data ?? NO_BRANCHES;
  const remote = catalog?.remotes.find(
    (r) => r.name === catalog.effectiveRemote,
  );
  const defaultBase = useMemo(
    () => defaultDispatcherBase(catalog, branches, repoRoot ?? ""),
    [catalog, branches, repoRoot],
  );
  const selected = value ?? defaultBase;
  const originUrl = remote?.isGitHub ? repositoryRemoteUrl(remote) : null;
  const offGithub = remote ? "This repository's remote isn't on GitHub" : "This repository isn't on GitHub";
  const requestedTab =
    tab ??
    (selected?.kind === "pr"
      ? "prs"
      : selected?.source === "local"
        ? "local"
        : remote
          ? "remote"
          : "local");
  // A chosen source opens its own tab; otherwise the tab used last.
  const openTab = () => (value ? null : rememberedCreateSourceTab("local"));
  const activeTab: Tab =
    (requestedTab === "remote" && !remote) ||
    ((requestedTab === "prs" || requestedTab === "issues") && !originUrl)
      ? "local"
      : requestedTab;
  const prsRead = useRecoveringRead(
    openPrsCache,
    originUrl,
    (key) =>
      ghPrList({ originUrl: key, state: "open" }).catch((error: unknown) => {
        throw sourceReadError(error);
      }),
    {
      enabled: active && open && activeTab === "prs",
      maxAgeMs: GITHUB_READ_MAX_AGE_MS,
      connected,
    },
  );

  const issues = useCreateIssues({
    readKey: originUrl,
    reads: LOCAL_ISSUES,
    actions: issueActions,
    query,
    shown: active && open && activeTab === "issues",
    connected,
    close: () => setOpen(false),
  });

  useEffect(() => {
    if (!active || disabled) setOpen(false);
  }, [active, disabled]);

  const selectedPr = value?.localPullRequest;
  const refreshedPr =
    selectedPr && selectedPr.remote === remote?.name
      ? prsRead.data?.find(
          (pr) => pr.number === selectedPr.number && pr.url === value?.prUrl,
        )
      : undefined;
  useEffect(() => {
    if (!active || !value || !selectedPr || !refreshedPr) return;
    const source = localPullRequestSource(refreshedPr, selectedPr.remote);
    if (
      source.headSha === selectedPr.headSha &&
      source.targetBranch === selectedPr.targetBranch &&
      source.headBranch === selectedPr.headBranch &&
      source.headRepository === selectedPr.headRepository
    ) return;
    onChange({ ...value, localPullRequest: source });
  }, [active, onChange, refreshedPr, selectedPr, value]);

  const warm = () => {
    if (!active || !connected || disabled || !catalogKey || !localKey) return;
    void createBranchCatalogCache
      .load(catalogKey, () => readCatalog(catalogKey), {
        maxAgeMs: GIT_READ_MAX_AGE_MS,
      })
      .catch(() => {});
    void createRemoteCatalogCache
      .load(catalogKey, () => readCatalog(catalogKey, true), {
        maxAgeMs: GITHUB_READ_MAX_AGE_MS,
      })
      .catch(() => {});
    void createLocalBranchesCache
      .load(localKey, () => readLocalBranches(localKey), {
        maxAgeMs: GIT_READ_MAX_AGE_MS,
      })
      .catch(() => {});
    if (originUrl && openTab() === "issues") warmIssues(originUrl, LOCAL_ISSUES);
  };
  // A requested open behaves like the user clicking the trigger: reset the
  // search and tab, warm the same reads, then open. Keyed by request id only;
  // the caller clears the id once handled so a remount never reopens it.
  useEffect(() => {
    if (openRequestId == null) return;
    onOpenRequestHandled?.();
    if (!active || disabled || !project) return;
    setQuery("");
    setTab(openTab());
    warm();
    setOpen(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openRequestId]);

  // The default needs the catalog, so a linked default branch still means
  // "start fresh" rather than continuing it.
  const fetched = remoteRead.data !== undefined || !!remoteRead.error;
  const localKnown = branchesRead.data !== undefined || !!branchesRead.error;
  const catalogKnown = catalog !== undefined || !!catalogRead.error;
  useEffect(() => {
    if (!branchRequest || !active || !catalogKnown) return;
    const base = linkedBranchBase(branchRequest.branch, {
      catalogs: [catalogRead.data, remoteRead.data],
      fetched,
      localBranches: branchesRead.data,
      localKnown,
    });
    if (base === "wait") return;
    onBranchRequestHandled?.(branchRequest.id);
    if (base) onChange(base.kind === "branch" && base.branch === defaultBase?.branch ? null : base);
    else toast.info(`Couldn't find the branch ${branchRequest.branch}. Create starts from the default branch.`);
  }, [active, branchRequest, branchesRead.data, catalogKnown, catalogRead.data, defaultBase, fetched, localKnown, onBranchRequestHandled, onChange, remoteRead.data]);

  const pick = (base: DispatcherBase) => {
    // Selecting the default restores the engine's fresh-default behavior.
    onChange(
      base.kind === "branch" && base.branch === defaultBase?.branch
        ? null
        : base,
    );
    setOpen(false);
  };
  const q = query.trim().toLowerCase();
  const localRows = searchBranches(branches, query);
  const remoteRows =
    catalog?.branchSource === "remote"
      ? searchBranches(catalog.branches, query)
      : [];
  const prs = searchPullRequests(prsRead.data ?? NO_PRS, query);
  const refreshing = branchesRead.refreshing || remoteRead.refreshing || prsRead.refreshing || issues.refreshing;
  const refresh = () => {
    branchesRead.refresh();
    catalogRead.refresh();
    remoteRead.refresh();
    if (activeTab === "prs") prsRead.refresh();
    if (activeTab === "issues") issues.refresh();
  };
  const sourceName =
    selected?.kind === "pr"
      ? "pull request"
      : selected?.source === "github"
        ? "GitHub branch"
        : selected?.source === "remote"
          ? "remote branch"
          : "local branch";

  return (
    <Popover
      open={active && !disabled && open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          setQuery("");
          setTab(openTab());
        }
      }}
    >
      <Tooltip
        label={
          selected
            ? `Create from ${sourceName}: ${selected.label}`
            : "Create from source"
        }
       
        disabled={open}
      >
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            disabled={!project || disabled}
            data-create-source-trigger=""
            onPointerEnter={warm}
            onPointerMove={(event) => {
              if (open) event.preventDefault();
            }}
            onFocus={(event) => {
              warm();
              if (open) event.preventDefault();
            }}
            aria-label={
              selected
                ? `Create from ${sourceName}: ${selected.label}`
                : "Create from source"
            }
            className="group/source text-fg2 h-7 min-w-0 gap-1.5 px-2 text-sm font-normal hover:bg-transparent"
          >
            <SourceIcon base={selected} />
            <span className="max-w-[200px] truncate">
              {selected?.label ??
                (catalogRead.loading ? "Loading branches…" : "Choose branch")}
            </span>
            <ChevronDown className="text-fg2 size-3 shrink-0" />
          </Button>
        </PopoverTrigger>
      </Tooltip>
      {value && project && !disabled && <UseDefaultBranch onClick={() => onChange(null)} />}
      <PopoverContent
        align="start"
        sideOffset={6}
        className="flex w-[480px] flex-col overflow-hidden p-0"
        aria-label="Create from source"
        onCloseAutoFocus={issues.onCloseAutoFocus}
        onKeyDown={(event) => {
          if (event.key === "Escape" && !event.defaultPrevented) {
            event.preventDefault();
            setOpen(false);
          }
        }}
      >
        <div className="border-border1 flex shrink-0 items-center gap-2 border-b px-3 py-2">
          <Search className="text-fg2 size-3.5 shrink-0" aria-hidden="true" />
          <input
            type="search"
            aria-label="Search sources"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={activeTab === "issues" ? "Search by title or number" : "Search by name"}
            className="text-fg1 placeholder:text-fg3 min-w-0 flex-1 bg-transparent text-xs outline-none"
            spellCheck={false}
          />
          {project && (
            <span className="text-fg2 inline-flex min-w-0 items-center gap-1.5 text-xs">
              <RepositoryIcon
                project={project}
                className="size-4 shrink-0 rounded-sm"
              />
              <span className="max-w-[100px] truncate">{project.name}</span>
            </span>
          )}
          <Tooltip label="Refresh sources">
            <IconButton
              type="button"
              size="standard"
              label="Refresh sources"
              onClick={refresh}
              disabled={refreshing}
            >
              <RefreshCw className="size-3.5" />
            </IconButton>
          </Tooltip>
        </div>
        <Tabs
          value={activeTab}
          onValueChange={(next) => {
            if (!originUrl && (next === "prs" || next === "issues")) return;
            setTab(next as Tab);
            rememberCreateSourceTab("local", next as Tab);
          }}
          className="flex min-h-0 flex-col"
        >
          <TabsList
            aria-label="Source type"
            className="border-border1 h-auto w-full shrink-0 flex-wrap justify-start gap-0 rounded-none border-b bg-transparent p-1"
          >
            <TabsTrigger
              value="local"
              aria-label="Local branches"
              variant="chrome"
              className="gap-1.5"
            >
              <Laptop className="size-3.5" aria-hidden="true" />
              Branches
            </TabsTrigger>
            {remote && (
              <TabsTrigger
                value="remote"
                aria-label={
                  remote.isGitHub ? "GitHub branches" : "Remote branches"
                }
                variant="chrome"
                className="gap-1.5"
              >
                {remote.isGitHub ? (
                  <GithubIcon className="size-3.5" aria-hidden="true" />
                ) : (
                  <GitBranch className="size-3.5" aria-hidden="true" />
                )}
                Branches
              </TabsTrigger>
            )}
            {([["prs", "Pull requests"], ["issues", "Issues"]] as const).map(([value, label]) => (
              // It stays in reach of the keyboard, so the reason does too.
              <Tooltip key={value} label={offGithub} disabled={!catalog || !!originUrl}>
                <span className="inline-flex">
                  <TabsTrigger value={value} variant="chrome" aria-disabled={!originUrl || undefined}
                    aria-description={catalog && !originUrl ? offGithub : undefined}>
                    {label}
                  </TabsTrigger>
                </span>
              </Tooltip>
            ))}
          </TabsList>
          <div className="flex min-h-0 flex-col">
            <TabsContent value="local" className="m-0 min-h-0 max-h-[300px] flex-col data-[state=active]:flex">
              <ReadState
                loading={branchesRead.loading}
                error={!branchesRead.data ? branchesRead.error : null}
                onRetry={branchesRead.refresh}
              >
                <BaseList
                  key={JSON.stringify([localKey, q])}
                  virtualizeBranches
                  rows={localRows.map((b) => {
                    const base = branchBase(b.name);
                    return {
                      base,
                      selected:
                        selected?.branch === base.branch &&
                        selected.kind === "branch",
                      secondary:
                        base.branch === defaultBase?.branch
                          ? "Default"
                          : undefined,
                      onClick: () => pick(base),
                    };
                  })}
                  emptyLabel={
                    q
                      ? "No local branches match your search."
                      : "No local branches yet."
                  }
                />
              </ReadState>
            </TabsContent>
            <TabsContent value="remote" className="m-0 min-h-0 max-h-[300px] flex-col data-[state=active]:flex">
              <ReadState
                loading={!catalog && catalogRead.loading}
                error={!catalog ? catalogRead.error : null}
                onRetry={refresh}
              >
                <BaseList
                  key={JSON.stringify([catalogKey, remote?.name, q])}
                  virtualizeBranches
                  rows={remoteRows.map((b) => {
                    const base = branchBase(b.name, remote);
                    return {
                      base,
                      selected:
                        selected?.branch === base.branch &&
                        selected.kind === "branch",
                      secondary:
                        base.branch === defaultBase?.branch
                          ? "Default"
                          : remote?.name,
                      onClick: () => pick(base),
                    };
                  })}
                  emptyLabel={
                    q
                      ? "No remote branches match your search."
                      : remoteRead.loading
                        ? "Fetching remote branches…"
                        : "No remote branches available. Refresh to fetch branches."
                  }
                />
              </ReadState>
            </TabsContent>
            <TabsContent value="prs" className="m-0 min-h-0 max-h-[300px] overflow-y-auto overscroll-contain">
              <ReadState
                loading={prsRead.loading}
                error={!prsRead.data ? prsRead.error : null}
                onRetry={prsRead.refresh}
              >
                <BaseList
                  rows={remote ? prs.map((p) => {
                    const base: DispatcherBase = {
                      kind: "pr",
                      branch: `refs/pull/${p.number}/head`,
                      label: `#${p.number} · ${p.title}`,
                      source: "github",
                      prNumber: p.number,
                      prUrl: p.url,
                      localPullRequest: localPullRequestSource(p, remote.name),
                    };
                    return {
                      base,
                      selected: selected?.prNumber === p.number,
                      secondary: p.headBranch,
                      onClick: () => pick(base),
                    };
                  }) : []}
                  emptyLabel={
                    q
                      ? "No pull requests match your search."
                      : "No open pull requests on this repo."
                  }
                />
              </ReadState>
            </TabsContent>
            <TabsContent value="issues" className="m-0 min-h-0 max-h-[300px] overflow-y-auto overscroll-contain">
              <IssueList issues={issues} />
            </TabsContent>
          </div>
        </Tabs>
      </PopoverContent>
    </Popover>
  );
}

/** Beside a chosen source: back to the repository's default branch. */
export function UseDefaultBranch({ onClick }: { onClick: () => void }) {
  return (
    <Tooltip label="Use default branch">
      <IconButton type="button" size="inline" label="Use default branch" data-create-source-clear="" className="-ml-1" onClick={onClick}>
        <X aria-hidden="true" />
      </IconButton>
    </Tooltip>
  );
}

interface IssueBase {
  kind: "issue";
  number: number;
  label: string;
}
const rowKey = (base: DispatcherBase | IssueBase) =>
  base.kind === "issue" ? `issue:${base.number}` : `${base.kind}:${base.prNumber ?? base.branch}`;

export function SourceIcon({ base }: { base: DispatcherBase | IssueBase | null }) {
  const Icon =
    base?.kind === "issue"
      ? CircleDot
    : base?.kind === "pr"
      ? GitPullRequest
      : base?.source === "github"
        ? GithubIcon
        : base?.source === "remote"
          ? GitBranch
          : Laptop;
  return (
    <Icon
      className="text-fg2 group-hover/source:text-fg1 size-3.5 shrink-0"
      aria-hidden="true"
    />
  );
}
export function ReadState({
  loading,
  error,
  onRetry,
  action,
  children,
}: {
  loading: boolean;
  error: Error | null;
  onRetry: () => void;
  /** Where the reason of the error can be changed. */
  action?: { label: string; onClick: () => void };
  children: React.ReactNode;
}) {
  if (loading)
    return (
      <div className="text-fg2 px-3 py-6 text-xs" role="status">
        Loading sources…
      </div>
    );
  if (error)
    return (
      <div className="flex flex-col items-start gap-2 px-3 py-4 text-xs">
        <span role="alert" className="text-red-text">
          {error.message}
        </span>
        <div className="flex gap-1">
          <Button type="button" variant="ghost" onClick={onRetry}>
            Try again
          </Button>
          {action && (
            <Button type="button" variant="ghost" onClick={action.onClick}>
              {action.label}
            </Button>
          )}
        </div>
      </div>
    );
  return children;
}
export function BaseList({
  rows,
  emptyLabel,
  virtualizeBranches = false,
}: {
  rows: {
    base: DispatcherBase | IssueBase;
    secondary?: string;
    /** Left out where a row can't be the chosen one. */
    selected?: boolean;
    /** It is being read. */
    busy?: boolean;
    onClick: () => void;
  }[];
  emptyLabel: string;
  virtualizeBranches?: boolean;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const pendingFocus = useRef<number | null>(null);
  const [focusedIndex, setFocusedIndex] = useState<number | null>(null);
  const virtualized = virtualizeBranches && rows.length > BRANCH_VIEWPORT_ROWS;
  const getItemKey = useCallback((index: number) => rowKey(rows[index].base), [rows]);
  const rangeExtractor = useCallback((range: Parameters<typeof defaultRangeExtractor>[0]) => {
    const indices = defaultRangeExtractor(range);
    // Keep the active button mounted when pointer scrolling leaves it behind.
    if (focusedIndex === null || focusedIndex >= rows.length || indices.includes(focusedIndex)) return indices;
    return [...indices, focusedIndex].sort((a, b) => a - b);
  }, [focusedIndex, rows.length]);
  const virtualizer = useVirtualizer({
    count: rows.length,
    enabled: virtualized,
    getScrollElement: () => viewport.current,
    getItemKey,
    estimateSize: () => BRANCH_ROW_HEIGHT,
    overscan: 3,
    rangeExtractor,
  });
  const virtualRows = virtualizer.getVirtualItems();
  const spinner = useDelayedPending(rows.some(row => row.busy));

  useLayoutEffect(() => {
    const index = pendingFocus.current;
    if (index === null) return;
    const button = viewport.current?.querySelector<HTMLButtonElement>(`[data-source-row="${index}"]`);
    if (!button) return;
    pendingFocus.current = null;
    virtualizer.scrollToIndex(index, { align: "auto" });
    button.focus({ preventScroll: true });
  }, [virtualRows, virtualizer]);

  if (!rows.length)
    return (
      <div className="text-fg2 px-3 py-6 text-xs" role="status">
        {emptyLabel}
      </div>
    );
  const renderRow = (index: number, top?: number) => {
    const { base, secondary, selected, busy, onClick } = rows[index];
    return (
      <Button
        key={rowKey(base)}
        type="button"
        variant="ghost"
        onClick={onClick}
        data-source-row={index}
        onFocus={virtualized ? () => setFocusedIndex(index) : undefined}
        aria-pressed={busy || selected}
        aria-busy={busy || undefined}
        title={base.label}
        className={cn(
          "h-8 w-full min-w-0 justify-start gap-2 px-2 font-normal",
          top !== undefined && "absolute inset-x-0",
        )}
        style={top === undefined ? undefined : { top }}
      >
        {busy && spinner ? <ZerosSpinner size={14} className="shrink-0" /> : <SourceIcon base={base} />}
        <span className="min-w-0 flex-1 truncate text-left">
          {base.label}
        </span>
        {secondary && (
          <span className="text-fg3 max-w-[130px] truncate text-xs">
            {secondary}
          </span>
        )}
        {selected && <Check className="text-fg2 size-3.5 shrink-0" />}
      </Button>
    );
  };

  return (
    <div
      ref={viewport}
      className={virtualizeBranches ? "min-h-0 overflow-y-auto overscroll-contain" : undefined}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocusedIndex(null);
      }}
      onKeyDown={(event) => {
        const row = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-source-row]");
        if (!row) return;
        const index = Number(row.dataset.sourceRow);
        const last = rows.length - 1;
        let next: number;
        switch (event.key) {
          case "Home":
            next = 0;
            break;
          case "End":
            next = last;
            break;
          case "ArrowUp":
            next = index === 0 ? last : index - 1;
            break;
          case "ArrowDown":
            next = index === last ? 0 : index + 1;
            break;
          case "Tab":
            if (!virtualized) return;
            next = index + (event.shiftKey ? -1 : 1);
            if (next < 0 || next > last) return;
            break;
          default: return;
        }
        event.preventDefault();
        if (next === index) return;
        const button = event.currentTarget.querySelector<HTMLButtonElement>(`[data-source-row="${next}"]`);
        if (button) {
          button.focus();
        } else {
          pendingFocus.current = next;
          setFocusedIndex(next);
        }
      }}
    >
      <div className="flex flex-col p-1">
        {virtualized ? (
          <div className="relative" style={{ height: virtualizer.getTotalSize() }}>
            {virtualRows.map(({ index, start }) => renderRow(index, start))}
          </div>
        ) : rows.map((_, index) => renderRow(index))}
      </div>
    </div>
  );
}

export function IssueList({ issues }: { issues: ReturnType<typeof useCreateIssues> }) {
  return (
    <ReadState loading={issues.loading} error={issues.error} onRetry={issues.refresh} action={issues.settingsAction}>
      {issues.stale && <p role="status" className="text-fg3 px-3 py-2 text-xs">{issues.stale.message}</p>}
      <BaseList
        rows={issues.rows.map((row) => ({
          base: { kind: "issue", number: row.number, label: `#${row.number} · ${row.title}` },
          secondary: relativeAge(row.createdAt, Date.now()) ?? undefined,
          busy: issues.reading === row.number,
          onClick: () => void issues.pick(row.number),
        }))}
        emptyLabel={issues.emptyLabel}
      />
      {issues.more && <p role="note" className="text-fg3 px-3 pb-2 text-xs">These are the newest {issues.rows.length}. Search to find older ones.</p>}
    </ReadState>
  );
}

/** Create's "Merge into" for a Local repository: the branches of its listed
 * remote, where a pull request merges. A repository without one has no choice. */
export function LocalCreateTarget({ project, source, value, onChange, active, disabled }: {
  project: Project;
  source: DispatcherBase | null;
  value: string | null;
  /** The branch and its remote-tracking ref, which a fresh branch starts from. */
  onChange(target: { branch: string; ref: string } | null): void;
  active: boolean;
  disabled: boolean;
}) {
  const [wanted, setWanted] = useState<string>();
  const connected = useBridgeStatus(project.repoRoot) === "connected";
  const catalogKey = JSON.stringify([project.repoRoot, project.originUrl]);
  const catalogRead = useRecoveringRead(createBranchCatalogCache, catalogKey, readCatalog,
    { enabled: active, maxAgeMs: GIT_READ_MAX_AGE_MS, connected });
  const remoteRead = useRecoveringRead(createRemoteCatalogCache, catalogKey, (key) => readCatalog(key, true),
    { enabled: active && wanted === catalogKey, maxAgeMs: GITHUB_READ_MAX_AGE_MS, connected });
  const catalog = remoteRead.data && remoteRead.updatedAt > catalogRead.updatedAt ? remoteRead.data : catalogRead.data;
  const remote = catalog?.remotes.find((r) => r.name === catalog.listedRemote);
  const names = useMemo(
    () => catalog?.branchSource === "remote" ? catalog.branches.map((branch) => branch.name) : [],
    [catalog],
  );
  if (catalog && (catalog.branchSource !== "remote" || !remote)) return null;
  return (
    <CreateTargetPicker onIntent={() => setWanted(catalogKey)} branches={names} fallback={source?.localPullRequest?.targetBranch ?? catalog?.effectiveBase ?? null}
      value={value} loading={!catalog && catalogRead.loading} active={active} disabled={disabled || !catalog}
      onChange={(branch) => onChange(branch && remote ? { branch, ref: branchBase(branch, remote).branch } : null)} />
  );
}
