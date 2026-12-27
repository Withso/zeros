import { useEffect, useState } from "react";
import { IconButton } from "@/renderer/shared/ui/primitives/icon-button";
import { ChevronDown, RefreshCw, Search } from "lucide-react";
import type { CloudComputerRepository } from "../../features/settings/cloud-computer-v2-create-gate";
import { Button, GithubIcon } from "../../shared/ui";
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
import { readCloudSourceBranches, readCloudSourcePrs, type CloudSourceBranch, type CloudSourcePr } from "../../platform/cloud-source-direct";
import { readCloudIssue, readCloudIssues, type IssueReads } from "../../platform/github-issues";
import {
  computerBranchesCache,
  computerPrsCache,
  GITHUB_READ_MAX_AGE_MS,
} from "../../state/read-caches";
import { useRecoveringRead } from "../../state/use-recovering-read";
import { BaseList, IssueList, ReadState, SourceIcon, UseDefaultBranch } from "./create-from-source";
import { rememberCreateSourceTab, rememberedCreateSourceTab } from "./create-source-tab";
import { searchBranches, searchPullRequests, type DispatcherBase } from "./dispatcher-source";
import { CreateTargetPicker } from "./create-target-picker";
import { useCreateIssues, warmIssues, type IssueActions } from "./use-create-issues";
import { isCloudV2BaseBranch } from "../../platform/cloud-v2";

export function computerSourceReadKey(
  owner: string,
  repository: CloudComputerRepository,
): string {
  return JSON.stringify([
    ...(JSON.parse(owner) as [string, string]),
    repository.id,
    repository.owner,
    repository.name,
  ]);
}
/** The organization and repository a read key names. A project key nests its `[user, organization]` owner. */
function sourceForKey(key: string) {
  const [first, second, , owner, repo] = JSON.parse(key) as string[];
  const organizationId = second === "project" ? (JSON.parse(first!) as string[])[1]! : second!;
  return { organizationId, repository: `${owner}/${repo}` };
}
function readError(error: unknown) {
  return error instanceof Error ? error : new Error(String(error));
}
// Cloud sources are read as the organization's cloud GitHub connection, never with this Mac's Local GitHub method.
export function readComputerBranches(key: string) {
  const { organizationId, repository } = sourceForKey(key);
  return readCloudSourceBranches(organizationId, repository).catch((error: unknown) => {
    throw readError(error);
  });
}
export function readComputerPrs(key: string) {
  const { organizationId, repository } = sourceForKey(key);
  return readCloudSourcePrs(organizationId, repository).catch((error: unknown) => {
    throw readError(error);
  });
}
/** How a place reads its lists by its key. Without `pulls`, a workspace there can't go on with a pull request. */
export interface SourceReads {
  branches(key: string): Promise<CloudSourceBranch[]>;
  pulls?(key: string): Promise<CloudSourcePr[]>;
  issues?: IssueReads;
}
const CLOUD_READS: SourceReads = {
  branches: readComputerBranches, pulls: readComputerPrs,
  issues: {
    list: (key, search) => { const { organizationId, repository } = sourceForKey(key); return readCloudIssues(organizationId, repository, search); },
    read: (key, number) => { const { organizationId, repository } = sourceForKey(key); return readCloudIssue(organizationId, repository, number); },
  },
};
export function warmComputerSources(key: string, reads: SourceReads = CLOUD_READS): void {
  void computerBranchesCache
    .load(key, () => reads.branches(key), {
      maxAgeMs: GITHUB_READ_MAX_AGE_MS,
    })
    .catch(() => {});
  if (reads.pulls) void computerPrsCache
    .load(key, () => reads.pulls!(key), { maxAgeMs: GITHUB_READ_MAX_AGE_MS })
    .catch(() => {});
}
/** `source` "remote": as another computer itself knows it, which is all of a repository without GitHub. */
export function computerBranchBase(name: string, source: "github" | "remote" = "github"): DispatcherBase {
  return {
    kind: "branch",
    branch: `refs/heads/${name}`,
    label: name,
    source,
  };
}
/** The worker checks out origin/<head branch> of the installed repository,
 * so only that repository's own pull requests are valid
 * sources. Fork pull requests come later; an unknown head repository is refused. */
export function computerPrSupported(
  row: { headRepository?: string | null },
  repository: { owner: string; name: string },
): boolean {
  return typeof row.headRepository === "string" &&
    row.headRepository.toLowerCase() === `${repository.owner}/${repository.name}`.toLowerCase();
}

/** A cloud workspace continues the pull request's head branch and targets its base branch. */
export function computerPrBase(row: { number: number; title: string; url: string; headBranch: string; baseBranch: string }): DispatcherBase {
  return {
    kind: "pr",
    branch: `refs/heads/${row.headBranch}`,
    label: `#${row.number} · ${row.title}`,
    source: "github",
    prNumber: row.number,
    prUrl: row.url,
    targetBranch: row.baseBranch,
  };
}
const EMPTY_BRANCHES: CloudSourceBranch[] = [];
const NO_PRS = async (): Promise<CloudSourcePr[]> => [];
const NO_BRANCHES = async (): Promise<CloudSourceBranch[]> => EMPTY_BRANCHES;
const sourceWords = (base: DispatcherBase) =>
  `Create from ${base.kind === "pr" ? "pull request" : base.source === "local" ? "local branch" : base.source === "remote" ? "branch" : "GitHub branch"}: ${base.label}`;
export function computerBranchRows(
  rows: CloudSourceBranch[],
  defaultBranch: string | null,
): CloudSourceBranch[] {
  return defaultBranch && !rows.some((row) => row.name === defaultBranch)
    ? [{ name: defaultBranch, isDefault: true }, ...rows.slice(0, 99)]
    : rows;
}

/** Where a workspace in Cloud or on another computer begins. */
export function CloudComputerSourcePicker({
  readKey,
  reads = CLOUD_READS,
  source = "github",
  placement = "cloud",
  own,
  off,
  waiting = false,
  repository,
  defaultBranch,
  value,
  onChange,
  active,
  disabled,
  openRequestId = null,
  onOpenRequestHandled,
  issueActions,
}: {
  readKey: string | null;
  /** Left out: Cloud's own. */
  reads?: SourceReads;
  /** Whose branches they are: GitHub's, or what a computer has of them. */
  source?: "github" | "remote";
  placement?: "cloud" | "computer";
  /** Beside GitHub's: the branches that the computer itself has, as This Mac's are beside GitHub's. */
  own?: { readKey: string; read(key: string): Promise<CloudSourceBranch[]>; label: string };
  /** Why there is nothing to choose from here now. */
  off?: string;
  /** Nobody knows yet what to read here. */
  waiting?: boolean;
  repository: CloudComputerRepository | { owner: string; name: string } | null;
  defaultBranch: string | null;
  value: DispatcherBase | null;
  onChange: (base: DispatcherBase | null) => void;
  active: boolean;
  disabled: boolean;
  /** One-shot request to open the picker ("Create from…" or ⇧⌘N). Each new
   *  id opens it once; the caller clears it via onOpenRequestHandled. */
  openRequestId?: number | null;
  onOpenRequestHandled?: () => void;
  /** Left out: the message there takes no files, so no issues either. */
  issueActions?: IssueActions;
}) {
  const [open, setOpen] = useState(false);
  const [chosenTab, setTab] = useState("branches"), tab = (chosenTab === "prs" ? reads.pulls : chosenTab === "issues" ? reads.issues && issueActions : chosenTab === "own" ? own : null) ? chosenTab : "branches";
  // A chosen source opens its own tab; otherwise the tab used last.
  const openTab = () => value ? (value.kind === "pr" ? "prs" : own && value.source === "remote" ? "own" : "branches") : rememberedCreateSourceTab(placement) ?? "branches";
  const [query, setQuery] = useState("");
  const branches = useRecoveringRead(
    computerBranchesCache,
    readKey,
    reads.branches,
    { enabled: active, maxAgeMs: GITHUB_READ_MAX_AGE_MS },
  );
  const prs = useRecoveringRead(computerPrsCache, readKey, reads.pulls ?? NO_PRS, {
    enabled: active && open && tab === "prs",
    maxAgeMs: GITHUB_READ_MAX_AGE_MS,
  });
  const ownBranches = useRecoveringRead(computerBranchesCache, own?.readKey ?? null, own?.read ?? NO_BRANCHES, {
    enabled: active && open && tab === "own",
    maxAgeMs: GITHUB_READ_MAX_AGE_MS,
  });
  const issues = useCreateIssues({ readKey, reads: reads.issues, actions: issueActions, query, shown: active && open && tab === "issues", close: () => setOpen(false) });
  const usable = active && !disabled && !off;
  useEffect(() => {
    if (!usable) setOpen(false);
  }, [usable]);
  const base = (name: string) => computerBranchBase(name, source);
  const selected = value ?? (defaultBranch ? base(defaultBranch) : null);
  const warm = () => {
    if (!active || disabled || !readKey) return;
    warmComputerSources(readKey, reads);
    if (reads.issues && issueActions && openTab() === "issues") warmIssues(readKey, reads.issues);
  };
  // A requested open behaves like clicking the trigger. Keyed by request id
  // only; the caller clears the id once handled so a remount never reopens it.
  useEffect(() => {
    if (openRequestId == null) return;
    onOpenRequestHandled?.();
    if (!usable || !repository) return;
    setQuery("");
    setTab(openTab());
    warm();
    setOpen(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openRequestId]);
  const q = query.trim().toLowerCase();
  const branchRows = searchBranches(computerBranchRows(
    branches.data ?? EMPTY_BRANCHES,
    defaultBranch,
  ), query);
  const supportedPrs = repository
    ? (prs.data ?? []).filter((row) => computerPrSupported(row, repository))
    : [];
  const hiddenForkPrs = (prs.data?.length ?? 0) - supportedPrs.length;
  const prRows = searchPullRequests(supportedPrs, query);
  const pick = (next: DispatcherBase) => {
    onChange(
      next.kind === "branch" && next.source === source && next.label === defaultBranch ? null : next,
    );
    setOpen(false);
  };
  const trigger = selected ? sourceWords(selected) : "Create from source";
  return (
    <Popover
      open={usable && open}
      onOpenChange={(next) => {
        if (off) return;
        setOpen(next);
        if (next) {
          setQuery("");
          setTab(openTab());
        }
      }}
    >
      <Tooltip label={off ?? trigger} disabled={open}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            data-create-source-trigger=""
            disabled={!repository || disabled}
            aria-disabled={off ? true : undefined}
            aria-label={trigger}
            onPointerEnter={warm}
            onFocus={warm}
            className="group/source text-fg2 h-7 min-w-0 gap-1.5 px-2 text-sm font-normal hover:bg-transparent"
          >
            <SourceIcon base={selected ?? base("")} />
            <span className="max-w-[200px] truncate">
              {selected?.label ?? (source === "github" ? "Choose branch" : "Default branch")}
            </span>
            <ChevronDown className="text-fg2 size-3 shrink-0" />
          </Button>
        </PopoverTrigger>
      </Tooltip>
      {value && repository && !disabled && <UseDefaultBranch onClick={() => onChange(null)} />}
      <PopoverContent
        align="start"
        sideOffset={6}
        className="flex w-[480px] flex-col overflow-hidden p-0"
        aria-label="Create from source"
        onCloseAutoFocus={issues.onCloseAutoFocus}
      >
        <div className="border-border1 flex shrink-0 items-center gap-2 border-b px-3 py-2">
          <Search className="text-fg2 size-3.5 shrink-0" aria-hidden="true" />
          <input
            type="search"
            aria-label="Search sources"
            placeholder={tab === "issues" ? "Search by title or number" : "Search by name"}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            spellCheck={false}
            className="text-fg1 placeholder:text-fg3 min-w-0 flex-1 bg-transparent text-xs outline-none"
          />
          <span className="text-fg2 inline-flex min-w-0 items-center gap-1.5 text-xs">
            {source === "github" && <GithubIcon className="size-3.5 shrink-0" aria-hidden="true" />}
            <span className="max-w-[100px] truncate">{repository?.name}</span>
          </span>
          <Tooltip label="Refresh sources">
            <IconButton
              type="button"
              size="standard"
              label="Refresh sources"
              disabled={branches.refreshing || prs.refreshing || ownBranches.refreshing || issues.refreshing}
              onClick={() => {
                if (tab === "own") return ownBranches.refresh();
                branches.refresh();
                if (tab === "prs") prs.refresh();
                if (tab === "issues") issues.refresh();
              }}
            >
              <RefreshCw className="size-3.5" />
            </IconButton>
          </Tooltip>
        </div>
        <Tabs
          value={tab}
          onValueChange={(next) => {
            setTab(next);
            if (next === "branches" || next === "prs" || next === "issues") rememberCreateSourceTab(placement, next);
            else if (next === "own") rememberCreateSourceTab("computer", next);
          }}
          className="flex min-h-0 flex-col"
        >
          <TabsList
            aria-label="Source type"
            className="border-border1 h-auto w-full shrink-0 flex-wrap justify-start gap-0 rounded-none border-b bg-transparent p-1"
          >
            {own && <TabsTrigger value="own" aria-label={own.label} variant="chrome" className="gap-1.5">
              <SourceIcon base={computerBranchBase("", "remote")} />
              Branches
            </TabsTrigger>}
            <TabsTrigger
              value="branches"
              aria-label={own ? "GitHub branches" : "Branches"}
              variant="chrome"
              className="gap-1.5"
            >
              <SourceIcon base={base("")} />
              Branches
            </TabsTrigger>
            {reads.pulls && <TabsTrigger value="prs" variant="chrome">
              Pull requests
            </TabsTrigger>}
            {reads.issues && issueActions && <TabsTrigger value="issues" variant="chrome">
              Issues
            </TabsTrigger>}
          </TabsList>
          <div className="flex min-h-0 flex-col">
            {own && <TabsContent value="own" className="m-0 min-h-0 max-h-[300px] flex-col data-[state=active]:flex">
              <ReadState loading={ownBranches.loading} error={!ownBranches.data ? ownBranches.error : null} onRetry={ownBranches.refresh}>
                <BaseList
                  key={JSON.stringify([own.readKey, q])}
                  virtualizeBranches
                  rows={searchBranches(ownBranches.data ?? EMPTY_BRANCHES, query).map(row => {
                    const base = computerBranchBase(row.name, "remote");
                    return { base, selected: selected?.source === "remote" && selected.branch === base.branch, onClick: () => pick(base) };
                  })}
                  emptyLabel={`No branches ${q ? "match your search" : "available"}.`}
                />
              </ReadState>
            </TabsContent>}
            <TabsContent value="branches" className="m-0 min-h-0 max-h-[300px] flex-col data-[state=active]:flex">
              {branches.data && branches.error && (
                <p className="text-fg3 px-3 py-2 text-xs" role="status">
                  {branches.error.message}
                </p>
              )}
              <ReadState
                loading={(waiting || branches.loading) && branchRows.length === 0}
                error={!branches.data ? branches.error : null}
                onRetry={branches.refresh}
              >
                <BaseList
                  key={JSON.stringify([readKey, q])}
                  virtualizeBranches
                  rows={branchRows.map((row) => ({
                    base: base(row.name),
                    selected:
                      selected?.kind === "branch" && selected.source === source &&
                      selected.branch === `refs/heads/${row.name}`,
                    secondary:
                      row.name === defaultBranch ? "Default" : undefined,
                    onClick: () => pick(base(row.name)),
                  }))}
                  emptyLabel={
                    `No ${source === "github" ? "remote branches" : "branches"} ${q ? "match your search" : "available"}.`
                  }
                />
              </ReadState>
            </TabsContent>
            <TabsContent value="prs" className="m-0 min-h-0 max-h-[300px] overflow-y-auto overscroll-contain">
              {prs.data && prs.error && (
                <p className="text-fg3 px-3 py-2 text-xs" role="status">
                  {prs.error.message}
                </p>
              )}
              <ReadState
                loading={prs.loading}
                error={!prs.data ? prs.error : null}
                onRetry={prs.refresh}
              >
                <BaseList
                  rows={prRows.map((row) => {
                    const base = computerPrBase(row);
                    return {
                      base,
                      selected: selected?.prNumber === row.number,
                      secondary: row.headBranch,
                      onClick: () => pick(base),
                    };
                  })}
                  emptyLabel={
                    q
                      ? "No pull requests match your search."
                      : "No open pull requests on this repo."
                  }
                />
                {hiddenForkPrs > 0 && (
                  <p className="text-fg3 px-3 pb-2 text-xs" role="note">
                    {placement === "cloud" ? "Pull requests from forks aren't supported in cloud workspaces yet." : "Pull requests from forks aren't supported on another computer yet."}
                  </p>
                )}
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

/** Create's "Merge into" for a repository in Cloud or on another computer: its GitHub branches. With no
 * choice a fresh branch targets the branch it starts from; a continued branch
 * targets GitHub's default, a pull request its base. */
export function CloudCreateTarget({ readKey, reads = CLOUD_READS, defaultBranch, source, value, onChange, active, disabled }: {
  readKey: string | null;
  reads?: SourceReads;
  defaultBranch: string | null;
  source: DispatcherBase | null;
  value: string | null;
  onChange(branch: string | null): void;
  active: boolean;
  disabled: boolean;
}) {
  const branches = useRecoveringRead(computerBranchesCache, readKey, reads.branches, { enabled: active, maxAgeMs: GITHUB_READ_MAX_AGE_MS });
  const rows = branches.data ?? EMPTY_BRANCHES;
  const fallback = source?.targetBranch
    ?? (source ? rows.find(row => row.isDefault)?.name ?? defaultBranch : defaultBranch);
  return (
    <CreateTargetPicker branches={rows.map(row => row.name).filter(isCloudV2BaseBranch)} fallback={fallback} value={value} onChange={onChange}
      loading={branches.loading} active={active} disabled={disabled || !readKey}
      onIntent={() => { if (active && !disabled && readKey) warmComputerSources(readKey, reads); }} />
  );
}
