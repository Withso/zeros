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
import { readCloudSourceBranches, readCloudSourcePrs, type CloudSourceBranch } from "../../platform/cloud-source-direct";
import {
  computerBranchesCache,
  computerPrsCache,
  GITHUB_READ_MAX_AGE_MS,
} from "../../state/read-caches";
import { useRecoveringRead } from "../../state/use-recovering-read";
import { BaseList, ReadState, SourceIcon, UseDefaultBranch } from "./create-from-source";
import { rememberCreateSourceTab, rememberedCreateSourceTab } from "./create-source-tab";
import { searchBranches, searchPullRequests, type DispatcherBase } from "./dispatcher-source";
import { CreateTargetPicker } from "./create-target-picker";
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
export function warmComputerSources(key: string): void {
  void computerBranchesCache
    .load(key, () => readComputerBranches(key), {
      maxAgeMs: GITHUB_READ_MAX_AGE_MS,
    })
    .catch(() => {});
  void computerPrsCache
    .load(key, () => readComputerPrs(key), { maxAgeMs: GITHUB_READ_MAX_AGE_MS })
    .catch(() => {});
}
export function computerBranchBase(name: string): DispatcherBase {
  return {
    kind: "branch",
    branch: `refs/heads/${name}`,
    label: name,
    source: "github",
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
const EMPTY_REMOTE_BASE = computerBranchBase("");
export function computerBranchRows(
  rows: CloudSourceBranch[],
  defaultBranch: string | null,
): CloudSourceBranch[] {
  return defaultBranch && !rows.some((row) => row.name === defaultBranch)
    ? [{ name: defaultBranch, isDefault: true }, ...rows.slice(0, 99)]
    : rows;
}

export function CloudComputerSourcePicker({
  readKey,
  repository,
  defaultBranch,
  value,
  onChange,
  active,
  disabled,
  openRequestId = null,
  onOpenRequestHandled,
}: {
  readKey: string | null;
  repository: CloudComputerRepository | null;
  defaultBranch: string | null;
  value: DispatcherBase | null;
  onChange: (base: DispatcherBase | null) => void;
  active: boolean;
  disabled: boolean;
  /** One-shot request to open the picker ("Create from…" or ⇧⌘N). Each new
   *  id opens it once; the caller clears it via onOpenRequestHandled. */
  openRequestId?: number | null;
  onOpenRequestHandled?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState("branches");
  // A chosen source opens its own tab; otherwise the tab used last.
  const openTab = () => value ? (value.kind === "pr" ? "prs" : "branches") : rememberedCreateSourceTab("cloud") ?? "branches";
  const [query, setQuery] = useState("");
  const branches = useRecoveringRead(
    computerBranchesCache,
    readKey,
    readComputerBranches,
    { enabled: active, maxAgeMs: GITHUB_READ_MAX_AGE_MS },
  );
  const prs = useRecoveringRead(computerPrsCache, readKey, readComputerPrs, {
    enabled: active && open && tab === "prs",
    maxAgeMs: GITHUB_READ_MAX_AGE_MS,
  });
  useEffect(() => {
    if (!active || disabled) setOpen(false);
  }, [active, disabled]);
  const selected =
    value ?? (defaultBranch ? computerBranchBase(defaultBranch) : null);
  const warm = () => {
    if (active && !disabled && readKey) warmComputerSources(readKey);
  };
  // A requested open behaves like clicking the trigger. Keyed by request id
  // only; the caller clears the id once handled so a remount never reopens it.
  useEffect(() => {
    if (openRequestId == null) return;
    onOpenRequestHandled?.();
    if (!active || disabled || !repository) return;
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
  const pick = (base: DispatcherBase) => {
    onChange(
      base.kind === "branch" && base.label === defaultBranch ? null : base,
    );
    setOpen(false);
  };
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
            ? `Create from ${selected.kind === "pr" ? "pull request" : selected.source === "local" ? "local branch" : "GitHub branch"}: ${selected.label}`
            : "Create from source"
        }
       
        disabled={open}
      >
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            data-create-source-trigger=""
            disabled={!repository || disabled}
            aria-label={
              selected
                ? `Create from ${selected.kind === "pr" ? "pull request" : selected.source === "local" ? "local branch" : "GitHub branch"}: ${selected.label}`
                : "Create from source"
            }
            onPointerEnter={warm}
            onFocus={warm}
            className="group/source text-fg2 h-7 min-w-0 gap-1.5 px-2 text-sm font-normal hover:bg-transparent"
          >
            <SourceIcon base={selected ?? EMPTY_REMOTE_BASE} />
            <span className="max-w-[200px] truncate">
              {selected?.label ?? "Choose branch"}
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
      >
        <div className="border-border1 flex shrink-0 items-center gap-2 border-b px-3 py-2">
          <Search className="text-fg2 size-3.5 shrink-0" aria-hidden="true" />
          <input
            type="search"
            aria-label="Search sources"
            placeholder="Search by name"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            spellCheck={false}
            className="text-fg1 placeholder:text-fg3 min-w-0 flex-1 bg-transparent text-xs outline-none"
          />
          <span className="text-fg2 inline-flex min-w-0 items-center gap-1.5 text-xs">
            <GithubIcon className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="max-w-[100px] truncate">{repository?.name}</span>
          </span>
          <Tooltip label="Refresh sources">
            <IconButton
              type="button"
              size="standard"
              label="Refresh sources"
              disabled={branches.refreshing || prs.refreshing}
              onClick={() => {
                branches.refresh();
                if (tab === "prs") prs.refresh();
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
            if (next === "branches" || next === "prs") rememberCreateSourceTab("cloud", next);
          }}
          className="flex min-h-0 flex-col"
        >
          <TabsList
            aria-label="Source type"
            className="border-border1 h-auto w-full shrink-0 flex-wrap justify-start gap-0 rounded-none border-b bg-transparent p-1"
          >
            <TabsTrigger
              value="branches"
              aria-label="Branches"
              variant="chrome"
              className="gap-1.5"
            >
              <GithubIcon className="size-3.5" aria-hidden="true" />
              Branches
            </TabsTrigger>
            <TabsTrigger value="prs" variant="chrome">
              Pull requests
            </TabsTrigger>
          </TabsList>
          <div className="flex min-h-0 flex-col">
            <TabsContent value="branches" className="m-0 min-h-0 max-h-[300px] flex-col data-[state=active]:flex">
              {branches.data && branches.error && (
                <p className="text-fg3 px-3 py-2 text-xs" role="status">
                  {branches.error.message}
                </p>
              )}
              <ReadState
                loading={branches.loading && branchRows.length === 0}
                error={!branches.data ? branches.error : null}
                onRetry={branches.refresh}
              >
                <BaseList
                  key={JSON.stringify([readKey, q])}
                  virtualizeBranches
                  rows={branchRows.map((row) => ({
                    base: computerBranchBase(row.name),
                    selected:
                      selected?.kind === "branch" &&
                      selected.branch === `refs/heads/${row.name}`,
                    secondary:
                      row.name === defaultBranch ? "Default" : undefined,
                    onClick: () => pick(computerBranchBase(row.name)),
                  }))}
                  emptyLabel={
                    q
                      ? "No remote branches match your search."
                      : "No remote branches available."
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
                    Pull requests from forks aren't supported in cloud workspaces yet.
                  </p>
                )}
              </ReadState>
            </TabsContent>
          </div>
        </Tabs>
      </PopoverContent>
    </Popover>
  );
}

/** Create's "Merge into" for a cloud repository: its GitHub branches. With no
 * choice a fresh branch targets the branch it starts from; a continued branch
 * targets GitHub's default, a pull request its base. */
export function CloudCreateTarget({ readKey, defaultBranch, source, value, onChange, active, disabled }: {
  readKey: string | null;
  defaultBranch: string | null;
  source: DispatcherBase | null;
  value: string | null;
  onChange(branch: string | null): void;
  active: boolean;
  disabled: boolean;
}) {
  const branches = useRecoveringRead(computerBranchesCache, readKey, readComputerBranches, { enabled: active, maxAgeMs: GITHUB_READ_MAX_AGE_MS });
  const rows = branches.data ?? EMPTY_BRANCHES;
  const fallback = source?.targetBranch
    ?? (source ? rows.find(row => row.isDefault)?.name ?? defaultBranch : defaultBranch);
  return (
    <CreateTargetPicker branches={rows.map(row => row.name).filter(isCloudV2BaseBranch)} fallback={fallback} value={value} onChange={onChange}
      loading={branches.loading} active={active} disabled={disabled || !readKey}
      onIntent={() => { if (active && !disabled && readKey) warmComputerSources(readKey); }} />
  );
}
