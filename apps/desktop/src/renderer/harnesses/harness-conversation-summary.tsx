// Browser contract for the real Summary controls, caches and navigation.
// Only engine/native transport is replaced; no filesystem or PTY is touched.
import "../../../../../styles/zeros-tokens.css";
import { IconButton } from "@/renderer/shared/ui/primitives/icon-button";
import "../../../../../styles/semantic-tokens.css";
import "../../../../../styles/globals.css";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { RuntimeClient } from "../platform/bridge/ws-client";
import { BridgeProvider } from "../platform/bridge/use-bridge";
import type { BridgeMessage } from "../platform/bridge/messages";
import type { Workspace, StatusResult, ChangeCounts, PR } from "../platform/git";
import {
  notifyContextGraphChanged,
  type ContextGraphItemWire,
} from "../platform/context-graph";
import { TooltipProvider, Button } from "../shared/ui/primitives";
import { Toaster } from "../shared/ui/primitives/elements/toast";
import { listenForNativeSurfaceOverlayIntent } from "../shared/ui/native-surface-overlay";
import {
  OPEN_OVERLAY_SELECTOR,
  shouldReclaimComposerFocus,
} from "../features/agent/composer-focus";
import { loadProjects, upsertProject } from "../state/projects-store";
import { invalidateCreateSourceCaches } from "../state/read-caches";
import { selectWorkbench, useWorkspaceStore } from "../state/workspace-store";
import { useChatPanesStore } from "../state/chat-panes-store";
import { DEFAULT_PANE_LAYOUT, splitLeaf } from "../state/chat-panes";
import { triggerGitRefresh } from "../shell/use-git-refresh-key";
import {
  CHAT_ASIDE_INSET_HOST_CLS,
  ConversationSummaryProvider,
  ConversationSummaryTrigger,
  ConversationSummaryIsland,
} from "../shell/conversation/conversation-summary";
import { cn } from "../shared/ui/cn";
import { WorkspaceHeader } from "../shell/conversation/workspace-header";
import { isGithubDotComRemote } from "../shell/pr/github-url";

const repoA = "/summary-fixture/a";
const repoB = "/summary-fixture/b";
const folderA = `${repoA}/worktree`;
const folderB = `${repoB}/worktree`;
let alternateRemote: string | null = null;
// This fixture exercises every destination, including GitHub Review. Plain
// folder and local-only Review absence live in harness-folder-workspace.
upsertProject({
  repoRoot: repoA,
  repoSlug: "a",
  name: "Summary A",
  isGitRepository: true,
  originUrl: "https://github.com/example/summary-a.git",
});
upsertProject({
  repoRoot: repoB,
  repoSlug: "b",
  name: "Summary B",
  isGitRepository: true,
  originUrl: "https://github.com/example/summary-b.git",
});
let workspaces: Workspace[] = [
  { id: "ws_summary_a", repoRoot: repoA, repoSlug: "a", path: folderA },
  { id: "ws_summary_b", repoRoot: repoB, repoSlug: "b", path: folderB },
].map((workspace) => ({
  ...workspace,
  branch: `summary/${workspace.repoSlug}`,
  baseBranch: "main",
  status: "in-progress",
  createdAt: 1,
  archivedAt: null,
  stashRef: null,
  prNumber: null,
  prState: null,
  prUrl: null,
  agentId: null,
  lastActiveAt: null,
}));
const listeners = new Map<string, Set<(message: BridgeMessage) => void>>();
const messages: Array<Record<string, unknown>> = [];
const overlayIntents: boolean[] = [];
listenForNativeSurfaceOverlayIntent((open) => overlayIntents.push(open));
let runCount = 2;
const runs = new Map<string, Record<string, unknown>>();
let previewLog = "Local: http://localhost:5173/\n";
let changeLines = { additions: 54364, deletions: 3 };
let failLines = false;
let delayLines = false;
let releaseLines: (() => void) | undefined;
let gitStatusA: StatusResult = {
  staged: [], unstaged: [], untracked: [], conflicted: [], conflictState: null,
  ahead: 2, behind: 0, upstream: "origin/summary/a",
  summary: { branch: "summary/a", base: { ref: "origin/main", behind: 4 } },
};
let gitCountsA: ChangeCounts = { all: 8, uncommitted: 5, staged: 2, unstaged: 3 };
let prA: PR | null = null;
let failGit = false;
let delayGit = false;
let releaseGit: (() => void) | undefined;
let holdMutation = false;
let githubSshBlocked = false;
let releaseMutation: (() => void) | undefined;
let pullConflicts = false;
let contextItems = [
  "Earlier notes.md",
  "Design reference.png",
  "Latest screenshot with a very long name that should truncate.png",
  "Implementation plan.md",
];
const emit = (type: string, payload: Record<string, unknown> = {}) => {
  for (const callback of listeners.get(type) ?? [])
    callback({ type, ...payload } as BridgeMessage);
};
function setPr(state: Workspace["prState"], mergeableState = state === "draft" ? "draft" : "clean") {
  prA = state ? { number: 7, state, mergeableState, baseBranch: "main", headBranch: "summary/a", isMergeable: true, mergedAt: null } as PR : null;
  workspaces = workspaces.map(row => row.id === "ws_summary_a" ? { ...row, prNumber: state ? 7 : null, prState: state } : row);
  emit("DB_CHANGED", { kinds: ["workspaces"], workspaceIds: ["ws_summary_a"] });
}
Object.defineProperty(RuntimeClient.prototype, "status", {
  get: () => "connected",
});
RuntimeClient.prototype.connect = () => Promise.resolve();
RuntimeClient.prototype.forceReconnect = () => Promise.resolve();
RuntimeClient.prototype.on = function (type, handler) {
  if (!listeners.has(type)) listeners.set(type, new Set());
  listeners.get(type)!.add(handler);
  return () => {
    listeners.get(type)?.delete(handler);
  };
};
RuntimeClient.prototype.send = () => {};
RuntimeClient.prototype.request = async function <
  T extends BridgeMessage = BridgeMessage,
>(raw: Partial<BridgeMessage> & { type: string }): Promise<T> {
  const message = raw as Record<string, unknown>;
  messages.push(message);
  const params = (message.params ?? {}) as Record<string, unknown>;
  const workspaceFolder = workspaces.find(
    (row) => row.id === params.workspaceId,
  )?.path;
  let result: unknown = {};
  if (message.op === "git.status") {
    result = structuredClone(workspaceFolder === folderB
      ? { ...gitStatusA, ahead: 0, behind: 0, conflicted: [], conflictState: null, summary: { branch: "summary/b", base: null } }
      : gitStatusA);
    if (delayGit && workspaceFolder === folderA) {
      delayGit = false;
      await new Promise<void>(resolve => { releaseGit = resolve; });
    }
    if (failGit) throw new Error("Git fixture failure");
  }
  if (message.op === "git.changeCounts") result = workspaceFolder === folderB ? { all: 1, uncommitted: 1, staged: 0, unstaged: 1 } : { ...gitCountsA };
  if (message.op === "gh.prGet") result = prA;
  if (message.op === "gh.repoAccess") result = { state: "ok" };
  if (message.op === "git.push" && githubSshBlocked) {
    return {
      type: "WORKSPACE_ERROR",
      op: message.op,
      code: "NETWORK_ERROR",
      message: "git push failed",
      remediation: "Couldn't reach the remote. Check your connection, then try again.",
      context: { githubHttpsOffer: "0f8fad5b-d9cb-469f-a165-70867728950e" },
    } as unknown as T;
  }
  if (message.op === "git.githubHttps") {
    githubSshBlocked = params.choice !== "https";
    result = { ok: true };
  }
  if (message.op === "git.push" || message.op === "git.pull" || message.op === "gh.prMarkReady") {
    if (holdMutation) await new Promise<void>(resolve => { releaseMutation = resolve; });
    if (message.op === "git.push") {
      gitStatusA = { ...gitStatusA, ahead: 0 };
      result = { remoteRef: "origin/summary/a", ahead: 0, behind: gitStatusA.behind };
    } else if (message.op === "git.pull") {
      gitStatusA = { ...gitStatusA, behind: 0, conflictState: pullConflicts ? "rebase" : null, conflicted: pullConflicts ? [{ path: "conflict.ts", status: "conflicted" }] : [] };
      result = { applied: 1, conflicts: pullConflicts ? ["conflict.ts"] : [] };
    } else {
      setPr("ready");
      result = prA;
    }
  }
  if (message.op === "workspace.list") {
    result = {
      workspaces:
        params.archived === true
          ? []
          : workspaces.filter(
              (row) => !params.repoSlug || row.repoSlug === params.repoSlug,
            ),
    };
  }
  if (message.op === "settings.resolve")
    result = {
      effective: {
        scripts: {
          run_actions: Array.from({ length: runCount }, (_, index) => ({
            id: `action-${index}`,
            name: index === 0 ? "Dev server" : `Test suite ${index}`,
            command: "echo fixture",
            icon: index === 0 ? "play" : "flask-conical",
            default: index === 0,
          })),
        },
      },
      sources: {},
      warnings: [],
    };
  if (message.op === "git.repoBranchCatalog") {
    const project = loadProjects().find(project => project.repoRoot === params.repoRoot);
    const custom = params.repoRoot === repoA ? alternateRemote : null;
    const url = custom ?? project?.originUrl ?? null;
    const name = custom ? "upstream" : "origin";
    result = {
      remotes: url ? [{ name, url, isGitHub: isGithubDotComRemote(url) }] : [],
      effectiveRemote: name,
      remoteExists: !!url,
      baseExplicit: false,
      effectiveBase: "main",
      detectedDefault: url ? "main" : null,
      listedRemote: url ? name : null,
      branchSource: url ? "remote" : "local",
      branches: [{ name: "main", lastCommitDate: 1 }],
    };
  }
  if (message.op === "context.graph.list") {
    const names =
      workspaceFolder === folderB ? ["Workspace B notes.md"] : contextItems;
    const items: ContextGraphItemWire[] = names.map((name, index) => ({
      name,
      relPath: `.context/attachments/${index}/${name}`,
      scope: "local",
      category: "attachment",
      kind: name.endsWith("png") ? "image" : "markdown",
      bytes: 10,
      mtimeMs: index + 1,
    }));
    result = { exists: true, items, truncated: false };
  }
  if (message.op === "file.tree") result = { files: [] };
  if (message.op === "file.ignoredEntries")
    result = { entries: [], truncated: false };
  if (message.op === "workspace.runInfo")
    result = { actions: { ...runs.get(String(params.workspaceId)) } };
  if (message.op === "workspace.runLog")
    result = { log: previewLog, truncated: false };
  if (message.op === "workspace.startRun") {
    const statuses = runs.get(String(params.workspaceId)) ?? {};
    statuses[String(params.actionId)] = {
      state: "running",
      startedAt: Date.now(),
      sessionId: params.sessionId,
    };
    runs.set(String(params.workspaceId), statuses);
    emit("DB_CHANGED", {
      kinds: ["workspaces"],
      workspaceIds: [params.workspaceId],
    });
    result = { ok: true, hasCommand: true, alreadyRunning: false };
  }
  if (message.op === "workspace.stopRun") {
    const statuses = runs.get(String(params.workspaceId)) ?? {};
    for (const [id, value] of Object.entries(statuses)) {
      const status = value as { sessionId: string };
      if (status.sessionId === params.sessionId)
        statuses[id] = { ...status, state: "stopped" };
    }
    emit("DB_CHANGED", {
      kinds: ["workspaces"],
      workspaceIds: [params.workspaceId],
    });
    result = { ok: true };
  }
  if (message.op === "git.changeLineCounts") {
    result =
      workspaceFolder === folderB
        ? { additions: 0, deletions: 7 }
        : changeLines;
    if (delayLines && workspaceFolder === folderA) {
      delayLines = false;
      await new Promise<void>((resolve) => {
        releaseLines = resolve;
      });
    }
    if (failLines) throw new Error("Diff fixture failure");
  }
  return { type: "WORKSPACE_RESPONSE", result } as unknown as T;
};
window.__ZEROS_NATIVE__ = {
  invoke: async <T,>() => null as T,
  on: () => () => {},
};
useWorkspaceStore.setState({
  chats: [],
  activeChatId: null,
  newAgentFolder: folderA,
  activePage: "workspace",
});
Object.assign(window, {
  __summaryHarness: {
    messages,
    setAlternateRemote: (url: string | null) => {
      alternateRemote = url;
      invalidateCreateSourceCaches(false);
    },
    overlayIntent: () => overlayIntents.at(-1) ?? false,
    state: () => selectWorkbench(useWorkspaceStore.getState()),
    setGit: (status: Partial<StatusResult>, counts: Partial<ChangeCounts> = {}) => {
      gitStatusA = { ...gitStatusA, ...status };
      gitCountsA = { ...gitCountsA, ...counts };
      triggerGitRefresh(folderA);
    },
    setPr,
    setOrganization: (organizationId: string | null) => {
      workspaces = workspaces.map(row => row.id === "ws_summary_a" ? { ...row, organizationId } : row);
      emit("DB_CHANGED", { kinds: ["workspaces"], workspaceIds: ["ws_summary_a"] });
    },
    setPlacement: (placement: "local" | "cloud") => {
      workspaces = workspaces.map(row => row.id === "ws_summary_a" ? { ...row, placement } : row);
      emit("DB_CHANGED", { kinds: ["workspaces"], workspaceIds: ["ws_summary_a"] });
    },
    failGit: (fail: boolean) => { failGit = fail; triggerGitRefresh(folderA); },
    delayGit: () => { delayGit = true; triggerGitRefresh(folderA); },
    releaseGit: () => { releaseGit?.(); },
    holdMutation: () => { holdMutation = true; },
    releaseMutation: () => { holdMutation = false; releaseMutation?.(); },
    pullConflicts: (value: boolean) => { pullConflicts = value; },
    blockGithubSsh: () => { githubSshBlocked = true; },
    setRuns: (count: number) => {
      runCount = count;
      emit("DB_CHANGED", { kinds: ["settings"] });
    },
    setPreviewLog: (log: string) => {
      previewLog = log;
    },
    setSplit: (split: boolean) =>
      useChatPanesStore.setState({
        byFolder: split
          ? {
              [folderA]: splitLeaf(
                DEFAULT_PANE_LAYOUT,
                "main",
                "row",
                "right",
              )!,
            }
          : {},
      }),
    changeLines: (additions: number, deletions: number) => {
      changeLines = { additions, deletions };
      triggerGitRefresh(folderA);
    },
    failLines: (value: boolean) => {
      failLines = value;
      triggerGitRefresh(folderA);
    },
    delayLines: () => {
      delayLines = true;
      triggerGitRefresh(folderA);
    },
    releaseLines: () => {
      delayLines = false;
      releaseLines?.();
    },
    changeContext: (names: string[]) => {
      contextItems = names;
      notifyContextGraphChanged(folderA);
    },
    switchFolder: (folder: "a" | "b") =>
      useWorkspaceStore.getState().dispatch({
        type: "SET_NEW_AGENT_FOLDER",
        folder: folder === "a" ? folderA : folderB,
      }),
    hide: () =>
      useWorkspaceStore
        .getState()
        .dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" }),
    show: () =>
      useWorkspaceStore
        .getState()
        .dispatch({ type: "SET_ACTIVE_PAGE", page: "workspace" }),
  },
});

function Harness() {
  const [collapsed, setCollapsed] = useState(true);
  const [narrow, setNarrow] = useState(false);
  const workbench = useWorkspaceStore(selectWorkbench);
  const folder = useWorkspaceStore(state => state.newAgentFolder);
  const reveal = useCallback(() => setCollapsed(false), []);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  // Exercise the production composer's focus policy around a new chat overlay.
  useEffect(() => {
    const onClick = (event: MouseEvent) => {
      const composer = composerRef.current;
      const paneRoot = composer?.closest("[data-pane-root]");
      if (
        !event.detail ||
        !composer ||
        !paneRoot?.contains(event.target as Node)
      )
        return;
      setTimeout(() => {
        if (
          shouldReclaimComposerFocus({
            owns: true,
            interactionInsidePane: true,
            composerHasFocus: document.activeElement === composer,
            hasTextSelection: !window.getSelection()?.isCollapsed,
            hasOpenOverlay: !!document.querySelector(OPEN_OVERLAY_SELECTOR),
            activeElement: document.activeElement,
            paneRoot,
          })
        )
          composer.focus();
      }, 0);
    };
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, []);
  return (
    <main className="bg-bg1 text-fg1 flex h-screen flex-col">
      <nav className="border-border1 flex h-10 shrink-0 items-center gap-4 border-b px-4">
        <Button variant="ghost" onClick={() => setCollapsed((value) => !value)}>
          Toggle workbench
        </Button>
        <Button variant="ghost" onClick={() => setNarrow((value) => !value)}>
          Toggle narrow pane
        </Button>
        <output data-testid="destination">
          {workbench.tabs.find((tab) => tab.id === workbench.activeId)?.type}
        </output>
      </nav>
      <div className="flex min-h-0 flex-1">
        <section
          data-zeros-column-2=""
          data-popover-boundary=""
          data-pane-root=""
          className="relative flex min-h-0 min-w-0 flex-col"
          style={{ width: narrow ? 380 : collapsed ? "100%" : "60%" }}
        >
          <ConversationSummaryProvider
            workbenchCollapsed={collapsed}
            onRevealWorkbench={reveal}
          >
            <WorkspaceHeader folder={folder} name={folder === folderB ? "Summary B" : "Summary A"} branch={folder === folderB ? "summary/b" : "summary/a"} trailing={<>
              <ConversationSummaryTrigger />
              {collapsed && (
                <IconButton
                  size="standard"
                  label="Expand workbench"
                  onClick={reveal}
                >
                  ↔
                </IconButton>
              )}
            </>} />
            <div className={cn("relative flex min-h-0 min-w-0 flex-1", CHAT_ASIDE_INSET_HOST_CLS)}>
              {/* As in the chat pane, the island floats over the transcript's
                  top-right corner: the scroller runs to the pane's edge, so
                  its scrollbar sits beside the island, while its padding and
                  the composer's keep the conversation clear of it. */}
              <div className="flex min-w-0 flex-1 flex-col">
                <div
                  data-testid="chat-scroller"
                  className="min-h-0 flex-1 overflow-y-auto pr-(--chat-aside-inset)"
                >
                  <p data-testid="chat-body" className="text-fg2 p-4 text-xs">
                    Conversation stays visible beside the Summary.
                  </p>
                </div>
                <div className="p-4 pr-[calc(var(--chat-aside-inset,0px)+var(--spacing)*4)]">
                  <textarea
                    ref={composerRef}
                    aria-label="Message"
                    placeholder="Send follow up"
                    className="bg-bg1-raised border-border1 w-full rounded-lg border p-3"
                  />
                </div>
              </div>
              <ConversationSummaryIsland />
            </div>
          </ConversationSummaryProvider>
        </section>
        {!collapsed && (
          <div
            data-testid="workbench"
            className="border-border1 flex-1 border-l p-4 text-xs"
          >
            Workspace tools
          </div>
        )}
      </div>
    </main>
  );
}
createRoot(document.getElementById("root")!).render(
  <BridgeProvider>
    <TooltipProvider>
      <Harness />
      <Toaster />
    </TooltipProvider>
  </BridgeProvider>,
);
