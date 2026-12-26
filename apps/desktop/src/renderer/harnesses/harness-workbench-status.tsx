// Real tab frame, availability subscriptions, keyed cache and feature surfaces.
// The transport is in memory; no workspace, provider or native process is used.
import "../../../../../styles/zeros-tokens.css";
import "../../../../../styles/semantic-tokens.css";
import "../../../../../styles/globals.css";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { WorkspaceRuntimeClient } from "../platform/bridge/workspace-runtime-client";
import type { ConnectionStatus } from "../platform/bridge/ws-client";
import type { BridgeMessage } from "../platform/bridge/messages";
import { setActiveBridge } from "../platform/bridge/active-bridge";
import { recordWorkbenchConnectionFailure } from "../state/workbench-availability";
import { cloudWorkspaceKey } from "../platform/bridge/cloud-workspace-key";
import type { CloudWorkspaceDocument } from "../platform/cloud-workspaces";
import {
  acceptCloudWorkspaceDocument,
  getCloudWorkspaceRows,
} from "../state/cloud-workspace-catalog";
import { KeyedAsyncCache } from "../shared/lib/keyed-async-cache";
import { PanelHeader, TooltipProvider } from "../shared/ui/primitives";
import { Toaster } from "../shared/ui/primitives/elements/toast";
import { cn } from "../shared/ui/cn";
import { setPrefs } from "../shared/theme/store";
import {
  WorkbenchTabFrame,
  WorkbenchTabStatusProvider,
  WorkbenchTabToolbar,
  useWorkbenchStatusSource,
} from "../shell/workbench/tab-status";
import {
  TAB_TYPE_META,
  type ReviewSubtab,
  type WorkbenchTab,
  type WorkbenchTabType,
} from "../shell/workbench/tab-model";
import type { PrCommitSummary, Workspace } from "../platform/git";
import { invalidateWorkspacePrRefs } from "../shell/pr/pr-ref-version";
import { workbenchStatusKey } from "../shell/workbench/tab-status-model";
import { FileViewer } from "../shell/workbench/tabs/file-viewer";
import { ChangesScopeMenu } from "../shell/workbench/tabs/changes-scope-menu";
import { DesignWorkbenchSurface } from "../features/design-workspace/design-workbench-surface";
import { ReviewView } from "../shell/workbench/tabs/review-tab";
import { BrowserTab } from "../shell/workbench/tabs/browser-tab";
import {
  ActionsCtx,
  type SessionsCtx,
} from "../features/agent/sessions-context";
import type { ReviewProvider } from "../shell/pr/review-provider";
import { invalidateWorkspaceFileData } from "../shell/workspace-file-data-cache";
import {
  designCheckoutStatusCache,
  designDirectoryTargetCache,
  ghAuthStatusCache,
} from "../state/read-caches";
import { designDirectoryTargetKeyForWorkspace } from "../state/design-directory-target";
import { prefetchReviewLiveData } from "../shell/workbench/tabs/review-data";
import { resetSavedReviewSnapshotsForTesting } from "../shell/workbench/tabs/review-saved-snapshot";

// Each scenario opens a cold Review; a copy saved by an earlier scenario would warm it.
resetSavedReviewSnapshotsForTesting();

const targets = {
  a: {
    organizationId: "11111111-1111-4111-8111-111111111111",
    workspaceId: "22222222-2222-4222-8222-222222222222",
  },
  b: {
    organizationId: "11111111-1111-4111-8111-111111111111",
    workspaceId: "33333333-3333-4333-8333-333333333333",
  },
};
const documents = new Map<string, CloudWorkspaceDocument>();
for (const target of Object.values(targets)) {
  const document: CloudWorkspaceDocument = {
    id: target.workspaceId,
    organizationId: target.organizationId,
    teamId: target.organizationId,
    createdBy: target.organizationId,
    name: "Status fixture",
    placement: "cloud",
    status: "ready",
    version: 1,
    error: null,
    createdAt: "2026-09-26T10:00:00Z",
    updatedAt: "2026-09-26T10:00:00Z",
    deletedAt: null,
    capabilities: {
      canWrite: true,
      canManage: true,
      canStart: true,
      startUnavailableReason: null,
    },
    repository: {
      forge: "github.com",
      owner: "example",
      name: "fixture",
      revision: "refs/heads/main",
    },
    generation: {
      number: 1,
      architecture: "x86_64",
      resources: { cpuMillicores: 2000, memoryMiB: 4096, storageMiB: 20480 },
      observedState: "running",
      lastObservedAt: null,
    },
  };
  documents.set(cloudWorkspaceKey(target), document);
  acceptCloudWorkspaceDocument(document);
}
const reads: { folder: string; op: string }[] = [];
const failures = new Map<string, string>();
/** Engine GitError codes carried by a failure, e.g. a refused GitHub read. */
const failureCodes = new Map<string, string>();
const secondaryFailures = new Map<string, string>();
const nextReadFailures = new Map<string, number>();
const secondaryRetries = new Map<string, number>();
const readCache = new KeyedAsyncCache<string>(32);
let holdReads = false;
const pendingReads: (() => void)[] = [];
const listeners = new Set<() => void>();
let revision = 0;

class FixtureBridge extends WorkspaceRuntimeClient {
  localConnection: ConnectionStatus = new URLSearchParams(location.search).has("cold") ? "disconnected" : "connected";
  localStatusListeners = new Set<(status: ConnectionStatus) => void>();
  override get status() { return this.localConnection; }
  override onStatusChange(callback: (status: ConnectionStatus) => void) {
    this.localStatusListeners.add(callback);
    return () => { this.localStatusListeners.delete(callback); };
  }
  connections = new Map(
    Object.values(targets).map((target) => [
      cloudWorkspaceKey(target),
      (new URLSearchParams(location.search).has("cold")
        ? "disconnected"
        : "connected") as ConnectionStatus,
    ]),
  );
  fixtureStatusListeners = new Map<string, Set<() => void>>();
  reconnects = 0;
  constructor() {
    super({
      open: async () => {
        throw new Error("Fixture admission only");
      },
      workspaces: () => [],
    });
  }
  override statusForWorkspace(folder?: string | null) {
    if (!folder?.startsWith("cloud://")) return this.localConnection;
    return this.connections.get(folder ?? "") ?? "connected";
  }
  override onWorkspaceStatusChange(folder: string, callback: () => void) {
    const subscribers = this.fixtureStatusListeners.get(folder) ?? new Set();
    subscribers.add(callback);
    this.fixtureStatusListeners.set(folder, subscribers);
    callback();
    return () => {
      subscribers.delete(callback);
    };
  }
  connection(folder: string, connection: ConnectionStatus) {
    if (!folder.startsWith("cloud://")) {
      this.localConnection = connection;
      for (const callback of this.localStatusListeners) callback(connection);
      publish();
      return;
    }
    this.connections.set(folder, connection);
    for (const callback of this.fixtureStatusListeners.get(folder) ?? [])
      callback();
    publish();
  }
  override async warmWorkspace(target: typeof targets.a) {
    this.reconnects++;
    this.connection(cloudWorkspaceKey(target), "connected");
  }
  override async request<T extends BridgeMessage = BridgeMessage>(
    message: Partial<BridgeMessage> & { type: string },
  ): Promise<T> {
    const request = message as unknown as {
      op?: string;
      params?: { workspaceId?: string; cwd?: string; path?: string };
    };
    const folder = request.params?.cwd ?? config.folder;
    reads.push({ folder, op: request.op ?? message.type });
    if (holdReads)
      await new Promise<void>((resolve) => pendingReads.push(resolve));
    const remaining = nextReadFailures.get(folder) ?? 0;
    if (request.op === "fixture.read" && remaining > 0) {
      nextReadFailures.set(folder, remaining - 1);
      throw new Error("Fixture read failed");
    }
    const failure = failures.get(folder);
    if (failure) throw new Error(failure);
    let result: unknown = {};
    if (request.op === "fixture.read")
      result = `Confirmed ${TAB_TYPE_META[config.type].label} content`;
    if (request.op === "file.read")
      result = {
        kind: "text",
        bytes: 24,
        path: request.params?.path,
        content: "Confirmed file content\n",
      };
    if (request.op === "git.status")
      result = {
        staged: [],
        unstaged: [],
        untracked: [],
        conflicted: [],
        conflictState: null,
      };
    if (request.op === "codeReview.list")
      result = {
        workspaceId: request.params?.workspaceId,
        threads: [],
        partial: false,
      };
    if (request.op === "git.diff") result = { hunks: [], patch: "" };
    if (request.op === "design.listDirectories")
      result = {
        directories: [],
        target: { directory: "design", exists: false },
      };
    if (request.op === "design.status")
      result = { conflicts: [], paused: false, operation: null };
    return { type: "WORKSPACE_RESPONSE", result } as unknown as T;
  }
}
const bridge = new FixtureBridge();
setActiveBridge(bridge);
/** Review's commit list, and GitHub's answer after a push while it is held. */
let reviewCommits: PrCommitSummary[] = [];
let pushedCommits: { promise: Promise<PrCommitSummary[]>; resolve(list: PrCommitSummary[]): void } | null = null;
const provider: ReviewProvider = {
  family: "github",
  cacheKey: "github:status-fixture",
  hostOrigin: "github.com",
  hostLabel: "GitHub",
  capabilities: { reviewNoun: "pull request", mergeMethods: [] },
  authStatus: async () => ({ authenticated: true }),
  getPr: async () => {
    const failure = failures.get(config.folder);
    const code = failureCodes.get(config.folder);
    if (failure) throw Object.assign(new Error(failure), code ? { code } : {});
    return {
      number: 42,
      url: "https://github.com/example/fixture/pull/42",
      state: "ready",
      title: "Confirmed review",
      body: "Confirmed description",
      authorLogin: "fixture",
      baseBranch: "main",
      headBranch: "feature",
      mergeableState: "clean",
      isMergeable: true,
      createdAt: 1,
      updatedAt: 1,
      mergedAt: null,
    };
  },
  getChecks: async () => ({
    checks: [],
    deployments: [],
    total: 0,
    passed: 0,
    failed: 0,
    pending: 0,
  }),
  getCommits: async () => pushedCommits?.promise ?? reviewCommits,
  getTimeline: async () => [],
  addComment: async () => ({ id: 1, url: "" }),
  merge: async () => ({ sha: "fixture" }),
  markReady: async () => {
    throw new Error("No fixture writes");
  },
};
/** A cloud PR's published diff GitHub could not produce (406), and the Review diffs the person retried. */
let diffUnavailable: "too_large" | "diff_unavailable" | null = null;
const retriedDiffs: string[] = [];
const publishedDiffProvider: ReviewProvider = {
  ...provider,
  cacheKey: "github:status-fixture-published-diff",
  getDiff: async () => {
    if (diffUnavailable)
      throw Object.assign(new Error(diffUnavailable === "too_large"
        ? "GitHub reports this pull request's diff is too large."
        : "GitHub can't produce this pull request's diff."), {
        code: "GITHUB_DIFF_UNAVAILABLE",
        category: diffUnavailable,
      });
    return { patch: "", headSha: "a".repeat(40), baseSha: "b".repeat(40) };
  },
  retryDiff: (target) => { retriedDiffs.push(target.reviewRef); },
};
let config: {
  type: WorkbenchTabType;
  folder: string;
  target: string;
  active: boolean;
  copies: number;
  surface: "contract" | "feature";
  sub?: ReviewSubtab;
  publishedDiff?: boolean;
} = {
  type: "files",
  folder: cloudWorkspaceKey(targets.a),
  target: "one",
  active: true,
  copies: 1,
  surface: "contract",
};
function publish() {
  revision++;
  for (const callback of listeners) callback();
}
function ContractBody({
  tab,
  folder,
  active,
  version,
}: {
  tab: WorkbenchTab;
  folder: string;
  active: boolean;
  version: number;
}) {
  const key = workbenchStatusKey(folder, tab);
  const subscribe = useCallback(
    (callback: () => void) =>
      active ? readCache.subscribe(key, callback) : () => {},
    [active, key],
  );
  const snapshot = useSyncExternalStore(subscribe, () =>
    readCache.getSnapshot(key),
  );
  const load = useCallback(
    () =>
      readCache
        .load(
          key,
          async () => {
            const reply = await bridge.request({
              type: "WORKSPACE_REQUEST",
              op: "fixture.read",
              params: { cwd: folder },
            } as never);
            return (reply as unknown as { result: string }).result;
          },
          { force: true },
        )
        .catch(() => {}),
    [folder, key],
  );
  const connection = bridge.statusForWorkspace(folder);
  useEffect(() => {
    if (active && connection === "connected") void load();
  }, [active, connection, load, version]);
  useWorkbenchStatusSource(
    {
      primary: true,
      error: snapshot.error,
      pending: snapshot.loading || snapshot.refreshing,
      hasContent: snapshot.data !== undefined,
      retry: load,
    },
    key,
  );
  useWorkbenchStatusSource(
    {
      error: secondaryFailures.get(folder),
      pending: false,
      retry: async () => {
        const attempts = (secondaryRetries.get(folder) ?? 0) + 1;
        secondaryRetries.set(folder, attempts);
        if (attempts > 1) {
          secondaryFailures.delete(folder);
          publish();
        }
      },
    },
    "comments",
  );
  return (
    <>
      <WorkbenchTabToolbar>
        <PanelHeader size="panel">
          {tab.title}
          {tab.type === "changes" && (
            <ChangesScopeMenu
              workspaceId={folder}
              scope={{ kind: "all" }}
              commits={[]}
              turns={[]}
              changeCounts={{ all: 0, uncommitted: 0, staged: 0, unstaged: 0 }}
              onChange={() => {}}
              commitsError={secondaryFailures.get(folder)}
            />
          )}
        </PanelHeader>
      </WorkbenchTabToolbar>
      {snapshot.data && (
        <div
          data-confirmed-content=""
          className="text-fg2 flex flex-1 items-center justify-center p-4 text-xs"
        >
          {snapshot.data}
        </div>
      )}
    </>
  );
}
/** A Local worktree row for the Local placements; its ID is its folder, as the cloud rows' are. */
function localFeatureWorkspace(folder: string): Workspace {
  return {
    id: folder, placement: "local", organizationId: folder === "/local/organization" ? targets.a.organizationId : null,
    repoSlug: "fixture", repoRoot: folder, branch: "feature", baseBranch: "main", path: folder, status: "in-progress",
    createdAt: 1, archivedAt: null, stashRef: null, prNumber: null, prState: null, prUrl: null, agentId: null,
    lastActiveAt: null,
  };
}
function FeatureBody({ folder, tab }: { folder: string; tab: WorkbenchTab }) {
  const id = folder;
  const workspace = getCloudWorkspaceRows().find((row) => row.path === folder) ?? localFeatureWorkspace(folder);
  if (tab.type === "browser")
    return (
      <ActionsCtx.Provider
        value={{ getSession: () => undefined } as unknown as SessionsCtx}
      >
        <BrowserTab
          tab={{
            ...tab,
            url: `http://status-preview.invalid/${encodeURIComponent(tab.filePath ?? "")}`,
          }}
          scope="/fixture"
          active={config.active}
        />
      </ActionsCtx.Provider>
    );
  if (tab.type === "design")
    return (
      <DesignWorkbenchSurface
        folder={folder}
        workspace={workspace}
        active={config.active}
      />
    );
  if (tab.type === "review")
    return (
      <ReviewView
        provider={config.publishedDiff ? publishedDiffProvider : provider}
        workspaceId={id}
        cwd={folder}
        baseBranch="main"
        branch="feature"
        prNumber={42}
        prUrl={null}
        repoSlug="example/fixture"
        refreshKey={revision}
        sub={config.sub ?? "description"}
        active={config.active}
        onSubChange={() => {}}
        agentWorking={false}
      />
    );
  return (
    <FileViewer
      tabId="fixture-file"
      cwd={folder}
      workspaceId={id}
      path="fixture.txt"
      active={config.active}
      refreshKey={revision}
    />
  );
}
function Harness() {
  const version = useSyncExternalStore(
    (callback) => {
      listeners.add(callback);
      return () => {
        listeners.delete(callback);
      };
    },
    () => revision,
  );
  const tab: WorkbenchTab = {
    id: config.type,
    type: config.type,
    title: TAB_TYPE_META[config.type].label,
    filePath: config.surface === "feature" ? config.target : undefined,
    diffSha: config.target,
    terminalId: config.target,
  };
  return (
    <TooltipProvider>
      <main className="bg-bg1 text-fg1 flex h-screen min-w-0">
        {Array.from({ length: config.copies }, (_, index) => (
          <section
            key={index}
            aria-label={`${tab.title} fixture ${index + 1}`}
            className={cn(
              "border-border1 flex min-w-0 flex-1 flex-col border-r",
              !config.active && "hidden",
            )}
            {...(!config.active ? { inert: "", "aria-hidden": true } : {})}
          >
            <WorkbenchTabFrame
              tab={tab}
              folder={config.folder}
              active={config.active}
            >
              {config.surface === "feature" ? (
                <FeatureBody tab={tab} folder={config.folder} />
              ) : tab.type === "terminal" ? (
                <WorkbenchTabStatusProvider tab={tab} folder={config.folder} active={config.active}>
                  <ContractBody tab={tab} folder={config.folder} active={config.active} version={version} />
                </WorkbenchTabStatusProvider>
              ) : (
                <ContractBody
                  tab={tab}
                  folder={config.folder}
                  active={config.active}
                  version={version}
                />
              )}
            </WorkbenchTabFrame>
          </section>
        ))}
      </main>
      <Toaster />
    </TooltipProvider>
  );
}
const root = createRoot(document.getElementById("root")!);
const fixture = {
  reads,
  bridge,
  theme(mode: "dark" | "light") { setPrefs({ mode }); },
  render(
    type: WorkbenchTabType,
    options: Partial<Omit<typeof config, "type" | "folder">> & {
      workspace?: "a" | "b" | "local" | "organization-local";
    } = {},
  ) {
    config = {
      ...config,
      ...options,
      type,
      folder: options.workspace === "local" ? "/local/personal"
        : options.workspace === "organization-local" ? "/local/organization"
        : cloudWorkspaceKey(targets[options.workspace ?? "a"]),
    };
    flushSync(() => root.render(<Harness />));
    publish();
  },
  state(state: CloudWorkspaceDocument["status"]) {
    const doc = {
      ...documents.get(config.folder)!,
      status: state,
      version: documents.get(config.folder)!.version + 1,
    };
    documents.set(config.folder, doc);
    acceptCloudWorkspaceDocument(doc);
    publish();
  },
  connection(status: ConnectionStatus) {
    bridge.connection(config.folder, status);
  },
  connectFailure(kind: "connect" | "open" = "connect") {
    recordWorkbenchConnectionFailure(
      config.folder,
      new Error("Engine unavailable"),
      kind,
    );
  },
  fail(message: string | null, secondary = false, code?: string) {
    const map = secondary ? secondaryFailures : failures;
    if (message) map.set(config.folder, message);
    else map.delete(config.folder);
    if (!secondary && message && code) failureCodes.set(config.folder, code);
    else if (!secondary) failureCodes.delete(config.folder);
    if (secondary) secondaryRetries.set(config.folder, 0);
    publish();
  },
  /** Settings' GitHub snapshot in the reported state: the selected App row
   * kept its login but needs re-authorization. */
  githubNeedsReauthorization() {
    ghAuthStatusCache.setData("auth", {
      selectedMethod: "github-app",
      methods: {
        "gh-cli": { method: "gh-cli", health: "connected", configured: true, available: true, login: "fixture" },
        "github-app": {
          method: "github-app",
          health: "unavailable",
          configured: true,
          login: "fixture",
          detail: "This GitHub connection needs to be re-authorized.",
        },
        pat: { method: "pat", health: "not-connected", configured: false },
      },
    });
  },
  diffUnavailable(category: typeof diffUnavailable) {
    diffUnavailable = category;
    publish();
  },
  retriedDiffs,
  failNextReads(count: number) {
    nextReadFailures.set(config.folder, count);
  },
  hold(value: boolean) {
    holdReads = value;
  },
  release() {
    holdReads = false;
    for (const resolve of pendingReads.splice(0)) resolve();
  },
  /** Review's commits, newest first. */
  commits(list: PrCommitSummary[]) {
    reviewCommits = list;
  },
  /** A push: the workspace's ref notice, then Review's read, whose commits GitHub holds until `land`. */
  push() {
    let resolve!: (list: PrCommitSummary[]) => void;
    const promise = new Promise<PrCommitSummary[]>((done) => { resolve = done; });
    pushedCommits = { promise, resolve };
    invalidateWorkspacePrRefs([config.folder]);
    void prefetchReviewLiveData(provider, config.folder, 42, { force: true });
  },
  land(list: PrCommitSummary[]) {
    reviewCommits = list;
    pushedCommits?.resolve(list);
    pushedCommits = null;
  },
  async refreshFeature() {
    const id = config.folder;
    invalidateWorkspaceFileData(config.folder, id);
    designDirectoryTargetCache.invalidate(
      designDirectoryTargetKeyForWorkspace(id),
    );
    designCheckoutStatusCache.invalidate(JSON.stringify([id, config.folder]));
    publish();
    if (config.type === "review")
      await prefetchReviewLiveData(provider, id, 42, { force: true });
  },
};
declare global {
  interface Window {
    workbenchStatusFixture: typeof fixture;
  }
}
window.workbenchStatusFixture = fixture;
fixture.render("files");
