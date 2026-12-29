// Development-only transport. Real tab controls, terminal deck, and xterm;
// deterministic in-memory PTYs, without a native process or filesystem write.
import "../../../../../styles/zeros-tokens.css";
import "../../../../../styles/semantic-tokens.css";
import "../../../../../styles/globals.css";
import React, { useCallback, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  RuntimeClient,
  type ConnectionStatus,
} from "../platform/bridge/ws-client";
import { WorkspaceRuntimeClient } from "../platform/bridge/workspace-runtime-client";
import {
  cloudScopedId,
  cloudWorkspaceKey,
  isCloudWorkspace,
} from "../platform/bridge/cloud-workspace-key";
import { BridgeProvider } from "../platform/bridge/use-bridge";
import { type BridgeMessage } from "../platform/bridge/messages";
import type { Workspace } from "../platform/git";
import {
  ActionsCtx,
  type SessionsCtx,
} from "../features/agent/sessions-context";
import { Toaster } from "../shared/ui/primitives/elements/toast";
import { TooltipProvider } from "../shared/ui/primitives/tooltip";
import { loadProjects, upsertProject } from "../state/projects-store";
import { loadShortcuts } from "../state/shortcuts";
import { runSessionId } from "../platform/workspace-run-identity";
import {
  selectWorkbench,
  useWorkspaceStore,
  workbenchScopeKey,
} from "../state/workspace-store";
import { useWorkspaceSetupSummary } from "../features/agent/use-workspace-setup-summary";
import { useTerminalStore } from "../shell/terminal/terminal-store";
import { WorkbenchTabStrip } from "../shell/workbench/tab-strip";
import { TerminalPanel } from "../shell/workbench/tabs/terminal-tab";
import { visibleWorkbenchTabs } from "../shell/workbench/terminal-tabs";
import { addWorkbenchTerminal } from "../shell/workbench/open-terminal";
import { useWorkbenchFolder } from "../shell/workbench/use-workbench-folder";
import { useCommandPaletteHotkey } from "../shell/use-command-palette-hotkey";
import {
  acceptCloudWorkspaceDocument,
  cloudWorkspaceDocument,
  getCloudWorkspaceRows,
} from "../state/cloud-workspace-catalog";

const cloudFixture = new URLSearchParams(location.search).has("cloud");
const organizationLocalFixture = new URLSearchParams(location.search).has(
  "organization-local",
);
const cloudA = {
  organizationId: "11111111-1111-4111-8111-111111111111",
  workspaceId: "22222222-2222-4222-8222-222222222222",
};
const cloudB = {
  ...cloudA,
  ...(new URLSearchParams(location.search).has("separate-owners")
    ? { organizationId: "44444444-4444-4444-8444-444444444444" }
    : {}),
  workspaceId: "33333333-3333-4333-8333-333333333333",
};
const repoA = cloudFixture
  ? cloudWorkspaceKey(cloudA)
  : "/terminal-fixture/a";
const repoB = cloudFixture
  ? cloudWorkspaceKey(cloudB)
  : "/terminal-fixture/b";
const folderA = cloudFixture ? repoA : `${repoA}/worktree`;
const folderB = cloudFixture ? repoB : `${repoB}/worktree`;
const cloudStatuses = new Map<string, ConnectionStatus>();
const cloudStatusListeners = new Map<string, Set<() => void>>();
const cloudEngineVersions = new Map<string, number>();
if (cloudFixture) {
  for (const target of [cloudA, cloudB])
    acceptCloudWorkspaceDocument({
      id: target.workspaceId,
      organizationId: target.organizationId,
      teamId: target.organizationId,
      createdBy: target.organizationId,
      name: target === cloudA ? "Cloud A" : "Cloud B",
      placement: "cloud",
      status: "ready",
      version: 1,
      error: null,
      deletedAt: null,
      createdAt: "2026-09-26T10:00:00Z",
      updatedAt: "2026-09-26T10:00:00Z",
      capabilities: {
        canWrite: true,
        canManage: true,
        canStart: true,
        startUnavailableReason: null,
      },
      repository: {
        forge: "github.com",
        owner: "example",
        name: "terminal-fixture",
        revision: "refs/heads/main",
      },
      generation: {
        number: 1,
        architecture: "x86_64",
        observedState: "running",
        resources: { cpuMillicores: 2000, memoryMiB: 4096, storageMiB: 20480 },
        lastObservedAt: null,
      },
    });
}
const projectA = upsertProject({
  repoRoot: repoA,
  name: "Terminal A",
  isGitRepository: true,
});
const projectB = upsertProject({
  repoRoot: repoB,
  name: "Terminal B",
  isGitRepository: true,
});
const workspaces: Workspace[] = cloudFixture
  ? []
  : [
      { id: "ws_terminal_a", project: projectA, path: folderA },
      { id: "ws_terminal_b", project: projectB, path: folderB },
    ].map(({ id, project, path }) => ({
      id,
      organizationId: organizationLocalFixture
        ? (id === "ws_terminal_a" ? cloudA : cloudB).organizationId
        : null,
      repoRoot: project.repoRoot,
      repoSlug: project.repoSlug,
      path,
      branch: `terminal/${project.repoSlug}`,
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
const nativeListeners = new Map<string, Set<(payload: unknown) => void>>();
const emit = (type: string, payload: Record<string, unknown> = {}) => {
  for (const callback of listeners.get(type) ?? [])
    callback({ type, ...payload } as BridgeMessage);
};
const ptys = new Map<
  string,
  { sessionId: string; cwd: string; createdAt: number; exited?: boolean }
>();
if (cloudFixture) {
  for (const target of [cloudA, cloudB]) {
    const sessionId = cloudScopedId(target, "existing-shell");
    ptys.set(sessionId, {
      sessionId,
      cwd: cloudWorkspaceKey(target),
      createdAt: 1,
    });
  }
}
const messages: Array<Record<string, unknown>> = [];
const runStates: Record<string, Record<string, unknown>> = {};
const runLogs: Record<string, string> = {};
const pendingRuns = new Map<string, () => void>();
let delayNextAttach = false;
let pendingAttach: { resolve(): void; reject(error: Error): void } | null =
  null;
const setupStates = new Map<
  string,
  { state: "running" | "passed" | "failed" | "stopped" | null; log: string; setupRestoreId?: string }
>();
const setupRunCounts = new Map<string, number>();
const pendingSetupRuns = new Map<
  string,
  { resolve(): void; reject(error: Error): void }
>();
const holdSetupReads = new Set<string>();
const pendingSetupReads = new Map<
  string,
  { resolve(): void; reject(error: Error): void }
>();
let hasSetupCommand = true;
let runIcon = "flask-conical";
let runName = "Test";
let includeBuild = sessionStorage.getItem("terminal-fixture:build") === "true";
let includeRuns = true;
Object.defineProperty(RuntimeClient.prototype, "status", {
  get: () => "connected",
});
RuntimeClient.prototype.connect = () => Promise.resolve();
// Native readiness can request a reconnect after mount. Keep this synthetic
// transport connected just as the initial connection does.
RuntimeClient.prototype.forceReconnect = () => Promise.resolve();
RuntimeClient.prototype.on = function (type, handler) {
  if (!listeners.has(type)) listeners.set(type, new Set());
  listeners.get(type)!.add(handler);
  return () => {
    listeners.get(type)?.delete(handler);
  };
};
RuntimeClient.prototype.send = function (raw) {
  const message = raw as Record<string, unknown>;
  messages.push(message);
  if (message.type === "PTY_WRITE") {
    if (message.clear) runLogs[String(message.sessionId)] = "";
    emit("PTY_DATA", { sessionId: message.sessionId, data: message.data, clear: message.clear });
  }
  if (message.type === "PTY_KILL") {
    ptys.delete(String(message.sessionId));
    emit("PTY_TERMINALS_CHANGED");
  }
};
RuntimeClient.prototype.request = async function <
  T extends BridgeMessage = BridgeMessage,
>(raw: Partial<BridgeMessage> & { type: string }): Promise<T> {
  const message = raw as Record<string, unknown>;
  messages.push(message);
  if (message.type === "PTY_LIST")
    return {
      type: "PTY_LIST_RESULT",
      terminals: [...ptys.values()].filter((pty) =>
        message.workspaceId
          ? pty.cwd === message.workspaceId
          : !isCloudWorkspace(pty.cwd),
      ),
    } as unknown as T;
  if (message.type === "PTY_CREATE") {
    const sessionId = String(message.sessionId);
    const resumed = cloudFixture && (cloudEngineVersions.get(String(message.cwd)) ?? 1) > 1 && !ptys.has(sessionId);
    if (cloudStatuses.get(String(message.cwd)) === "disconnected")
      throw new Error("Offline fixture");
    if (delayNextAttach) {
      delayNextAttach = false;
      try {
        await new Promise<void>((resolve, reject) => {
          pendingAttach = { resolve, reject };
        });
      } finally {
        pendingAttach = null;
      }
    }
    ptys.set(sessionId, {
      sessionId,
      cwd: String(message.cwd),
      createdAt: Date.now(),
    });
    queueMicrotask(() => emit("PTY_TERMINALS_CHANGED"));
    if (resumed) setTimeout(() => emit("PTY_DATA", { sessionId, data: `Ready ${message.cwd}\r\n$ ` }), 0);
    return {
      ...message,
      type: "PTY_CREATED",
      pid: 1,
      reattached: !resumed,
      replay: `${runLogs[sessionId] ?? ""}Ready ${message.cwd}\r\n$ `,
    } as unknown as T;
  }
  const params = (message.params ?? {}) as Record<string, unknown>;
  let result: unknown = {};
  if (message.op === "settings.resolve")
    result = {
      effective: {
        scripts: {
          run_actions: includeRuns
            ? [
                {
                  id: "test",
                  name: runName,
                  command: "pnpm test",
                  default: true,
                  icon: runIcon,
                },
                ...(includeBuild
                  ? [
                      {
                        id: "build",
                        name: "Build",
                        command: "pnpm build",
                        icon: "hammer",
                      },
                    ]
                  : []),
              ]
            : [],
        },
      },
      sources: {},
      warnings: [],
    };
  if (message.op === "workspace.list")
    result = {
      workspaces: cloudFixture
        ? getCloudWorkspaceRows()
        : params.archived === true
          ? []
          : workspaces.filter(
              (row) => !params.repoSlug || row.repoSlug === params.repoSlug,
            ),
    };
  if (message.op === "file.tree")
    result = { files: ["scripts/setup.sh", "src/test.ts"] };
  if (message.op === "workspace.setupInfo") {
    result = {
      ...(setupStates.get(String(params.workspaceId)) ?? {
        state: "passed",
        log: "Setup output preserved\r\n",
      }),
      hasCommand: hasSetupCommand,
      command: "pnpm install",
      truncated: false,
    };
    const workspaceId = String(params.workspaceId);
    if (!params.statusOnly && !params.omitLog && holdSetupReads.delete(workspaceId)) {
      // Capture before waiting so a released old read really is stale.
      try {
        await new Promise<void>((resolve, reject) =>
          pendingSetupReads.set(workspaceId, { resolve, reject }),
        );
      } finally {
        pendingSetupReads.delete(workspaceId);
      }
    }
  }
  if (message.op === "workspace.rerunSetup") {
    const workspaceId = String(params.workspaceId);
    try {
      await new Promise<void>((resolve, reject) => {
        pendingSetupRuns.set(workspaceId, { resolve, reject });
      });
    } finally {
      pendingSetupRuns.delete(workspaceId);
    }
    if (hasSetupCommand) {
      const count = (setupRunCounts.get(workspaceId) ?? 0) + 1;
      setupRunCounts.set(workspaceId, count);
      setupStates.set(workspaceId, {
        state: "running",
        log: `Fresh setup run ${count}: dependencies ready\r\n`,
      });
      emit("DB_CHANGED", {
        kinds: ["setup", "workspaces"],
        workspaceIds: [workspaceId],
      });
    }
    result = { ok: hasSetupCommand, hasCommand: hasSetupCommand };
  }
  if (message.op === "workspace.stopSetup") {
    const workspaceId = String(params.workspaceId);
    setupStates.set(workspaceId, {
      state: "stopped",
      log: setupStates.get(workspaceId)?.log ?? "",
    });
    emit("DB_CHANGED", {
      kinds: ["setup", "workspaces"],
      workspaceIds: [workspaceId],
    });
    result = { ok: true };
  }
  if (message.op === "workspace.runInfo")
    result = { actions: runStates[String(params.workspaceId)] ?? {} };
  if (message.op === "workspace.runLog")
    result = { log: runLogs[String(params.sessionId)] ?? "", truncated: false };
  if (message.op === "workspace.startRun") {
    await new Promise<void>((resolve) => {
      pendingRuns.set(String(params.actionId), resolve);
    });
    pendingRuns.delete(String(params.actionId));
    const sessionId = String(params.sessionId);
    runLogs[sessionId] = "";
    const folder =
      workspaces.find((row) => row.id === params.workspaceId)?.path ??
      String(params.repoRoot ?? params.workspaceId);
    ptys.set(sessionId, { sessionId, cwd: folder, createdAt: Date.now() });
    runStates[String(params.workspaceId)] = {
      ...runStates[String(params.workspaceId)],
      [String(params.actionId)]: {
        state: "running",
        sessionId,
        startedAt: Date.now(),
      },
    };
    emit("DB_CHANGED", { kinds: ["workspaces"] });
    emit("PTY_TERMINALS_CHANGED");
    result = { ok: true, hasCommand: true, alreadyRunning: false };
  }
  if (message.op === "workspace.stopRun") {
    const statuses = runStates[String(params.workspaceId)] ?? {};
    const actionId = Object.keys(statuses).find(
      (id) =>
        (statuses[id] as { sessionId?: string }).sessionId === params.sessionId,
    );
    runStates[String(params.workspaceId)] = {
      ...statuses,
      ...(actionId
        ? {
            [actionId]: {
              state: "stopped",
              sessionId: params.sessionId,
              endedAt: Date.now(),
            },
          }
        : {}),
    };
    emit("DB_CHANGED", { kinds: ["workspaces"] });
    result = { ok: true };
  }
  return { type: "WORKSPACE_RESPONSE", result } as unknown as T;
};
if (cloudFixture) {
  // This harness exercises real terminal UI against a deterministic transport.
  // Separate WorkspaceRuntimeClient tests cover mapping to two engine peers.
  WorkspaceRuntimeClient.prototype.request = RuntimeClient.prototype.request;
  WorkspaceRuntimeClient.prototype.send = RuntimeClient.prototype.send;
  WorkspaceRuntimeClient.prototype.statusForWorkspace = (folder) =>
    cloudStatuses.get(folder ?? "") ?? "connected";
  WorkspaceRuntimeClient.prototype.cloudEngineInstanceId = folder =>
    isCloudWorkspace(folder) ? `fixture-engine:${folder}:${cloudEngineVersions.get(folder) ?? 1}` : undefined;
  WorkspaceRuntimeClient.prototype.onWorkspaceStatusChange = (
    folder,
    listener,
  ) => {
    const handlers = cloudStatusListeners.get(folder) ?? new Set();
    handlers.add(listener);
    cloudStatusListeners.set(folder, handlers);
    return () => {
      handlers.delete(listener);
    };
  };
}
window.__ZEROS_NATIVE__ = {
  // A local development build, so the "+" menu offers simulators.
  localDevelopment: true,
  invoke: async <T,>(command: string) =>
    (command === "get_engine_root" ? "/terminal-fixture/ambient" : null) as T,
  on: (name, callback) => {
    if (!nativeListeners.has(name)) nativeListeners.set(name, new Set());
    const listener = callback as (payload: unknown) => void;
    nativeListeners.get(name)!.add(listener);
    return () => {
      nativeListeners.get(name)?.delete(listener);
    };
  },
};
useWorkspaceStore.setState({
  chats: [],
  activeChatId: null,
  newAgentFolder: folderA,
  activePage: "workspace",
});
Object.assign(window, {
  __zerosTerminalSmoke: {
    messages,
    folders: { a: folderA, b: folderB },
    delayNextAttach: () => {
      delayNextAttach = true;
    },
    attachPending: () => pendingAttach !== null,
    failAttach: () =>
      pendingAttach?.reject(new Error("Connection lost while attaching")),
    setConnectionStatus: (folder: string, status: ConnectionStatus) => {
      cloudStatuses.set(folder, status);
      for (const listener of cloudStatusListeners.get(folder) ?? []) listener();
    },
    sleepCloudWorkspace: () => {
      if (!cloudFixture) return;
      const doc = cloudWorkspaceDocument(cloudA)!;
      acceptCloudWorkspaceDocument({ ...doc, status: "stopped", version: doc.version + 1 });
      cloudStatuses.set(folderA, "disconnected");
      for (const listener of cloudStatusListeners.get(folderA) ?? []) listener();
      for (const [id, pty] of ptys) if (pty.cwd === folderA) ptys.delete(id);
      emit("PTY_TERMINALS_CHANGED");
    },
    resumeCloudWorkspace: () => {
      if (!cloudFixture) return;
      const doc = cloudWorkspaceDocument(cloudA)!;
      cloudEngineVersions.set(folderA, (cloudEngineVersions.get(folderA) ?? 1) + 1);
      acceptCloudWorkspaceDocument({ ...doc, status: "ready", version: doc.version + 1 });
      cloudStatuses.set(folderA, "connected");
      for (const listener of cloudStatusListeners.get(folderA) ?? []) listener();
    },
    finishRun: (actionId?: string) =>
      (actionId
        ? pendingRuns.get(actionId)
        : pendingRuns.values().next().value)?.(),
    pendingRun: () => pendingRuns.size > 0,
    setupSnapshot: (
      workspaceId: string,
      state: "running" | "passed" | "failed" | "stopped" | null,
      log: string,
      notify = true,
    ) => {
      setupStates.set(workspaceId, { state, log, ...(state === null && { setupRestoreId: crypto.randomUUID() }) });
      if (notify)
        emit("DB_CHANGED", {
          kinds: ["setup", "workspaces"],
          workspaceIds: [workspaceId],
        });
    },
    holdSetupRead: (workspaceId: string) => {
      holdSetupReads.add(workspaceId);
    },
    pendingSetupRead: (workspaceId: string) => pendingSetupReads.has(workspaceId),
    finishSetupRead: (workspaceId: string, fail = false) => {
      const pending = pendingSetupReads.get(workspaceId);
      if (fail) pending?.reject(new Error("Setup read fixture failure"));
      else pending?.resolve();
    },
    finishSetupRequest: (workspaceId: string) =>
      pendingSetupRuns.get(workspaceId)?.resolve(),
    failSetupRequest: (workspaceId: string) =>
      pendingSetupRuns
        .get(workspaceId)
        ?.reject(new Error("Setup fixture failure")),
    completeSetup: (
      workspaceId: string,
      state: "passed" | "failed" | "stopped" = "passed",
    ) => {
      setupStates.set(workspaceId, {
        state,
        log: setupStates.get(workspaceId)?.log ?? "",
      });
      emit("DB_CHANGED", {
        kinds: ["setup", "workspaces"],
        workspaceIds: [workspaceId],
      });
    },
    setSetupCommand: (value: boolean) => {
      hasSetupCommand = value;
    },
    addBuildAction: () => {
      includeBuild = true;
      sessionStorage.setItem("terminal-fixture:build", "true");
      emit("DB_CHANGED", { kinds: ["settings"] });
    },
    removeRunActions: () => {
      includeRuns = false;
      emit("DB_CHANGED", { kinds: ["settings"] });
    },
    setRunIcon: (icon: string) => {
      runIcon = icon;
      emit("DB_CHANGED", { kinds: ["settings"] });
    },
    setRunName: (name: string) => {
      runName = name;
      emit("DB_CHANGED", { kinds: ["settings"] });
    },
    state: () => selectWorkbench(useWorkspaceStore.getState()),
    sessions: () => useTerminalStore.getState().sessions,
    restoreLastFolder: () =>
      useWorkspaceStore.setState({
        chats: [],
        activeChatId: null,
        newAgentFolder: null,
        lastWorkspaceFolder: folderA,
      }),
    adoptTerminal: (sessionId: string) => {
      ptys.set(sessionId, { sessionId, cwd: folderA, createdAt: Date.now() });
      emit("PTY_TERMINALS_CHANGED");
    },
    renameTerminal: (id: string, title: string) =>
      useTerminalStore.getState().renameSession(id, title),
    /** ⌘R as the Mac app passes it on; false when nothing took it. */
    runShortcut: () => {
      let taken = true;
      const left = () => {
        taken = false;
      };
      window.addEventListener("keydown", left);
      for (const callback of nativeListeners.get("shortcut-pressed") ?? [])
        callback({ key: "r", code: "KeyR", control: false, alt: false, shift: false, meta: true });
      window.removeEventListener("keydown", left);
      return taken;
    },
    runIdFor: (actionId: string) =>
      runSessionId(workbenchScopeKey(useWorkspaceStore.getState()), actionId),
    navigation: () => {
      const state = useWorkspaceStore.getState();
      return {
        page: state.activePage,
        repoRoot: loadProjects().find((p) => p.id === state.activeRepoId)
          ?.repoRoot,
        view: state.activeRepoId
          ? state.repoPageViewByProject[state.activeRepoId]
          : null,
      };
    },
    returnToWorkspace: () =>
      useWorkspaceStore
        .getState()
        .dispatch({ type: "SET_ACTIVE_PAGE", page: "workspace" }),
    changed: () => {
      emit("DB_CHANGED", { kinds: ["workspaces"] });
      emit("PTY_TERMINALS_CHANGED");
    },
    output: (sessionId: string, data: string) => {
      runLogs[sessionId] = (runLogs[sessionId] ?? "") + data;
      if (cloudStatuses.get(ptys.get(sessionId)?.cwd ?? "") !== "disconnected")
        emit("PTY_DATA", { sessionId, data });
    },
    exit: (sessionId: string) =>
      emit("PTY_EXIT", { sessionId, exitCode: 0, signal: null }),
    addMany: () => {
      for (let index = 0; index < 18; index += 1)
        addWorkbenchTerminal(workbenchScopeKey(useWorkspaceStore.getState()));
    },
  },
});

function SetupSummaryProbe({ folder }: { folder: string }) {
  const workspaceId = cloudFixture
    ? folder
    : (workspaces.find((row) => row.path === folder)?.id ?? null);
  const summary = useWorkspaceSetupSummary(workspaceId);
  return (
    <output data-setup-summary>
      {summary.hasCommand === null ? "unknown" : summary.state}
    </output>
  );
}

function Harness() {
  const { folderKey: folder, chatCwd } = useWorkbenchFolder();
  const workbench = useWorkspaceStore(selectWorkbench);
  const tabs = useMemo(
    () => visibleWorkbenchTabs(workbench.tabs),
    [workbench.tabs],
  );
  const terminalActive = tabs.some(
    (tab) => tab.id === workbench.activeId && tab.type === "terminal",
  );
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const [active, setActive] = useState(true);
  const [palette, setPalette] = useState(false);
  useCommandPaletteHotkey(useCallback(() => setPalette((open) => !open), []));
  return (
    <div className="bg-bg1 text-fg1 flex h-screen flex-col">
      {new URLSearchParams(location.search).has("setup-observation") && (
        <SetupSummaryProbe folder={folder} />
      )}
      <nav className="flex min-h-10 shrink-0 flex-wrap items-center gap-x-4 px-4">
        <button
          onClick={() =>
            useWorkspaceStore
              .getState()
              .dispatch({ type: "SET_NEW_AGENT_FOLDER", folder: folderA })
          }
        >
          Workspace A
        </button>
        <button
          onClick={() =>
            useWorkspaceStore
              .getState()
              .dispatch({ type: "SET_NEW_AGENT_FOLDER", folder: folderB })
          }
        >
          Workspace B
        </button>
        {cloudFixture && (
          <button
            onClick={() =>
              useWorkspaceStore
                .getState()
                .dispatch({
                  type: "SET_NEW_AGENT_FOLDER",
                  folder: "/terminal-fixture/local",
                })
            }
          >
            Local workspace
          </button>
        )}
        <button onClick={() => setActive((value) => !value)}>
          Toggle workspace visibility
        </button>
        <button
          onClick={() =>
            useWorkspaceStore.setState({
              newAgentFolder: null,
              activeChatId: null,
              lastWorkspaceFolder: null,
            })
          }
        >
          No workspace
        </button>
        {palette && <output data-command-palette>Command palette</output>}
      </nav>
      <div
        ref={containerRef}
        className="relative flex min-h-0 flex-1 flex-col overflow-hidden"
        {...(!active ? { inert: "" } : {})}
        style={!active ? { visibility: "hidden" } : undefined}
      >
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="flex h-10 shrink-0 items-center pr-2">
            <div className="h-full min-w-0 flex-1">
              <WorkbenchTabStrip
                tabs={tabs}
                activeId={workbench.activeId}
                folderKey={folder}
                workspaceId={null}
              />
            </div>
          </div>
          <div className="relative min-h-0 flex-1">
            {!terminalActive && (
              <div className="p-4">Files and workspace content</div>
            )}
            <div
              ref={setHost}
              className="absolute inset-0 flex flex-col"
              {...(!terminalActive ? { inert: "" } : {})}
              aria-hidden={!terminalActive}
              style={!terminalActive ? { visibility: "hidden" } : undefined}
            />
          </div>
        </div>
        <TerminalPanel
          folderKey={folder}
          chatCwd={chatCwd}
          surfaceActive={active}
          containerRef={containerRef}
          workbenchHost={host}
        />
      </div>
    </div>
  );
}
void loadShortcuts();
createRoot(document.getElementById("root")!).render(
  <BridgeProvider>
    <ActionsCtx.Provider value={{} as SessionsCtx}>
      <TooltipProvider>
        <Toaster />
        <Harness />
      </TooltipProvider>
    </ActionsCtx.Provider>
  </BridgeProvider>,
);
