// Development-only fixture: real Dashboard and Settings, synthetic transport.
// Dashboard stays mounted across navigation, matching the retained app shell.
import "../../../../../styles/zeros-tokens.css";
import "../../../../../styles/semantic-tokens.css";
import "../../../../../styles/globals.css";
import React from "react";
import { createRoot } from "react-dom/client";
import type { RuntimeClient } from "../platform/bridge/ws-client";
import type { Workspace } from "../platform/git";
import type { SessionsActions } from "../features/agent/sessions-context";
import type { AuthContextValue } from "../features/auth/auth-context";

const epochKey = "fixture:archive-epoch";
if (!sessionStorage.getItem(epochKey)) {
  localStorage.clear();
  sessionStorage.setItem(epochKey, String(Date.now()));
}
const now = Number(sessionStorage.getItem(epochKey));
const moved = new URLSearchParams(location.search).has("moved");
const repo = {
  id: "example",
  name: "Example",
  repoRoot: "/fixture/example",
  repoSlug: "example",
  originUrl: null,
  addedAt: 1,
};
localStorage.setItem("zeros-projects-v1", JSON.stringify([repo]));
localStorage.setItem("zeros:dashboard-show-archived", "1");
let rows: Workspace[] = [
  { id: "recent", branch: "example/Recent", age: 2 },
  { id: "older", branch: "example/Older", age: 16 },
].map((owner) => ({
  id: owner.id,
  branch: owner.branch,
  repoRoot: repo.repoRoot,
  repoSlug: repo.repoSlug,
  path: `/Users/dev/zeros/workspaces/example/${owner.id}`,
  baseBranch: "main",
  status: "in-progress",
  createdAt: 1,
  archivedAt: now - owner.age * 86400000,
  stashRef: null,
  archiveSnapshot: "a".repeat(40),
  prNumber: null,
  prState: null,
  prUrl: null,
  agentId: null,
  lastActiveAt: null,
  present: false,
}));
rows.push(
  ...[
    ["snapshot", "Saved snapshot"],
    ["locate", "Moved folder"],
    ["none", "No recovery"],
  ].map(([id, branch]) => ({
    ...rows[0]!,
    id,
    branch,
    archivedAt: null,
    path: `/Users/dev/zeros/workspaces/example/${id}`,
  })),
);
if (moved) {
  rows = ["boston", "atlanta", "seville"].map((id, index) => ({
    ...rows[0]!, id, branch: id, path: `/Users/dev/zeros/workspaces/example/${id}`,
    archivedAt: null, archiveSnapshot: null, lastActiveAt: now - [12, 4, 21][index]! * 60_000,
  }));
}
let cloudRows: (repoSlug?: string) => Workspace[] = () => [];
let selectedFolder: string | null = null;
Object.assign(window, {
  __ZEROS_NATIVE__: {
    invoke: async (command: string) =>
      command === "dialog_pick_folder" ? selectedFolder : null,
    on: () => () => {},
  },
});
const { getActiveBridge, setActiveBridge } = await import("../platform/bridge/active-bridge");
const requests: { op: string; params?: Record<string, unknown> }[] = [];
const pendingHistoryReads = new Map<string, { promise: Promise<void>; finish(): void; readers: number }>();
const archiveLoss = new URLSearchParams(location.search).get("archive-loss");
const archiveFlights = new Map<string, (fail: boolean) => void>();
setActiveBridge({
  executionIdentity: { kind: "local", sidecar: "active" },
  status: "connected",
  onStatusChange: () => () => {},
  onExecutionIdentityChange: () => () => {},
  onMessage: () => () => {},
  on: () => () => {},
  request: async (message: {
    op: string;
    params?: Record<string, unknown>;
  }) => {
    requests.push(message);
    let result: unknown = {};
    if (message.op === "workspace.list")
      result = {
        // Retention mode: the catalog's cloud rows are listed too, as production discovery sees them.
        workspaces: [...rows, ...cloudRows()].filter((owner) =>
          message.params?.archived === true
            ? owner.archivedAt != null
            : owner.archivedAt == null,
        ),
      };
    if (message.op === "messages.windowOlder") result = { messages: [] };
    if (message.op === "workspace.recoveryInfo")
      result = {
        action:
          message.params?.workspaceId === "snapshot"
            ? "restore"
            : message.params?.workspaceId === "locate"
              ? "locate"
              : "none",
        snapshotAt: message.params?.workspaceId === "snapshot" ? now : null,
      };
    if (moved && message.op === "workspace.recoveryInfo")
      result = { action: "repository", snapshotAt: null, deletable: false,
        disk: new URLSearchParams(location.search).has("disk") ? "Backup" : undefined };
    if (message.op === "workspace.reconnectRepository") {
      if (selectedFolder === "/fixture/failure") throw new Error("Fixture repair failed");
      if (selectedFolder === "/fixture/working") result = { status: "working", workspace: rows[0] };
      else if (selectedFolder === "/fixture/long") result = { status: "working", workspace: {
        ...rows[0], title: "boston".repeat(60),
      } };
      else if (selectedFolder !== "/fixture/new") result = { status: "different" };
      else {
        repo.repoRoot = selectedFolder;
        rows = rows.map(row => ({ ...row, repoRoot: repo.repoRoot, present: true }));
        result = { status: "repaired", project: repo, count: rows.length, workspaces: rows };
      }
    }
    if (message.op === "project.list") result = { projects: [repo] };
    if (message.op === "workspace.get")
      result = rows.find((owner) => owner.id === message.params?.workspaceId);
    if (message.op === "workspace.get" && message.params?.archiveCheck) {
      if (archiveLoss && !message.params?.confirmedSubmodules) {
        const multiple = archiveLoss === "mixed", unreadable = archiveLoss.startsWith("file");
        const names = multiple ? ["backend", "lib", "report.txt"]
          : archiveLoss === "files" ? ["report.txt", "plan.txt", "notes.txt"] : [unreadable ? "report.txt" : "backend"];
        return {
          type: "WORKSPACE_ERROR", op: message.op, code: "VALIDATION_FAILED", message: "Archive deferred",
          context: { unsavedSubmodules: names, archiveLoss: {
            files: multiple ? 1 : archiveLoss === "known" ? 3 : archiveLoss === "edits" ? 1 : 0,
            commits: Number(multiple || archiveLoss === "known" || archiveLoss === "commit"),
            unchecked: Number(multiple || archiveLoss === "unchecked"), unreadable: unreadable ? names.length : Number(multiple),
          } },
        };
      }
    }
    if (message.op === "workspace.archive") {
      const id = String(message.params?.workspaceId);
      result = await new Promise((resolve, reject) => {
        archiveFlights.set(id, (fail) => {
          archiveFlights.delete(id);
          if (fail) {
            reject(new Error("Fixture checkpoint failure"));
            return;
          }
          const original = rows.find((owner) => owner.id === id)!;
          const workspace = {
            ...original,
            archivedAt: Date.now(),
            present: false,
          };
          rows = rows.map((owner) => (owner.id === id ? workspace : owner));
          resolve({
            workspace,
            archivedAt: workspace.archivedAt,
            stashRef: null,
          });
        });
      });
    }
    if (
      message.op === "workspace.restore" ||
      message.op === "workspace.recover" ||
      message.op === "workspace.locate" ||
      message.op === "workspace.deleteSnapshot"
    ) {
      const original = rows.find(
        (owner) => owner.id === message.params?.workspaceId,
      )!;
      const restored = message.op !== "workspace.deleteSnapshot";
      if (
        message.op === "workspace.locate" &&
        message.params?.path === "/fixture/wrong"
      )
        throw new Error(
          "Select the original workspace folder. The selected folder was not changed.",
        );
      const workspace = restored
        ? {
            ...original,
            archivedAt: null,
            present: true,
            ...(message.op === "workspace.locate"
              ? { path: String(message.params?.path) }
              : {}),
          }
        : { ...original, archiveSnapshot: null };
      rows = rows.map((owner) =>
        owner.id === workspace.id ? workspace : owner,
      );
      result = restored
        ? {
            workspace,
            restoredAt: Date.now(),
            path: workspace.path,
            branch: workspace.branch,
            conflicts: message.op === "workspace.recover" ? ["README.md"] : [],
            adaptations:
              message.op === "workspace.recover"
                ? ["Restored to an available branch because the original branch is in use."]
                : message.op === "workspace.locate"
                  ? ["Reconnected the original workspace at its new location."]
                  : [],
          }
        : workspace;
    }
    return { type: "WORKSPACE_RESPONSE", result };
  },
} as unknown as RuntimeClient);
const { useWorkspaceStore } = await import("../state/store");
const cloudStoppedReference = new URLSearchParams(location.search).has("cloud-stopped-reference");
const cloudTarget = {
  organizationId: "11111111-1111-4111-8111-111111111111",
  workspaceId: "22222222-2222-4222-8222-222222222222",
};
const { cloudScopedId, cloudWorkspaceKey } = await import("../platform/bridge/cloud-workspace-key");
if (cloudStoppedReference) {
  rows[0] = { ...rows[0]!, path: cloudWorkspaceKey(cloudTarget), placement: "cloud" };
  const { acceptCloudWorkspaceDocument } = await import("../state/cloud-workspace-catalog");
  acceptCloudWorkspaceDocument({
    id: cloudTarget.workspaceId, organizationId: cloudTarget.organizationId,
    teamId: cloudTarget.organizationId, createdBy: cloudTarget.organizationId,
    name: "Stopped fixture", placement: "cloud", status: "stopped", version: 1,
    error: null, createdAt: "2026-09-28T00:00:00Z", updatedAt: "2026-09-28T00:00:00Z", deletedAt: null,
    capabilities: { canWrite: true, canManage: true, canStart: true, startUnavailableReason: null },
    repository: { forge: "github.com", owner: "example", name: "project", revision: "refs/heads/main" },
    generation: {
      number: 1, architecture: "linux/amd64", observedState: "stopped", lastObservedAt: null,
      resources: { cpuMillicores: 2000, memoryMiB: 4096, storageMiB: 20480 },
    },
  });
}
// ?cloud-retention=on|off (C2.3): the archived rows are cloud workspaces, one per archive reason (the manual one
// after its backup is gone), and one live cloud workspace carries Keep (?keep=1 for on). With "off" the server
// runs no retention: the same rows carry no retention fields. ?general=org|personal opens that General page.
const retentionMode = new URLSearchParams(location.search).get("cloud-retention");
if (retentionMode) {
  const on = retentionMode === "on", kept = new URLSearchParams(location.search).has("keep");
  const { acceptCloudWorkspaceDocument } = await import("../state/cloud-workspace-catalog");
  const { recordOrganizationRetention } = await import("../platform/cloud-retention-state");
  const day = 86_400_000, iso = (offset: number) => new Date(now + offset * day).toISOString();
  const fixtures = [
    { id: "33333333-3333-4333-8333-333333333331", branch: "example/Idle", archived: true,
      retention: { keep: false, archiveReason: "inactive", restores: "all", machineExpectedGoneAt: { at: iso(20), estimate: true }, backupRemovalAt: iso(58) } },
    { id: "33333333-3333-4333-8333-333333333332", branch: "example/Former member", archived: true,
      retention: { keep: false, archiveReason: "member_left", restores: "all", machineExpectedGoneAt: { at: iso(9), estimate: true }, backupRemovalAt: iso(51) } },
    { id: "33333333-3333-4333-8333-333333333333", branch: "example/Backup gone", archived: true,
      retention: { keep: false, archiveReason: "manual", restores: "pushed", machineExpectedGoneAt: { at: iso(-30), estimate: false } } },
    { id: "33333333-3333-4333-8333-333333333334", branch: "example/Live", archived: false, retention: { keep: kept } },
  ];
  // Only cloud rows: the catalog makes them from the documents below.
  rows = [];
  for (const fixture of fixtures) acceptCloudWorkspaceDocument({
    id: fixture.id, organizationId: cloudTarget.organizationId, teamId: cloudTarget.organizationId, createdBy: cloudTarget.organizationId,
    name: fixture.branch.replace("example/", ""), placement: "cloud", status: fixture.archived ? "archived" : "in-progress", version: 1,
    error: null, createdAt: "2026-09-28T00:00:00Z", updatedAt: "2026-09-28T00:00:00Z", deletedAt: null,
    capabilities: { canWrite: true, canManage: true, canStart: true, startUnavailableReason: null },
    repository: { forge: "github.com", owner: "example", name: "project", revision: "refs/heads/main" },
    generation: { number: 1, architecture: "linux/amd64", observedState: fixture.archived ? "stopped" : "running", lastObservedAt: null,
      resources: { cpuMillicores: 2000, memoryMiB: 4096, storageMiB: 20480 } },
    ...(on ? { retention: fixture.retention } : {}),
  } as Parameters<typeof acceptCloudWorkspaceDocument>[0]);
  recordOrganizationRetention(cloudTarget.organizationId, on);
  // The cloud organization is the active one (or, with ?general=personal, Personal with this as its own cloud).
  const { acceptOrganizationSnapshot } = await import("../features/team/team-store");
  const { setActiveTeamId } = await import("../features/team/active-team");
  const personalView = new URLSearchParams(location.search).get("general") === "personal";
  const userId = "55555555-5555-4555-8555-555555555555", personalId = "66666666-6666-4666-8666-666666666666";
  const caps = { workspaceCapabilities: { local: true, cloud: true }, teamCapabilities: { multiple: false as const, canCreate: false as const } };
  const cloudOrg = { id: cloudTarget.organizationId, slug: "acme", name: "Acme", logo: null, role: "owner" as const, isPersonal: false, defaultTeamId: null, ...caps };
  const personal = { id: personalId, slug: "personal", name: "Personal", logo: null, role: "owner" as const, isPersonal: true, defaultTeamId: null, ...caps };
  const membership = personalView ? [personal] : [personal, cloudOrg];
  // Personal's own cloud (C3) is the account's personalCloud offer, owned by this organization id.
  acceptOrganizationSnapshot({ user: { id: userId, email: "fixture@example.test", displayName: "Fixture", staffRole: null }, organizations: membership,
    teams: membership, ...(personalView ? { personalCloud: { organizationId: cloudTarget.organizationId, slug: "personal-cloud", seat: "pro" } } : {}),
  } as Parameters<typeof acceptOrganizationSnapshot>[0]);
  setActiveTeamId(personalView ? personalId : cloudTarget.organizationId);
  // Mirror the production catalog into the shared read cache, as the sidebar harness does.
  const { getCloudProjects, getCloudWorkspaceRows } = await import("../state/cloud-workspace-catalog");
  const { notifyProjectsChanged, setWorkspaceRowsForTesting } = await import("../state/use-projects");
  cloudRows = slug => getCloudWorkspaceRows().filter(row => slug === undefined || row.repoSlug === slug);
  for (const project of getCloudProjects()) setWorkspaceRowsForTesting(project.repoSlug, cloudRows(project.repoSlug));
  notifyProjectsChanged();
}
const chats = rows.map((row) => ({
  id: cloudStoppedReference && row.id === "recent" ? cloudScopedId(cloudTarget, "recent-chat") : `${row.id}-chat`,
  title: moved ? "Fix the login redirect loop" : row.branch.replace("example/", ""),
  folder: row.path,
  agentId: moved ? "codex" : "fixture-agent",
  agentName: moved ? "Codex" : "Fixture agent",
  model: "",
  effort: "medium" as const,
  permissionMode: "auto" as const,
  createdAt: 1,
  updatedAt: 1,
}));
const activeReference = !!archiveLoss || cloudStoppedReference || new URLSearchParams(location.search).has(
  "active-chat-reference",
);
if (archiveLoss) {
  rows[0] = { ...rows[0]!, title: "boston" };
  const { registerShellTabsActions } = await import("../shell/shell-tabs-actions");
  registerShellTabsActions({
    closeTabsForWorkspace: () => null, showTabNumber: () => false, goBack: () => false, keepSettings: () => {}, leaveSettings: () => false,
    openWorkspace: row => {
      useWorkspaceStore.getState().dispatch({ type: "OPEN_WORKSPACE", folder: row.path, repoRoot: row.repoRoot, chatId: chats[0]!.id });
      return true;
    },
  });
}
if (activeReference) rows[0] = { ...rows[0]!, present: true, archivedAt: null };
useWorkspaceStore.setState({
  activePage: activeReference || moved ? "workspace" : "dashboard",
  activeChatId: activeReference || moved ? chats[0]!.id : null,
  chats,
});
if (moved) {
  const { setWorkspaceRowsForTesting } = await import("../state/use-projects");
  setWorkspaceRowsForTesting(repo.repoSlug, rows);
  useWorkspaceStore.getState().dispatch({ type: "OPEN_WORKSPACE", folder: rows[0]!.path, repoRoot: repo.repoRoot, chatId: chats[0]!.id });
}
Object.assign(window, {
  archiveFixture: {
    requests,
    archive: async () => {
      const { archiveWorkspaceWithFeedback } = await import("../state/archive-actions");
      await archiveWorkspaceWithFeedback(rows[0]!, useWorkspaceStore.getState().dispatch);
    },
    snapshot: () => useWorkspaceStore.getState(),
    forgetRetainedSession: (id: string, pendingRead = false) => {
      if (pendingRead) {
        let finish!: () => void;
        const promise = new Promise<void>((resolve) => { finish = resolve; });
        pendingHistoryReads.set(id, { promise, readers: 0, finish: () => {
          pendingHistoryReads.delete(id);
          finish();
        } });
      }
      useSessionsStore.getState().removeSession(id);
    },
    pendingHistoryReaders: (id: string) => pendingHistoryReads.get(id)?.readers ?? 0,
    finishPendingHistory: (id: string) => pendingHistoryReads.get(id)?.finish(),
    seedHistoryEdge: (kind: "empty" | "terminal" | "unbound" | "closed") => {
      const owner = rows.find((row) => row.id === "none")!;
      const id = `edge-${kind}`;
      const chat = {
        ...chats.find((row) => row.id === "none-chat")!,
        id,
        title: "Saved edge conversation",
        agentId: kind === "unbound" ? null : "fixture-agent",
        kind: kind === "terminal" ? ("terminal" as const) : ("chat" as const),
        archived: kind === "closed",
      };
      useWorkspaceStore.setState((state) => ({
        chats: [
          ...state.chats.filter((row) => row.folder !== owner.path),
          ...(kind === "empty" ? [] : [chat]),
        ],
      }));
      useWorkspaceStore.getState().dispatch({
        type: "OPEN_WORKSPACE",
        folder: owner.path,
        repoRoot: owner.repoRoot,
        chatId: kind === "unbound" ? id : null,
      });
    },
    reconnectDisk: () => {
      rows = rows.map(row => ({ ...row, present: true }));
    },
    selectFolder: (path: string | null) => {
      selectedFolder = path;
    },
    archivePending: (id: string) => archiveFlights.has(id),
    finishArchive: (id: string, fail = false) => archiveFlights.get(id)?.(fail),
    seedPendingHistory: () => {
      const original = chats.find((chat) => chat.id === "recent-chat")!;
      useWorkspaceStore.setState({
        chats: [
          ...chats,
          { ...original, id: "recent-other", title: "Untitled", createdAt: 2 },
          {
            ...original,
            id: "recent-closed",
            title: "Closed chat",
            archived: true,
            createdAt: 3,
          },
        ],
        chatComposerDrafts: {
          "recent-chat": { text: "Keep my unsent draft", attachments: [] },
          "recent-other": { text: "Keep my other draft", attachments: [] },
        },
        pendingAutoSend: { "recent-chat": now, "recent-other": now },
        pendingChatSubmission: {
          id: "history-pending-send",
          text: "Do not send from history",
          source: "manual",
        },
        pendingComposerAppend: {
          id: "history-pending-append",
          chatId: "recent-chat",
          text: "Do not consume from history",
          source: "manual",
        },
      });
    },
    navigate: (activePage: "dashboard" | "settings" | "repo") =>
      useWorkspaceStore.setState({ activePage }),
  },
});
const { ConversationPane } =
  await import("../shell/conversation/conversation-pane");
const { AddProjectProvider } = await import("../shell/add-project-provider");
const { AppSidebar } = await import("../shell/app-sidebar");
const { HarnessSidebarColumn } = await import("./harness-sidebar-column");
const { useActiveWorkspace } = await import("../state/use-active-workspace");
const { workspaceIsReadOnly } = await import("../state/workspace-history");
const { RepoWorkspacesList } =
  await import("../features/repositories/repo-page");
const { useSessionsStore, BLANK } =
  await import("../features/agent/sessions-store");
const { DashboardPage } = await import("../features/dashboard/dashboard-page");
const { SettingsPage } = await import("../features/settings/settings-page");
const { ShellFrame } = await import("../shell/shell-frame");
const { TooltipProvider } = await import("../shared/ui/primitives/tooltip");
const { Toaster } = await import("../shared/ui/primitives/elements/toast");
const { Button } = await import("../shared/ui/primitives/button");
const { ActionsCtx } = await import("../features/agent/sessions-context");
const { AuthContext } = await import("../features/auth/auth-context");
const sessions = {
  getSession: (id: string) => useSessionsStore.getState().sessions[id],
  hydrateChat: async (id: string) => {
    const pending = pendingHistoryReads.get(id);
    if (pending) { pending.readers++; await pending.promise; return; }
    if (useSessionsStore.getState().sessions[id]) return;
    useSessionsStore.getState().setSession(id, {
      ...BLANK,
      transcriptState: "resident",
      messages: [
        {
          id: `${id}-prompt`,
          kind: "text",
          role: "user",
          text: moved ? "People who sign in on Safari land back on the login page. Find out why and fix it." : "Keep this conversation available",
          createdAt: now,
        },
        {
          id: `${id}-thinking`,
          kind: "text",
          role: "thought",
          text: "Checking the saved conversation.",
          createdAt: now + 500,
        },
        {
          id: `${id}-reply`,
          kind: "text",
          role: "agent",
          text:
            moved ? "The loop is fixed. Safari dropped the session cookie because it was set after the redirect, so the login page opened again.\n\nThe callback now saves the session first and redirects second. I added a test that signs in with the same cookie rules as Safari." :
            id === "recent-other"
              ? "A separate saved conversation."
              : id === "recent-closed"
                ? "Saved conversation from a closed tab."
                : [
                    "Your saved conversation remains readable here.",
                    "Paragraph spacing matches the active conversation.",
                    "### Saved details",
                    "- Read the saved messages\n- Keep their formatting",
                    "Use `saved content` without changing the workspace.",
                    "> Recorded output stays readable.",
                    "| Content | State |\n| --- | --- |\n| Chat | Saved |",
                  ].join("\n\n"),
          createdAt: now + 1000,
        },
      ],
    });
  },
  ensureSession: async () => {
    requests.push({ op: "fixture.ensureSession" });
  },
  sendPrompt: async () => {
    requests.push({ op: "fixture.sendPrompt" });
  },
  releaseQueue: () => {
    requests.push({ op: "fixture.releaseQueue" });
  },
  getCloseActivity: () => ({ running: false, queuedCount: 0 }),
  setRetainedChatIds: () => {},
  loadIntoChat: async () => {
    requests.push({ op: "fixture.loadIntoChat" });
    return true;
  },
} as unknown as SessionsActions;
const auth: AuthContextValue = {
  status: "unauthenticated",
  session: null,
  userId: null,
  email: null,
  startBrowserSignIn: async () => ({ ok: false }),
  oauthError: null,
  clearOAuthError() {},
  cancelPendingOAuth() {},
  signOut: async () => {},
  signOutEverywhere: async () => {},
  accounts: [],
  refreshAccounts: async () => {},
  switchAccount: async () => "unavailable" as const,
  signOutAccount: async () => {},
};

/** Both reference and history use the actual conversation pane, tabs, retained
 * deck and ChatView. Only the workspace lifecycle differs. */
function ActiveTranscriptReference() {
  return (
    <div className="bg-bg1 text-fg1 flex h-screen flex-col">
      <ConversationPane workspace={rows[0]} />
    </div>
  );
}

function HistoryRoute() {
  const { workspace } = useActiveWorkspace();
  return (
    <div className="flex min-h-0 flex-1">
      <HarnessSidebarColumn><AppSidebar /></HarnessSidebarColumn>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {!moved && workspace && !workspaceIsReadOnly(workspace) && (
          <div data-testid="restored-workspace">Workspace ready</div>
        )}
        {workspace && <ConversationPane workspace={workspace} />}
      </div>
    </div>
  );
}

function Harness() {
  const activePage = useWorkspaceStore((state) => state.activePage);
  return (
    <AuthContext.Provider value={auth}>
      <ActionsCtx.Provider value={sessions}>
        <TooltipProvider>
          <AddProjectProvider>
            {activeReference ? (
              archiveLoss ? (
                <main className="bg-bg1 text-fg1 flex h-screen">
                  <HarnessSidebarColumn><AppSidebar /></HarnessSidebarColumn>
                  <div className="flex min-w-0 flex-1 flex-col"><ActiveTranscriptReference /></div>
                </main>
              ) : <ActiveTranscriptReference />
            ) : (
              <main className="bg-bg1 text-fg1 flex h-screen flex-col">
                {!moved && <nav className="flex gap-2 p-2" aria-label="Fixture navigation">
                  <Button
                    onClick={() =>
                      useWorkspaceStore.setState({ activePage: "dashboard" })
                    }
                  >
                    Dashboard fixture
                  </Button>
                  <Button
                    onClick={() =>
                      useWorkspaceStore.setState({ activePage: "settings" })
                    }
                  >
                    Settings fixture
                  </Button>
                </nav>}
                <div
                  className={
                    activePage === "dashboard"
                      ? "flex min-h-0 flex-1 flex-col"
                      : "hidden"
                  }
                >
                  <DashboardPage />
                </div>
                {activePage === "settings" && <ShellFrame sidebar={null} sidebarNavActive><SettingsPage /></ShellFrame>}
                {activePage === "repo" && <RepoWorkspacesList project={repo} />}
                {activePage === "workspace" && <HistoryRoute />}
              </main>
            )}
            <Toaster />
          </AddProjectProvider>
        </TooltipProvider>
      </ActionsCtx.Provider>
    </AuthContext.Provider>
  );
}
const { BridgeContext } = await import("../platform/bridge/use-bridge");
createRoot(document.getElementById("root")!).render(moved
  ? <BridgeContext.Provider value={getActiveBridge()}><Harness /></BridgeContext.Provider>
  : <Harness />);
