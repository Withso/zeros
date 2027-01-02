// Real app sidebar, Home pages, Create page and navigation store; synthetic
// transport. Four repositories with live workspaces exercise Grouped and
// Ungrouped lists, repository actions, collapse, Create from… and archive.
import "../../../../../styles/zeros-tokens.css";
import "../../../../../styles/semantic-tokens.css";
import "../../../../../styles/globals.css";
import "./isolated-editor-drafts";
import { createRoot } from "react-dom/client";
import type { RuntimeClient } from "../platform/bridge/ws-client";
import type { Workspace } from "../platform/git";
import type { CloudWorkspaceDocument } from "../platform/cloud-workspaces";
import type { SessionsActions } from "../features/agent/sessions-context";
import type { AuthContextValue } from "../features/auth/auth-context";
import type { ChatThread } from "../state/store";
import type { Project } from "../state/projects-store";
import type { ProcessMetricsSnapshot } from "../platform/process-metrics";

const params = new URLSearchParams(location.search);
const removal = params.get("removal");
const hoverCards = params.has("hover-cards");
const baseRetry = params.get("older-base");
const clonePreview = params.has("clone-progress");
let showClone: (payload: unknown) => void = () => {};
let stopClone: () => void = () => {};
let behind = 0;
const shortcutHarness = params.has("shortcuts");
let shortcutCloudRows: () => readonly Workspace[] = () => [];
const legacyMainFolder = params.has("legacy-main")
  ? `/fixture/zeros${params.has("subdirectory") ? "/packages/app" : ""}`
  : null;
if (!sessionStorage.getItem("fixture:app-sidebar")) {
  localStorage.clear();
  sessionStorage.setItem("fixture:app-sidebar", "1");
}
const legacyFilter = params.get("filter");
if (legacyFilter) {
  localStorage.setItem(
    "zeros:ui-state:v1",
    JSON.stringify({
      // Create shows the sidebar; Home has none since the icon rail.
      activePage: "create",
      workspaceListFilter: legacyFilter,
    }),
  );
}
if (legacyMainFolder) {
  localStorage.setItem(
    "zeros.experimentalFeatures",
    JSON.stringify({ workInLocalMain: true }),
  );
  if (!localStorage.getItem("zeros:ui-state:v1")) {
    localStorage.setItem(
      "zeros:ui-state:v1",
      JSON.stringify({
        activePage: "workspace",
        activeChatId: "chat-legacy-main",
        lastWorkspaceFolder: legacyMainFolder,
        lastWorkspaceByRepoRoot: { "/fixture/zeros": legacyMainFolder },
      }),
    );
  }
}

const projects: Project[] = [
  ["zeros", "Zeros"],
  ["ocolors", "0colors"],
  ["okit", "0kit"],
  ["todo-app", "To-do app"],
].map(([slug, name], index) => ({
  id: `project-${slug}`,
  name,
  repoRoot: `/fixture/${slug}`,
  repoSlug: slug,
  originUrl: `https://github.com/example/${slug}.git`,
  isGitRepository: true,
  addedAt: index + 1,
}));
if (removal) {
  const original = projects[0];
  projects.splice(0, projects.length,
    { ...original, name: "zeros-old", repoRoot: "/Users/sam/Code/zeros-old" },
    { ...original, id: "project-copy", name: "zeros", repoRoot: "/Users/sam/Code/zeros", addedAt: 2 },
    projects[2]);
}
if (params.has("unopened-folder")) {
  projects.push({
    id: "project-empty-folder",
    name: "Empty folder",
    repoRoot: "/fixture/empty-folder",
    repoSlug: "empty-folder",
    originUrl: null,
    isGitRepository: false,
    addedAt: 6,
  });
}
if (!localStorage.getItem("zeros-projects-v1")) {
  localStorage.setItem("zeros-projects-v1", JSON.stringify(projects));
}

const rows: Workspace[] = [
  ["zeros", "atlanta", 3],
  ["zeros", "boston", 4],
  ["ocolors", "seville", 2],
  ["okit", "paris-mumbai-city-docs", 5],
  ["todo-app", "new-york", 1],
].map<Workspace>(([slug, name, created]) => ({
  id: `ws-${name}`,
  repoSlug: String(slug),
  repoRoot: `/fixture/${slug}`,
  branch: `zeros/${name}`,
  baseBranch: "main",
  path: `/fixture-workspaces/${slug}/${name}`,
  status: "in-progress",
  createdAt: Number(created),
  archivedAt: null,
  stashRef: null,
  prNumber: null,
  prState: null,
  prUrl: null,
  agentId: null,
  lastActiveAt: null,
})).filter((row) => !params.has("no-workspaces") || row.repoSlug !== "zeros");
if (removal) {
  const names = removal === "empty" ? [] : removal === "single" ? ["boston"]
    : removal === "many" ? ["atlanta", "boston", "cairo", "denver", "oslo", "vienna"] : ["atlanta", "boston"];
  const workspaces = (project: Project, names: string[], minutes: number) => names.map((name, i) => ({
    ...rows[0], id: "ws-" + name, repoRoot: project.repoRoot, repoSlug: project.repoSlug,
    ...(removal === "long" && name === "boston" ? { title: "boston-".repeat(20) } : {}),
    branch: "zeros/" + name, path: "/Users/sam/zeros/workspaces/zeros/" + name,
    createdAt: Date.now() - (minutes + i * 8) * 60_000,
  }));
  rows.splice(0, rows.length, ...workspaces(projects[0], names, 4),
    ...workspaces(projects[1], ["seville", "new-york"], 20),
    ...workspaces(projects[2], ["paris-mumbai-city-docs"], 8));
}
if (params.has("long-list")) {
  rows.push(
    ...Array.from({ length: 30 }, (_, index) => ({
      ...rows[0],
      id: `ws-extra-${index}`,
      path: `/fixture-workspaces/zeros/extra-${index}`,
      branch: `zeros/extra-${index}`,
      createdAt: 20 + index,
    })),
  );
}
const changeLines: Record<string, { additions: number; deletions: number }> = {
  "ws-paris-mumbai-city-docs": { additions: 87, deletions: 0 },
  "ws-atlanta": { additions: 12, deletions: 3 },
};
if (params.has("dashboard")) {
  const epoch = Number(sessionStorage.getItem("fixture:dashboard-epoch")) || Date.now();
  sessionStorage.setItem("fixture:dashboard-epoch", String(epoch));
  const statuses = ["backlog", "in-progress", "in-review", "done", "cancelled"] as const;
  rows.forEach((row, index) => {
    rows[index] = { ...row, status: statuses[index % statuses.length], createdAt: epoch - (index + 1) * 86400000,
      lastActiveAt: epoch - (index + 1) * 3600000, present: true,
      ...(index === 2 ? { prNumber: 42, prState: "ready", prUrl: "https://github.com/example/ocolors/pull/42" } : {}) };
  });
  rows.push({ ...rows[0], id: "ws-archived", branch: "zeros/archived", path: "/fixture-workspaces/zeros/archived",
    status: "done", createdAt: epoch - 10 * 86400000, archivedAt: epoch - 3 * 86400000, present: false, archiveSnapshot: "a".repeat(40) });
  rows.push({ ...rows[0], id: "ws-missing", branch: "zeros/missing", path: "/fixture-workspaces/zeros/missing", present: false });
  if (params.has("large-dashboard")) rows.push(...Array.from({ length: 250 }, (_, index) => ({ ...rows[0],
    id: `ws-bulk-${index}`, branch: `zeros/task-${String(index).padStart(3, "0")}`, path: `/fixture-workspaces/zeros/bulk-${index}` })));
}
// ?many-archived: more archives than the sidebar's Archived section first shows.
if (params.has("many-archived")) {
  const now = Date.now();
  rows.push(...Array.from({ length: 25 }, (_, index) => ({ ...rows[0], id: `ws-old-${index}`,
    branch: `zeros/old-task-${String(index + 1).padStart(2, "0")}`, path: `/fixture-workspaces/zeros/old-${index}`,
    status: "done" as const, archivedAt: now - (index + 1) * 86400000, present: false })));
}
if (hoverCards) {
  const now = Date.now();
  for (const row of rows) {
    row.createdAt = now - 3_600_000;
    row.lastActiveAt = now - 29 * 60_000;
  }
  Object.assign(rows.find(row => row.id === "ws-boston")!, {
    prNumber: 42, prState: "ready", prUrl: "https://github.com/example/zeros/pull/42", prTitle: "Fix login redirect loop",
  });
  Object.assign(rows.find(row => row.id === "ws-seville")!, {
    prNumber: 43, prState: "merged", prUrl: "https://github.com/example/ocolors/pull/43", prTitle: "Add palette contrast checks",
  });
  changeLines["ws-atlanta"] = { additions: 2318, deletions: 388 };
  changeLines["ws-boston"] = { additions: 3506, deletions: 839 };
}
const runningIds = new Set(["ws-boston"]);
const requests: { op: string; params?: Record<string, unknown> }[] = [];
/** `?palette`: the files ⌘P and ⇧⌘F find. */
const textFiles: Record<string, string> | null = !params.has("palette") ? null : {
  "docs/sign-in.md": "# Sign in\n\nThe callback saves the session and sets the cookie.\nThe cookie lasts thirty days.\n",
  "src/auth/callback.ts": "// Safari drops a cookie that arrives after a redirect.\nconst cookie = serializeSession(session);\nresponse.headers.append(\"Set-Cookie\", cookie);\n",
  "src/auth/session.ts": `export const COOKIE_NAME = "session";\n${"\n".repeat(118)}export function serializeSession(session: Session) {\n  return COOKIE_NAME;\n}\n`,
};
/** A cloud workspace of several repositories has these files in each of their folders. */
const readTextFile = (path: string) => {
  const content = textFiles?.[path] ?? textFiles?.[path.slice(path.indexOf("/") + 1)] ?? "";
  return { kind: "text", path, content, bytes: content.length };
};
function searchTextFiles({ query, matchCase, regex }: Record<string, unknown>) {
  const find = new RegExp(regex ? String(query) : String(query).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), matchCase ? "g" : "gi");
  return { files: Object.entries(textFiles ?? {}).map(([path, content]) => ({ path, hits: content.split("\n").flatMap((text, index) => {
    const ranges = [...text.matchAll(find)].map((match) => [match.index, match.index + match[0].length]);
    return ranges.length ? [{ line: index + 1, column: ranges[0]![0]! + 1, text, ranges }] : [];
  }) })).filter(({ hits }) => hits.length) };
}
let deferChangeLines = false;
const pendingChangeLines: (() => void)[] = [];
let deferDashboardArchives = params.has("defer-dashboard-archives");
// ?archive-flow: an archive holds until appSidebarFinishArchive, which can also
// refuse it as the engine does with the given context, and, like the
// engine's lifecycle single-flight, a restore during it is refused.
const archiveFlow = params.has("archive-flow");
// ?create: Create makes a Local workspace, which stays in preparation until
// appSidebarFinishCreate answers for it, with or without a failure.
const createFlow = params.has("create");
const heldCreates: Array<(failure?: string) => void> = [];
let createdCount = 0;
const pendingArchives = new Map<string, (refusal?: Record<string, unknown>) => void>();
let failDashboardArchives = false;
let holdStatuses = false;
const heldStatuses: ((refusal?: string) => void)[] = [];
const pendingDashboardArchives: { resolve: () => void; reject: (error: Error) => void }[] = [];
const resourceTotals = params.has("resource-pressure")
  ? {
      cpuPercent: 149.7,
      memoryBytes: 6.1 * 1024 ** 3,
      peakCpuPercent: 238,
      peakCpuAt: 1,
      peakMemoryBytes: 7.3 * 1024 ** 3,
      peakMemoryAt: 1,
      processCount: 9,
    }
  : {
      cpuPercent: 4,
      memoryBytes: 1.2 * 1024 ** 3,
      peakCpuPercent: 10,
      peakCpuAt: 1,
      peakMemoryBytes: 1.2 * 1024 ** 3,
      peakMemoryAt: 1,
      processCount: 4,
    };
const resourceSnapshot: ProcessMetricsSnapshot = {
  sampledAt: 1,
  samplingIntervalMs: 1_000,
  scanDurationMs: 1,
  cpuReady: true,
  logicalCpuCount: 8,
  systemMemoryBytes: 16 * 1024 ** 3,
  terminalRootsKnown: true,
  memorySource: "footprint",
  footprintAgeMs: 500,
  system: params.has("resource-pressure")
    ? {
        sampledAt: 1,
        memoryPressure: "warning",
        memoryFreePercent: 11,
        swapUsedBytes: 6 * 1024 ** 3,
        swapTotalBytes: 7 * 1024 ** 3,
        loadAverage: [17.5, 14.3, 11.9],
        thermalState: "nominal",
      }
    : null,
  otherApps: params.has("resource-pressure")
    ? [{ name: "Zeros Alpha", processCount: 4, cpuPercent: 6.4, memoryBytes: 350 * 1024 ** 2 }]
    : [],
  totals: { all: resourceTotals, excludingTerminals: resourceTotals },
  processes: params.has("resource-pressure")
    ? [
        { id: "main", pid: 100, parentPid: null, name: "Main", kind: "main", cpuPercent: 0.3, memoryBytes: 397 * 1024 ** 2, peakCpuPercent: 1, peakMemoryBytes: 397 * 1024 ** 2, terminal: false },
        { id: "renderer", pid: 200, parentPid: null, name: "Renderer", kind: "renderer", cpuPercent: 21, memoryBytes: 1.2 * 1024 ** 3, peakCpuPercent: 155, peakMemoryBytes: 2.1 * 1024 ** 3, terminal: false },
        { id: "engine", pid: 300, parentPid: 100, name: "Engine", kind: "sidecar", cpuPercent: 18, memoryBytes: 430 * 1024 ** 2, peakCpuPercent: 26, peakMemoryBytes: 494 * 1024 ** 2, terminal: false },
        { id: "supervisor", pid: 310, parentPid: 300, name: "Agent supervisor", kind: "helper", cpuPercent: 0, memoryBytes: 9 * 1024 ** 2, peakCpuPercent: 0, peakMemoryBytes: 9 * 1024 ** 2, terminal: false },
        { id: "codex", pid: 320, parentPid: 310, name: "Codex", kind: "agent", cpuPercent: 12, memoryBytes: 94 * 1024 ** 2, peakCpuPercent: 12, peakMemoryBytes: 94 * 1024 ** 2, terminal: false },
        { id: "shell", pid: 330, parentPid: 320, name: "zsh", kind: "process", cpuPercent: 0, memoryBytes: 3 * 1024 ** 2, peakCpuPercent: 0, peakMemoryBytes: 3 * 1024 ** 2, terminal: false },
        { id: "pnpm", pid: 340, parentPid: 330, name: "pnpm typecheck", kind: "process", cpuPercent: 0.4, memoryBytes: 60 * 1024 ** 2, peakCpuPercent: 1, peakMemoryBytes: 60 * 1024 ** 2, terminal: false },
        { id: "tsc", pid: 350, parentPid: 340, name: "tsc", kind: "process", cpuPercent: 98, memoryBytes: 3.9 * 1024 ** 3, peakCpuPercent: 104, peakMemoryBytes: 4.0 * 1024 ** 3, terminal: false },
        { id: "pty", pid: 360, parentPid: 300, name: "Terminal host", kind: "helper", cpuPercent: 0, memoryBytes: 14 * 1024 ** 2, peakCpuPercent: 0, peakMemoryBytes: 14 * 1024 ** 2, terminal: false },
      ]
    : [],
};
if (params.has("resource-pending-cpu")) {
  resourceSnapshot.processes = resourceSnapshot.processes.map((process) =>
    process.id === "tsc" ? { ...process, cpuPercent: 0, cpuSampled: false } : process);
  resourceSnapshot.totals.all = { ...resourceTotals, cpuPercent: 51.7 };
  resourceSnapshot.totals.excludingTerminals = resourceSnapshot.totals.all;
}
const agents = [
  {
    id: "claude",
    name: "Claude Code",
    version: "1.0.0",
    description: "",
    installed: true,
    authenticated: true,
  },
];
localStorage.setItem(
  "zeros.agent.registrySnapshot",
  JSON.stringify({ agents, at: Date.now() }),
);

Object.assign(window, {
  appSidebarSeedCloud: async () => {
    const { acceptOrganizationSnapshot } = await import("../features/team/team-store");
    const { setActiveOrganizationSelection } = await import("../features/team/active-team");
    const { controlPlane } = await import("../features/team/control-plane");
    const { acceptCloudWorkspaceDocument, cloudWorkspaceDocument, getCloudProjects, getCloudWorkspaceRows } = await import("../state/cloud-workspace-catalog");
    const { parseCloudWorkspaceKey } = await import("../platform/bridge/cloud-workspace-key");
    if (shortcutHarness) shortcutCloudRows = getCloudWorkspaceRows;
    const { notifyProjectsChanged, setWorkspaceRowsForTesting } = await import("../state/use-projects");
    const organizationId = "11111111-1111-4111-8111-111111111111";
    const otherOrganizationId = "44444444-4444-4444-8444-444444444444";
    const organizations = [organizationId, otherOrganizationId].map((id, index) => ({
      id, name: `Organization ${index + 1}`, slug: `organization-${index + 1}`, logo: null, isPersonal: false,
      role: "owner" as const, defaultTeamId: id, workspaceCapabilities: { local: true, cloud: true },
      teamCapabilities: { multiple: false as const, canCreate: false as const },
    }));
    const membership = { user: { id: "55555555-5555-4555-8555-555555555555", email: "fixture@example.test", displayName: "Fixture", staffRole: params.get("bots") === "engineer" ? "developer" as const : null }, organizations, teams: organizations };
    controlPlane.me = async () => membership;
    acceptOrganizationSnapshot(membership);
    const fixtures = [
      { id: "22222222-2222-4222-8222-222222222222", organizationId, name: "cloud-one" },
      { id: "33333333-3333-4333-8333-333333333333", organizationId, name: "cloud-two" },
      { id: "66666666-6666-4666-8666-666666666666", organizationId: otherOrganizationId, name: "cloud-other" },
    ];
    for (const fixture of fixtures) acceptCloudWorkspaceDocument({
      ...fixture, teamId: fixture.organizationId, createdBy: membership.user.id, placement: "cloud", status: "stopped", version: 1,
      error: null, createdAt: "2026-09-26T00:00:00Z", updatedAt: "2026-09-26T00:00:00Z", deletedAt: null,
      capabilities: { canWrite: true, canManage: true, canStart: true, startUnavailableReason: null, ...(shortcutHarness ? { designPreview: 1 as const } : {}) },
      repository: { forge: "github.com", owner: "example", name: fixture.name, revision: "refs/heads/main" },
      generation: { number: 1, architecture: "x86_64", resources: { cpuMillicores: 2000, memoryMiB: 4096, storageMiB: 20480 }, observedState: "stopped", lastObservedAt: null },
    });
    if (hoverCards || shortcutHarness) {
      const cloudChats = fixtures.map(fixture => ({
        ...chats[0],
        id: `cloud:${fixture.organizationId}:${fixture.id}:chat`,
        folder: `cloud://${fixture.organizationId}/${fixture.id}`,
        title: `${fixture.name} activity`,
      }));
      if (shortcutHarness) {
        for (const chat of [...cloudChats]) {
          cloudChats.push({ ...chat, id: `${chat.id}-second`, title: "Second chat" },
            { ...chat, id: `${chat.id}-third`, title: "Third chat" });
        }
      }
      useWorkspaceStore.setState(state => ({ chats: [...state.chats, ...cloudChats] }));
      for (const chat of cloudChats) useSessionsStore.getState().setSession(chat.id, {
        ...BLANK, cwd: chat.folder, transcriptState: "resident", messages: [{
          id: `${chat.id}-reply`, kind: "text", role: "agent",
          text: `Saved progress for ${chat.title}.`, createdAt: Date.now() - 60_000,
        }],
      });
      if (shortcutHarness) {
        for (const chat of cloudChats) {
          useSessionsStore.getState().setSession(chat.id, { ...BLANK, cwd: chat.folder,
            transcriptState: "resident", messages: shortcutMessages(chat.id) });
        }
      }
      // Run 11: a stop left cloud-one's last call unfinished, and a fresh
      // Untitled chat moved cloud-two's newest chat stamp.
      Object.assign(window, { appSidebarStaleCloudPreview: () => {
        const [one, two] = cloudChats;
        const slot = useSessionsStore.getState().sessions[one.id];
        useSessionsStore.getState().setSession(one.id, { ...BLANK, ...slot, messages: [...(slot?.messages ?? []), {
          id: `${one.id}-call`, kind: "tool", toolCallId: `${one.id}-call`, toolKind: "execute", status: "in_progress",
          title: "Running python3 -m unittest discover -s tools/run_checks", createdAt: Date.now() - 50_000, updatedAt: Date.now() - 50_000,
        }] });
        const untitled = { ...two, id: `${two.id}-untitled`, title: "Untitled", updatedAt: Date.now() };
        useWorkspaceStore.setState(state => ({ chats: [...state.chats, untitled] }));
        return { rowAt: two.updatedAt };
      } });
    }
    // Mirror the production catalog lifecycle into the shared read cache. The
    // fixture has no authenticated lifecycle controller or live cloud bridge.
    for (const project of getCloudProjects()) {
      setWorkspaceRowsForTesting(project.repoSlug, getCloudWorkspaceRows().filter(row => row.repoSlug === project.repoSlug));
    }
    notifyProjectsChanged();
    // Home and Customize stay; any other page lands on Create, which shows
    // the new owner's sidebar (Home has none since the icon rail).
    const landOwnerPage = () => {
      const current = useWorkspaceStore.getState().activePage;
      useWorkspaceStore.getState().dispatch({
        type: "SET_ACTIVE_PAGE",
        page: current === "dashboard" || current === "customize" ? current : "create",
      });
    };
    setActiveOrganizationSelection(organizationId, false);
    landOwnerPage();
    Object.assign(window, { appSidebarSelectOwner: (id: string | null) => {
      setActiveOrganizationSelection(id, id === null);
      landOwnerPage();
    }, appSidebarSetCloudStatus: (key: string, status: string, more?: Partial<CloudWorkspaceDocument>) => {
      const prior = cloudWorkspaceDocument(parseCloudWorkspaceKey(key)!)!;
      acceptCloudWorkspaceDocument({ ...prior, ...more, status, version: prior.version + 1, updatedAt: new Date().toISOString(),
        generation: { ...prior.generation, observedState: status } } as CloudWorkspaceDocument);
    } });
    return { organizationId, otherOrganizationId, keys: fixtures.map(fixture => `cloud://${fixture.organizationId}/${fixture.id}`),
      projectIds: getCloudProjects().map(project => project.id) };
  },
  appSidebarRequests: requests,
  appSidebarSetMemory: (bytes: number) => {
    resourceSnapshot.totals = {
      all: { ...resourceSnapshot.totals.all, memoryBytes: bytes },
      excludingTerminals: resourceSnapshot.totals.excludingTerminals,
    };
  },
  __ZEROS_NATIVE__: {
    localDevelopment: params.has("internal"),
    on: (name: string, handler: (payload: unknown) => void) => {
      if (name === "workspace-clone-progress") showClone = handler;
      return () => { if (showClone === handler) showClone = () => {}; };
    },
    invoke: async (op: string, invokeParams?: Record<string, unknown>) => {
      if (op === "workspace_clone_list") return [];
      if (op === "workspace_clone_forget") return;
      if (clonePreview && op === "workspace_clone_cancel") return stopClone();
      if (clonePreview && op === "workspace_clone") return new Promise((resolve, reject) => {
        stopClone = () => reject(new Error("NativeCommandError(CLONE_CANCELLED): Cancelled"));
        Object.assign(window, {
          cloneProgress: (progress: unknown) => showClone({ id: invokeParams?.id, progress }),
          cloneDone: () => resolve({ repoRoot: "/Users/you/code/city-maps", defaultBranch: "main" }),
          cloneTimeout: (code = "CLONE_TIMEOUT") => reject(new Error(`NativeCommandError(${code}): Failed`)),
        });
      });
      requests.push({ op, params: invokeParams });
      if (textFiles && op === "read_file") return readTextFile(String(invokeParams?.path));
      if (params.has("bots")) {
        if (op === "auth_get_access_token") return { access_token: "synthetic-bots-session" };
        if (op === "auth_get_session_user") {
          const userId = "55555555-5555-4555-8555-555555555555";
          return { sub: userId, accountId: userId, email: "fixture@example.test", name: "Fixture", provider: "workos" };
        }
      }
      if (createFlow && op === "workspace_inspect_folder")
        return { isRepo: true, isWorktree: false, hasCommits: true, originUrl: projects.find(project => project.repoRoot === invokeParams?.path)?.originUrl ?? null };
      if (op === "process_metrics_snapshot") return structuredClone(resourceSnapshot);
      if (op === "process_diagnostics_report")
        return {
          text: "# Zeros diagnostics report\n## Recent app logs (secret-scrubbed JSONL, newest last)\n",
          logCharacters: 120,
        };
      return null;
    },
  },
});

const { setActiveBridge } = await import("../platform/bridge/active-bridge");
const fixtureBridge = {
  executionIdentity: { kind: "local", sidecar: "active" },
  status: "connected",
  onStatusChange: () => () => {},
  onMessage: () => () => {},
  on: () => () => {},
  request: async (message: {
    op: string;
    params?: Record<string, unknown>;
  }) => {
    requests.push(message);
    let result: unknown = {};
    if (baseRetry && message.op === "workspace.baseRefresh") {
      if (message.params?.retry && baseRetry === "has-work") behind = 3;
      result = message.params?.retry && baseRetry !== "offline" ? { state: baseRetry }
        : { state: "failed", days: 3, name: "atlanta", branch: "main" };
    }
    if (baseRetry && message.op === "git.status") {
      result = { staged: [], unstaged: [], untracked: [], conflicted: [], conflictState: null,
        summary: { branch: "zeros/atlanta", base: { ref: "origin/main", ahead: 0, behind } } };
    }
    if (baseRetry && message.op === "git.changeCounts") result = { all: 0, staged: 0, unstaged: 0, uncommitted: 0 };
    if (shortcutHarness && message.op === "git.status") {
      result = { staged: [], unstaged: [], untracked: [], conflicted: [], conflictState: null };
    }
    if (shortcutHarness && message.op === "file.tree") result = { files: Object.keys(textFiles ?? {}) };
    if (message.op === "file.search") result = searchTextFiles(message.params ?? {});
    if (textFiles && message.op === "file.read") result = readTextFile(String(message.params?.path));
    if (shortcutHarness && message.op === "git.diff") result = { diff: "" };
    if (shortcutHarness && message.op === "git.log") result = { commits: [] };
    if (shortcutHarness && message.op === "design.listDirectories") {
      result = { directories: [], target: { directory: "design", exists: false } };
    }
    if (shortcutHarness && message.op === "design.status") {
      result = { conflicts: [], paused: false, operation: null };
    }
    if (shortcutHarness && message.op === "workspace.rename") {
      const index = rows.findIndex(row => row.id === message.params?.workspaceId);
      if (index < 0 || typeof message.params?.title !== "string") throw new Error("Invalid fixture workspace rename");
      const { title } = message.params;
      rows[index] = { ...rows[index], title };
      result = { ok: true, title };
    }
    if (removal && message.op === "project.removalWorkspaces")
      result = { workspaces: rows.filter(row => row.repoRoot === message.params?.repoRoot) };
    if (removal && message.op === "project.removalChanges") {
      const boston = message.params?.workspaceId === "ws-boston";
      if (removal === "unknown" && boston) throw new Error("Unavailable");
      if (removal === "slow" && boston) await new Promise(resolve => setTimeout(resolve, 6500));
      result = { uncommitted: removal === "many" || removal === "single" ? 1 : boston && removal !== "clean" ? 2 : 0 };
    }
    if (removal && message.op === "workspace.deleteFromRepository") {
      const index = rows.findIndex(row => row.id === message.params?.workspaceId && row.repoRoot === message.params?.expectedRepoRoot);
      if (index < 0) throw new Error("Wrong checkout");
      rows.splice(index, 1);
    }
    if (message.op === "workspace.list") {
      if (deferDashboardArchives && message.params?.archived === true)
        await new Promise<void>((resolve, reject) => pendingDashboardArchives.push({ resolve, reject }));
      if (failDashboardArchives && message.params?.archived === true)
        throw new Error("Archive list unavailable");
      const slug = message.params?.repoSlug;
      result = {
        workspaces:
          // The shortcut fixture also navigates cloud rows. Revalidation must
          // return those same rows instead of clearing their seeded cache.
          [...rows, ...shortcutCloudRows()].filter((row) => (!slug || row.repoSlug === slug) &&
            (message.params?.archived === true ? row.archivedAt != null : row.archivedAt == null)),
      };
    }
    if (createFlow && message.op === "workspace.prepareCreate") {
      const number = ++createdCount, repoSlug = String(message.params?.repoSlug);
      result = { workspaceId: `ws-created-${number}`, path: `/fixture/workspaces/created-${number}`, repoSlug, branch: `zeros/created-${number}`, number };
    }
    if (createFlow && message.op === "workspace.create") {
      const failure = await new Promise<string | undefined>(resolve => heldCreates.push(resolve));
      if (failure) return { type: "WORKSPACE_ERROR", op: message.op, code: "VALIDATION_FAILED", message: failure };
      const { preparedId, preparedBranch, repoRoot, repoSlug } = message.params as Record<string, string>;
      const row = { ...rows[0], id: preparedId, branch: preparedBranch, repoRoot, repoSlug, title: null, createdAt: Date.now(), lastActiveAt: null,
        path: `/fixture/workspaces/${preparedId.replace("ws-", "")}` } as Workspace;
      rows.push(row);
      result = { ...row, status: "created" };
    }
    if (archiveFlow && ["workspace.archive", "workspace.restore"].includes(message.op)) {
      const id = String(message.params?.workspaceId);
      const index = rows.findIndex(row => row.id === id);
      if (index < 0) throw new Error("Unknown fixture workspace");
      if (pendingArchives.has(id)) throw new Error(`Workspace ${id} is already being archived`);
      const refusal = message.op === "workspace.archive"
        ? await new Promise<Record<string, unknown> | undefined>(resolve => pendingArchives.set(id, resolve)) : undefined;
      pendingArchives.delete(id);
      if (refusal) return { type: "WORKSPACE_ERROR", op: message.op, code: "VALIDATION_FAILED", message: "Refused", context: refusal };
      rows[index] = { ...rows[index], ...(message.op === "workspace.archive"
        ? { archivedAt: Date.now(), present: false } : { archivedAt: null, present: true }) };
      return { type: "WORKSPACE_RESPONSE", result: message.op === "workspace.restore"
        ? { workspace: rows[index], restoredAt: Date.now(), path: rows[index].path, branch: rows[index].branch, conflicts: [], adaptations: [] }
        : { workspace: rows[index], archivedAt: rows[index].archivedAt, stashRef: null } };
    }
    if (message.op === "workspace.setStatus" && holdStatuses) {
      const refusal = await new Promise<string | undefined>((resolve) => heldStatuses.push(resolve));
      if (refusal) return { type: "WORKSPACE_ERROR", op: message.op, code: "CLOUD_V2_UNSUPPORTED", message: refusal };
    }
    if (params.has("dashboard") && ["workspace.archive", "workspace.restore", "workspace.setStatus"].includes(message.op)) {
      const index = rows.findIndex(row => row.id === message.params?.workspaceId);
      if (index < 0) throw new Error("Unknown fixture workspace");
      rows[index] = { ...rows[index],
        ...(message.op === "workspace.archive" ? { archivedAt: Date.now(), present: false } :
          message.op === "workspace.restore" ? { archivedAt: null, present: true } : { status: message.params?.status as Workspace["status"] }) };
      result = message.op === "workspace.restore"
        ? { workspace: rows[index], restoredAt: Date.now(), path: rows[index].path, branch: rows[index].branch, conflicts: [], adaptations: [] }
        : { workspace: rows[index], archivedAt: rows[index].archivedAt, stashRef: null };
    }
    if (params.has("dashboard") && message.op === "git.hasChanges") {
      const counts = changeLines[String(message.params?.workspaceId)];
      result = { hasChanges: !!counts && counts.additions + counts.deletions > 0 };
    }
    if (message.op === "git.changeLineCounts") {
      result = changeLines[String(message.params?.workspaceId)] ?? {
        additions: 0,
        deletions: 0,
      };
      if (deferChangeLines) {
        await new Promise<void>((resolve) => pendingChangeLines.push(resolve));
      }
    }
    if (hoverCards && message.op === "git.hasChanges") result = { hasChanges: true };
    if (hoverCards && message.op === "workspace.archive") {
      const row = rows.find(row => row.id === message.params?.workspaceId);
      result = { archivedAt: Date.now(), stashRef: null, ...(row ? { workspace: { ...row, archivedAt: Date.now() } } : {}) };
    }
    if (message.op === "workspace.runInfo")
      result = {
        actions: runningIds.has(String(message.params?.workspaceId))
          ? { dev: { state: "running" } }
          : {},
      };
    if (message.op === "settings.resolve")
      result = { effective: {}, sources: {}, warnings: [] };
    if (message.op === "settings.read")
      result = { doc: {}, text: "", exists: false };
    if (message.op === "git.listAllBranches")
      result = ["main", "feature/local"].map((name) => ({
        name,
        tipSha: "fixture-sha",
        lastCommitDate: 1,
        origin: "unknown",
        isCheckedOut: name === "main",
        worktreePath: null,
        prUrl: null,
      }));
    if (message.op === "git.repoBranchCatalog")
      result = {
        remotes: [],
        effectiveRemote: "origin",
        remoteExists: false,
        baseExplicit: false,
        effectiveBase: "main",
        detectedDefault: null,
        listedRemote: null,
        branchSource: "local",
        branches: [{ name: "main", lastCommitDate: 1 }],
      };
    return { type: "WORKSPACE_RESPONSE", result };
  },
} as unknown as RuntimeClient;
setActiveBridge(fixtureBridge);
// PR buttons and Dashboard recovery observe the provider's connection as well
// as the request singleton. Give those scenarios the connected Local transport.
const { BridgeProvider } = await import("../platform/bridge/use-bridge");
const { Fragment, useCallback, useEffect, useState } = await import("react");
const withBridge = !!baseRetry || hoverCards || createFlow || params.has("dashboard");
const FixtureBridgeProvider = withBridge ? BridgeProvider : Fragment;
if (withBridge) {
  const { RuntimeClient: FixtureRuntimeClient } = await import("../platform/bridge/ws-client");
  FixtureRuntimeClient.prototype.connect = async function () {
    (this as unknown as { setStatus(status: string): void }).setStatus("connected");
  };
  FixtureRuntimeClient.prototype.request = fixtureBridge.request;
}
if (textFiles) {
  // A cloud workspace has no machine here: its files come from the same stand-in.
  const { WorkspaceRuntimeClient } = await import("../platform/bridge/workspace-runtime-client");
  const client = WorkspaceRuntimeClient.prototype, request = client.request;
  client.request = function (this: typeof client, ...given: Parameters<typeof request>) {
    const { op } = given[0] as { op?: string };
    return (op === "file.search" || op === "file.read" ? fixtureBridge.request : request).apply(this, given);
  } as typeof request;
}

const { useWorkspaceStore } = await import("../state/store");
if (removal) useWorkspaceStore.getState().dispatch({ type: "OPEN_REPO_PAGE", projectId: projects[0].id, view: "paths" });
const { AppSidebar } = await import("../shell/app-sidebar");
const { useShellPage } = await import("../shell/use-shell-page");
const { useSidebarCollapsed } = await import("../shell/sidebar-collapsed");
const { useBothSidesToggle } = await import("../shell/both-sides");
const { ShellFrame } = await import("../shell/shell-frame");
const { sidebarPeekShown, useSidebarPeekPhase } = await import("../shell/sidebar-peek");
const { ShellTabStrip } = await import("../shell/shell-tab-strip");
const { useActiveWorkspace } = await import("../state/use-active-workspace");
const { useSessionsStore, BLANK } =
  await import("../features/agent/sessions-store");
// The real conversation column is opt-in (?conversation): it mounts the full
// transcript + composer tree, which the navigation checks do not need.
const ConversationPane = params.has("conversation") || shortcutHarness
  ? (await import("../shell/conversation/conversation-pane")).ConversationPane
  : null;
const WorkbenchPane = shortcutHarness
  ? (await import("../shell/workbench/workbench-pane")).WorkbenchPane : null;
const { selectWorkbench } = await import("../state/workspace-store");
const { ShortcutsPalette } = await import("../shell/shortcuts-palette");
const { CommandPaletteController } = await import("../shell/command-palette-controller");
const { useCommandPaletteHotkey } = await import("../shell/use-command-palette-hotkey");
const { FileSearch } = await import("../shell/file-search/file-search");
const { useFileSearchRequest } = await import("../shell/file-search/use-file-search-request");
const { useShortcutsHotkey } = await import("../shell/use-shortcuts-hotkey");
const { useArchiveWorkspaceHotkey } = await import("../shell/use-archive-workspace-hotkey");
const { DispatcherPage } = await import("../shell/dispatcher/dispatcher-modal");
// The real Settings page is opt-in (?settings) so navigation checks stay light.
const SettingsPage = params.has("settings")
  ? (await import("../features/settings/settings-page")).SettingsPage
  : null;
const { RepoPage } = await import("../features/repositories/repo-page");
const { DashboardPage } = await import("../features/dashboard/dashboard-page");
const { BotsPage, BotsSidebarSlot } = await import("../features/bots/bots-page");
const { AutomationsPage } = await import("../features/automations/automations-page");
const { CustomizePage } = await import("../features/agent-extensions/customize-page");
const { useProjects, notifyWorkspacesChanged } = await import("../state/use-projects");
const { AddProjectProvider, useAddProject } =
  await import("../shell/add-project-provider");
const { ActionsCtx } = await import("../features/agent/sessions-context");
const { AuthContext } = await import("../features/auth/auth-context");
const { TooltipProvider } = await import("../shared/ui/primitives/tooltip");
const { Toaster } = baseRetry || clonePreview ? await import("../shared/ui/primitives/elements/toast") : await import("sonner");
const { setHomeSidebarWidth } = await import("../shell/home-sidebar-width");
const { triggerGitRefresh } = await import("../shell/use-git-refresh-key");

// One saved chat per workspace, so opening a row restores a chat instead of
// spawning one through the (absent) agent runtime.
const chats = rows.map(
  (row) =>
    ({
      id: `chat-${row.id}`,
      folder: row.path,
      agentId: "claude",
      agentName: "Claude",
      model: null,
      effort: "high",
      title: hoverCards ? (row.id === "ws-atlanta" ? "Workspace overview and sidebar filters" : `Updates in ${String(row.branch).replace("zeros/", "")}`) : params.has("dashboard") ? ({
        "ws-atlanta": "Refine Home dashboard",
        "ws-boston": "Improve workspace startup",
        "ws-seville": "Add keyboard shortcuts",
        "ws-paris-mumbai-city-docs": "Polish repository icons",
        "ws-new-york": "Update release notes",
        "ws-archived": "Review pull request workflow",
        "ws-missing": "Recover workspace files",
      }[row.id] ?? row.branch.replace("zeros/", "")) : "Chat",
      createdAt: 1,
      updatedAt: hoverCards ? Date.now() - 29 * 60_000 : params.has("dashboard") ? row.lastActiveAt ?? row.createdAt : 1,
      archived: false,
      messages: [],
    }) as unknown as ChatThread,
);
if (shortcutHarness) {
  for (const chat of [...chats]) {
    chat.title = "First chat";
    chats.push({ ...chat, id: `${chat.id}-second`, title: "Second chat" },
      { ...chat, id: `${chat.id}-third`, title: "Third chat" });
  }
}
if (legacyMainFolder) {
  chats.push({ ...chats[0], id: "chat-legacy-main", folder: legacyMainFolder });
}
const saved = useWorkspaceStore.getState();
if (saved.chats.length === 0) {
  useWorkspaceStore.setState({ chats });
}
if (hoverCards) {
  for (const chat of chats) useSessionsStore.getState().setSession(chat.id, {
    ...BLANK, cwd: chat.folder, agentId: "claude", sessionId: `execution-${chat.id}`,
    transcriptState: "resident", messages: [{
      id: `${chat.id}-reply`, kind: "text", role: "agent",
      text: "Added filters and verified workspace switching. The latest changes are ready for review.",
      createdAt: chat.updatedAt,
    }],
  });
}

const sessions = {
  listAgents: async () => agents,
  getSession: (id: string) => useSessionsStore.getState().sessions[id],
  hydrateChat: async (id: string) => {
    if (hoverCards) requests.push({ op: "fixture.hydrateChat", params: { chatId: id } });
    if (!ConversationPane || useSessionsStore.getState().sessions[id]) return;
    useSessionsStore.getState().setSession(id, {
      ...BLANK,
      transcriptState: "resident",
      messages: shortcutHarness ? shortcutMessages(id) : [
        {
          id: `${id}-prompt`,
          kind: "text",
          role: "user",
          text: "Move the workspace navigation into a sidebar.",
          createdAt: 1,
        },
        {
          id: `${id}-reply`,
          kind: "text",
          role: "agent",
          text: [
            "The sidebar now lists every workspace under its repository.",
            "The transcript and the composer share one centred column.",
          ].join("\n\n"),
          createdAt: 2,
        },
      ],
    });
  },
  ensureSession: async () => {},
  prepareForSend: () => null,
  sendPrompt: async (chatId: string, text: string) => {
    if (hoverCards) requests.push({ op: "fixture.sendPrompt", params: { chatId, text } });
  },
  releaseQueue: () => {},
  setRetainedChatIds: () => {},
  loadIntoChat: async () => true,
  getCloseActivity: () => ({ running: false, queuedCount: 0 }),
} as unknown as SessionsActions;
const auth = {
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
} as AuthContextValue;
let syntheticInternalEligibility: import("../features/team/control-plane").Me | null = null;

if (params.has("organizations")) {
  const { accountPresentationOwner, bindAccountPresentationOwner } = await import("../platform/account-presentation-cache");
  const { acceptOrganizationSnapshot } = await import("../features/team/team-store");
  const { controlPlane } = await import("../features/team/control-plane");
  const { default: fixture } = await import("../../../../../scripts/__tests__/fixtures/organization-list.json");
  const organizations = fixture as import("../features/team/control-plane").OrganizationSummary[];
  const user = { sub: "navigation-account", email: "navigation@example.test", name: null, provider: "workos" as const };
  const me = { user: { id: user.sub, email: user.email, displayName: null, staffRole: null }, organizations, teams: organizations };
  const owner = accountPresentationOwner("https://api.example.test/v1", user.sub);
  bindAccountPresentationOwner(owner);
  if (params.has("cached-internal-eligibility")) {
    const { persistOrganizationPresentation } = await import("../features/team/organization-presentation-cache");
    persistOrganizationPresentation(owner, organizations, organizations[0]?.id ?? null);
    syntheticInternalEligibility = { ...me, user: { ...me.user, staffRole: "developer" } };
  } else {
    acceptOrganizationSnapshot(me);
  }
  controlPlane.me = async () => me;
  Object.assign(auth, { status: "authenticated", storedUser: user, userId: user.sub, email: user.email });
}

// ?personalCloud=pro|free: an account whose default organization's row offers
// cloud (CLOUD_V2_PERSONAL_CLOUD_ENABLED), with or without Pro.
if (params.has("personalCloud")) {
  const { accountPresentationOwner, bindAccountPresentationOwner } = await import("../platform/account-presentation-cache");
  const { acceptOrganizationSnapshot } = await import("../features/team/team-store");
  const { setActiveOrganizationSelection } = await import("../features/team/active-team");
  const { controlPlane } = await import("../features/team/control-plane");
  const { normalizeOrganizationSummary } = await import("../features/team/organization-summary");
  const seat = params.get("personalCloud") === "free" ? "free" as const : "pro" as const;
  const accountRows = [{ id: "99999999-9999-4999-8999-999999999999", slug: "ada", name: "Ada", logo: null, role: "owner" as const, isPersonal: true, isDefault: true,
    defaultTeamId: null, workspaceCapabilities: { local: true, cloud: true }, teamCapabilities: { multiple: false, canCreate: false }, seat }];
  const organizations = accountRows.map(normalizeOrganizationSummary);
  const user = { sub: "personal-cloud-account", email: "ada@example.test", name: "Ada", provider: "workos" as const };
  const me = { user: { id: user.sub, email: user.email, displayName: "Ada", staffRole: null }, capabilities: { createOrganization: seat === "pro", pro: seat === "pro" },
    organizations, teams: organizations };
  const owner = accountPresentationOwner("https://api.example.test/v1", user.sub);
  bindAccountPresentationOwner(owner);
  if (params.has("cached-internal-eligibility")) {
    const { persistOrganizationPresentation } = await import("../features/team/organization-presentation-cache");
    persistOrganizationPresentation(owner, organizations, organizations[0]?.id ?? null);
    syntheticInternalEligibility = { ...me, user: { ...me.user, staffRole: "developer" } };
  } else {
    acceptOrganizationSnapshot(me);
  }
  setActiveOrganizationSelection("local-personal", true);
  controlPlane.me = async () => me;
  Object.assign(auth, { status: "authenticated", storedUser: user, userId: user.sub, email: user.email });
}

let resolveDelayedInternalEligibility:
  | ((snapshot: import("../features/team/control-plane").Me) => void)
  | null = null;
if (params.has("cached-internal-eligibility")) {
  const { accountPresentationOwner, bindAccountPresentationOwner } =
    await import("../platform/account-presentation-cache");
  const { clearTeamStore, restoreOrganizationPresentation } = await import("../features/team/team-store");
  const accountId = params.has("organizations")
    ? "navigation-account"
    : params.has("personalCloud")
      ? "personal-cloud-account"
      : "cached-sidebar-account";
  bindAccountPresentationOwner(
    accountPresentationOwner("https://api.example.test/v1", accountId),
  );
  clearTeamStore();
  if (params.has("organizations") || params.has("personalCloud"))
    restoreOrganizationPresentation();
  localStorage.setItem(
    "zeros:sidebar-resource-summary:v1",
    JSON.stringify({
      version: 1,
      owner: {
        accountId,
        backendOrigin: "https://api.example.test",
      },
      showResourceSlot: true,
    }),
  );
  Object.assign(auth, {
    status: "authenticated",
    storedUser: {
      sub: accountId,
      email: accountId + "@example.test",
      name: "Cached sidebar fixture",
      provider: "workos" as const,
    },
    userId: accountId,
    email: accountId + "@example.test",
  });
}
if (params.has("delayed-internal-eligibility") || params.has("cached-internal-eligibility")) {
  const { controlPlane } = await import("../features/team/control-plane");
  controlPlane.me = () =>
    new Promise<import("../features/team/control-plane").Me>((resolve) => {
      resolveDelayedInternalEligibility = resolve;
    });
}

Object.assign(window, {
  dashboardReleaseArchives: (fail = false, keepDeferred = false) => {
    deferDashboardArchives = keepDeferred;
    for (const read of pendingDashboardArchives.splice(0))
      if (fail) read.reject(new Error("Archive list unavailable"));
      else read.resolve();
  },
  dashboardPendingArchiveReads: () => pendingDashboardArchives.length,
  dashboardFailArchives: (fail: boolean) => { failDashboardArchives = fail; },
  dashboardHoldStatuses: () => { holdStatuses = true; },
  dashboardAnswerStatus: (refusal?: string) => heldStatuses.shift()!(refusal),
  dashboardAddPending: async () => {
    const { beginPendingCreate } = await import("../state/pending-workspaces");
    return beginPendingCreate({ repoRoot: projects[0].repoRoot, repoSlug: projects[0].repoSlug, label: "Prepare integration tests" });
  },
  dashboardFinishPending: async (token: string) => {
    const { finishPendingCreate } = await import("../state/pending-workspaces");
    finishPendingCreate(token);
  },
  appSidebarFinishCreate: (failure?: string) => heldCreates.shift()!(failure),
  appSidebarArchivePending: (id: string) => pendingArchives.has(id),
  appSidebarFinishArchive: (id: string, refusal?: Record<string, unknown>) => pendingArchives.get(id)?.(refusal),
  appSidebarUpdateWorkspace: (id: string, patch: Partial<Workspace>) => {
    const index = rows.findIndex(row => row.id === id);
    if (index < 0) throw new Error("Unknown fixture workspace");
    rows[index] = { ...rows[index], ...patch };
    notifyWorkspacesChanged(rows[index].repoSlug);
  },
  // A deep link selects a workspace without moving focus.
  appSidebarOpenWorkspace: (id: string) => {
    const row = rows.find(row => row.id === id);
    if (!row) throw new Error("Unknown fixture workspace");
    useWorkspaceStore.getState().dispatch({ type: "OPEN_WORKSPACE", folder: row.path, repoRoot: row.repoRoot, chatId: null });
  },
  appSidebarRecordActivity: (id: string, at: number) => {
    const row = rows.find(row => row.id === id);
    if (row) useWorkspaceStore.getState().dispatch({ type: "RECORD_WORKSPACE_ACTIVITY", folder: row.path, at });
  },
  appSidebarUpdateChat: (workspaceId: string) =>
    useWorkspaceStore.getState().dispatch({ type: "TOUCH_CHAT", id: `chat-${workspaceId}` }),
  appSidebarSetWidth: setHomeSidebarWidth,
  appSidebarInternalEligibilityPending: () => resolveDelayedInternalEligibility !== null,
  appSidebarResolveSyntheticInternalEligibility: () => {
    const resolve = resolveDelayedInternalEligibility;
    if (!resolve) throw new Error("Synthetic Internal eligibility is not pending");
    resolveDelayedInternalEligibility = null;
    const current = syntheticInternalEligibility ?? {
      user: {
        id: params.has("cached-internal-eligibility")
          ? params.has("organizations")
            ? "navigation-account"
            : params.has("personalCloud")
              ? "personal-cloud-account"
              : "cached-sidebar-account"
          : "77777777-7777-4777-8777-777777777777",
        email: "synthetic-staff@example.test",
        displayName: "Synthetic staff",
        staffRole: null,
      },
      organizations: [],
      teams: [],
    };
    resolve({
      ...current,
      user: {
        ...current.user,
        staffRole: params.has("cached-internal-revoked") ? null : "developer",
      },
    });
  },
  appSidebarNavigate: (page: "customize" | "settings" | "dashboard" | "create") =>
    useWorkspaceStore.getState().dispatch({ type: "SET_ACTIVE_PAGE", page }),
  appSidebarSetChangeLines: (
    id: string,
    counts: { additions: number; deletions: number },
  ) => {
    changeLines[id] = counts;
    triggerGitRefresh(rows.find((row) => row.id === id)?.path);
  },
  appSidebarDeferChangeLines: () => {
    deferChangeLines = true;
  },
  appSidebarReleaseChangeLines: () => {
    deferChangeLines = false;
    for (const resolve of pendingChangeLines.splice(0)) resolve();
  },
  appSidebarState: () => {
    const state = useWorkspaceStore.getState();
    return {
      page: state.activePage,
      repoId: state.activeRepoId,
      createProjectId: state.createWorkspaceProjectId,
      filter: state.workspaceListFilter,
      folder: state.lastWorkspaceFolder,
      chatId: state.activeChatId,
      repoView: state.activeRepoId
        ? state.repoPageViewByProject[state.activeRepoId]
        : undefined,
      chats: state.chats.map((chat) => ({ id: chat.id, folder: chat.folder })),
      workbench: selectWorkbench(state),
    };
  },
});

function shortcutMessages(id: string) {
  return Array.from({ length: 4 }, (_, index) => [
    { id: `${id}-prompt-${index}`, kind: "text" as const, role: "user" as const,
      text: `User message ${index + 1}`, createdAt: index * 2 + 1 },
    { id: `${id}-reply-${index}`, kind: "text" as const, role: "agent" as const,
      text: index === 3 ? "Done." : Array.from({ length: 12 }, () =>
        "This assistant response keeps the next user message outside the viewport so keyboard navigation has a real scroll destination.").join("\n\n"),
      createdAt: index * 2 + 2 },
  ]).flat();
}

function ShortcutReference() {
  const [open, setOpen] = useState(false);
  const toggle = useCallback(() => setOpen(value => !value), []);
  useShortcutsHotkey(toggle);
  return <ShortcutsPalette open={open} onOpenChange={setOpen} />;
}

/** `?palette`: ⌘K, ⌘P and ⇧⌘F over the sidebar, mounted as in AppShell. */
function CommandReference({ revealWorkbench, toggleWorkbench }: { revealWorkbench: () => void; toggleWorkbench: () => void }) {
  const [open, setOpen] = useState<"commands" | "files" | "text" | null>(null);
  const toggle = (palette: "commands" | "files") => setOpen(value => value && value !== "text" ? null : palette);
  useCommandPaletteHotkey(() => toggle("commands"), () => toggle("files"));
  const textSearch = useFileSearchRequest(open === "text", useCallback(() => setOpen("text"), []));
  if (open === "text") return <FileSearch request={textSearch} revealWorkbench={revealWorkbench}
    onDismiss={() => setOpen(value => value === "text" ? null : value)} />;
  return open && <CommandPaletteController initialCategory={open === "files" ? "files" : "all"} onShowShortcuts={() => {}}
    onDismiss={() => setOpen(value => value === "text" ? value : null)}
    revealWorkbench={revealWorkbench} toggleWorkbench={toggleWorkbench} />;
}

if (baseRetry) {
  await sessions.hydrateChat(chats[0].id);
  useWorkspaceStore.getState().dispatch({
    type: "OPEN_WORKSPACE", folder: rows[0].path, repoRoot: rows[0].repoRoot, chatId: chats[0].id,
  });
}

function Harness() {
  useEffect(() => {
    if (!baseRetry) return;
    const row = rows[0];
    void import("../shell/workspace-base-toast").then(({ observeBaseRefresh }) =>
      observeBaseRefresh({ workspaceId: row.id, path: row.path, baseRefresh: "fixture" }));
  }, []);
  const [workbenchCollapsed, setWorkbenchCollapsed] = useState(false);
  const toggleWorkbench = useCallback(() => setWorkbenchCollapsed(value => !value), []);
  const { openProject, openGithubProject, quickStart } = useAddProject();
  useEffect(() => {
    if (clonePreview) openGithubProject({ placement: "local", url: "https://github.com/example/city-maps" });
  }, [openGithubProject]);
  const { projects: registered } = useProjects();
  const { activePage: page } = useShellPage();
  const activeRepoId = useWorkspaceStore((state) => state.activeRepoId);
  const createProjectId = useWorkspaceStore(
    (state) => state.createWorkspaceProjectId,
  );
  const folder = useWorkspaceStore((state) => state.lastWorkspaceFolder);
  const repoProject = registered.find((row) => row.id === activeRepoId);
  const { workspace: activeWorkspace } = useActiveWorkspace();
  useArchiveWorkspaceHotkey(activeWorkspace, page === "workspace");
  // Mirrors MainShellBody: the title bar, sidebar column and island panel.
  const collapsed = useSidebarCollapsed();
  // Home, Customize and Automations have no sidebar, as in MainShellBody.
  const sidebarAvailable = page !== "customize" && page !== "dashboard" && page !== "automations" && !(page === "repo" && !repoProject);
  const peeking = sidebarPeekShown(useSidebarPeekPhase());
  const revealWorkbench = useCallback(() => setWorkbenchCollapsed(false), []);
  useBothSidesToggle({
    available: { sidebar: sidebarAvailable, panel: page === "workspace" && !!WorkbenchPane },
    workbenchCollapsed, toggleWorkbench, revealWorkbench,
  });
  return (
    <div className="bg-nav-bg text-fg1 fixed inset-0 flex flex-col overflow-hidden font-sans text-sm">
      <Toaster />
      {shortcutHarness && <ShortcutReference />}
      {params.has("palette") && <CommandReference revealWorkbench={revealWorkbench} toggleWorkbench={toggleWorkbench} />}
      <ShellFrame
        sidebar={<>
          <AppSidebar hidden={page === "settings" || page === "bots" || ((collapsed || !sidebarAvailable) && !peeking)} />
          <BotsSidebarSlot active={page === "bots"} />
        </>}
        sidebarNavActive={page === "settings"}
        sidebarAvailable={sidebarAvailable}
        tabStrip={<ShellTabStrip />}
      >
      <main
        className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
        data-harness-page={page}
      >
        {page === "bots" ? (
          <BotsPage active />
        ) : page === "automations" ? (
          <AutomationsPage active />
        ) : page === "customize" ? (
          <div className="absolute inset-0 flex min-h-0 min-w-0">
            <CustomizePage surfaceActive />
          </div>
        ) : page === "create" ? (
          <DispatcherPage
            active
            initialProjectId={createProjectId}
            onOpenProject={openProject}
            onOpenGithubProject={openGithubProject}
            onQuickStart={quickStart}
          />
        ) : page === "repo" && repoProject ? (
          <RepoPage project={repoProject} />
        ) : page === "dashboard" ? (
          <DashboardPage />
        ) : page === "settings" && SettingsPage ? (
          <SettingsPage />
        ) : page === "workspace" && ConversationPane ? (
          <div className="flex min-h-0 min-w-0 flex-1">
            <ConversationPane
              workspace={activeWorkspace}
              workbenchCollapsed={!WorkbenchPane || workbenchCollapsed}
              onToggleWorkbench={toggleWorkbench}
            />
            {WorkbenchPane && <WorkbenchPane collapsed={workbenchCollapsed} onToggleWorkbench={toggleWorkbench} />}
          </div>
        ) : page === "workspace" ? (
          <>
            <div className="border-border1 flex h-10 shrink-0 items-center border-b px-3 text-xs">
              Chat · {folder}
            </div>
            <div className="text-fg2 p-6">Workspace {folder}</div>
          </>
        ) : (
          <div className="p-6">{page}</div>
        )}
      </main>
      </ShellFrame>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <AuthContext.Provider value={auth}>
    <FixtureBridgeProvider>
    <ActionsCtx.Provider value={sessions}>
      <TooltipProvider>
        <AddProjectProvider>
          <Harness />
        </AddProjectProvider>
      </TooltipProvider>
    </ActionsCtx.Provider>
    </FixtureBridgeProvider>
  </AuthContext.Provider>,
);
