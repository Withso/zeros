// Real shell and Drive tab with in-memory engine replies.
import "../../../../../styles/zeros-tokens.css";
import "../../../../../styles/semantic-tokens.css";
import "../../../../../styles/globals.css";
import "./isolated-editor-drafts";
import { createRoot } from "react-dom/client";
import type { DriveFile, DriveOperations, DrivePreview, DriveUpload, DriveVersion } from "../platform/drive";
import type { Workspace } from "../platform/git";
import type { RuntimeClient } from "../platform/bridge/ws-client";
import type { SessionsActions } from "../features/agent/sessions-context";
import type { AuthContextValue } from "../features/auth/auth-context";
import type { ChatThread } from "../state/store";
import type { Project } from "../state/projects-store";

const params = new URLSearchParams(location.search);
const scene = params.get("scene") ?? "list";
if (scene !== "restart") localStorage.clear();
const MIN = 60_000,
  HOUR = 60 * MIN,
  DAY = 24 * HOUR;
const now = Date.now();
const projects: Project[] = [
  ["lantern", "Lantern"],
  ["harbor", "Harbor"],
  ["field-notes", "Field notes"],
].map(([slug, name], index) => ({
  id: `project-${slug}`,
  name: name!,
  repoRoot: `/fixture/${slug}`,
  repoSlug: slug!,
  originUrl: `https://github.com/example/${slug}.git`,
  isGitRepository: true,
  addedAt: index + 1,
}));
localStorage.setItem("zeros-projects-v1", JSON.stringify(projects));
Object.defineProperty(navigator, "platform", { value: params.has("windows") ? "Win32" : "MacIntel" });
localStorage.setItem("zeros.internalFeatures", JSON.stringify({ drive: params.has("windows") }));
const rows: Workspace[] = (
  [
    ["lantern", "oslo", "Shorten the sign-up", "in-progress", 24 * MIN],
    ["lantern", "lisbon", "Compare trip prices", "in-review", 3 * HOUR],
    ["lantern", "kyoto", "Offline maps", "in-progress", DAY],
    ["harbor", "quito", "Berth calendar", "backlog", 2 * DAY],
    ["field-notes", "tunis", "Import old notes", "done", 4 * DAY],
  ] as const
).map(
  ([slug, name, title, status, age]) =>
    ({
      id: `ws-${name}`,
      repoSlug: slug,
      repoRoot: `/fixture/${slug}`,
      branch: `zeros/${name}`,
      baseBranch: "main",
      path: `/fixture-workspaces/${slug}/${name}`,
      status,
      createdAt: now - age - DAY,
      archivedAt: null,
      stashRef: null,
      prNumber: null,
      prState: null,
      prUrl: null,
      agentId: null,
      lastActiveAt: now - age,
      present: true,
      title,
    }) as unknown as Workspace,
);

const file = (path: string, bytes: number, age: number, who: string, versions = 1, chat?: string): DriveFile => ({
  fileId: `file:${path}`,
  versionId: `version:${path}`,
  path,
  bytes,
  when: now - age,
  who,
  versions,
  chatId: chat ? `chat-ws-${chat}` : null,
});
const pinned = [file("MEMORY.md", 640, 24 * MIN, "claude", 6, "oslo"), file("AGENTS.md", 2_180, 6 * DAY, "person", 3)];
const files = [
  file("results/sign-up-test.csv", 48_200, 41 * MIN, "codex", 2, "lisbon"),
  file("notes/launch-plan.md", 6_900, 2 * HOUR, "person", 5),
  file("logs/price-checks.log", 1_240, 5 * HOUR, "claude", 3, "lisbon"),
  file("pictures/sign-up-dark.png", 1_340_000, DAY + 2 * HOUR, "cursor", 1, "oslo"),
  file("pictures/sign-up-light.png", 1_290_000, DAY + 2 * HOUR + 4 * MIN, "cursor", 1, "oslo"),
  file("notes/interview-questions.md", 2_750, DAY + 6 * HOUR, "person", 2),
  file("research/trip-prices.csv", 91_300, 9 * DAY, "codex", 4, "lisbon"),
  file("Brand guide.pdf", 4_800_000, 12 * DAY, "person"),
];
const deleted = (
  path: string,
  bytes: number,
  age: number,
  who: string,
  groupId: string,
  groupCount = 1,
): DriveFile => ({ ...file(path, bytes, age, who), groupId, groupCount, until: now - age + 30 * DAY });
let bin = [
  ...(scene === "many" ? [deleted("results/run-01.csv", 612_000, 12 * MIN, "codex", "many", 34)] : []),
  deleted("notes/old-plan.md", 5_100, 2 * DAY, "person", "one"),
  deleted("results/sign-up-test-draft.csv", 44_900, 8 * DAY, "codex", "two"),
];
let all = [...pinned, ...files];
if (scene === "restart")
  all.push(...Array.from({ length: 75 }, (_, i) => file("notes/test-" + i + ".txt", 1, HOUR, "person")));

const memory = (lines: string[]) =>
  `# Memory\n\nWhat every agent should know about Lantern.\n\n${lines.map((line) => `- ${line}`).join("\n")}\n`;
const facts = [
  "The app is called Lantern. Its first name was Compass.",
  "Prices are compared in euros. The price list is `research/trip-prices.csv`.",
  "Sign-up asks for an email address only. Name and home airport come later.",
  "The map tiles are cached for seven days, so a new style shows up late.",
  "Test the sign-up on a small window first. That is where it broke twice.",
];
const memories = [
  facts,
  facts.slice(0, 4),
  [facts[0]!, facts[1]!, "Sign-up asks for a name and an email address.", facts[3]!],
  [facts[0]!, facts[1]!, "Sign-up asks for a name and an email address."],
  [facts[0]!, "Prices are compared in dollars."],
  ["The app is called Compass."],
].map(memory);
const version = (
  id: string,
  number: number,
  kind: DriveVersion["kind"],
  bytes: number,
  age: number,
  who: string,
  chat?: string,
): DriveVersion => ({
  versionId: id,
  number,
  kind,
  bytes,
  when: now - age,
  who,
  chatId: chat ? `chat-ws-${chat}` : null,
});
const histories: Record<string, DriveVersion[]> = {
  "file:MEMORY.md": [
    version("version:MEMORY.md", 6, "saved", memories[0]!.length, 24 * MIN, "claude", "oslo"),
    version("memory-5", 5, "saved", memories[1]!.length, 3 * HOUR, "codex", "lisbon"),
    version("memory-4", 4, "saved", memories[2]!.length, DAY, "claude", "kyoto"),
    version("memory-3", 3, "saved", memories[3]!.length, 2 * DAY, "person"),
    version("memory-2", 2, "saved", memories[4]!.length, 5 * DAY, "cursor", "oslo"),
    version("memory-1", 1, "saved", memories[5]!.length, 12 * DAY, "claude", "lisbon"),
  ],
  "file:logs/price-checks.log": [
    {
      ...version("version:logs/price-checks.log", 3, "added", 1_240, 5 * HOUR, "claude", "lisbon"),
      contributors: [
        { who: "claude", chatId: "chat-ws-lisbon", bytes: 760 },
        { who: "codex", chatId: "chat-ws-kyoto", bytes: 410 },
        { who: "person", chatId: null, bytes: 70 },
      ],
    },
    version("log-2", 2, "saved", 640, DAY, "codex", "kyoto"),
    version("log-1", 1, "saved", 210, 3 * DAY, "claude", "lisbon"),
  ],
  "file:pictures/sign-up-dark.png": [
    version("version:pictures/sign-up-dark.png", 1, "saved", 1_340_000, DAY + 2 * HOUR, "cursor", "oslo"),
  ],
};
const log =
  Array.from(
    { length: 14 },
    (_, index) =>
      `2026-12-${String(16 + index).padStart(2, "0")} 08:00  ${["Lisbon", "Oslo", "Kyoto"][index % 3]}  ${212 + index * 7} EUR  ${index % 4 ? "unchanged" : "changed"}`,
  ).join("\n") + "\n";
function preview(versionId: string): DrivePreview {
  const at = histories["file:MEMORY.md"]!.findIndex((entry) => entry.versionId === versionId);
  const text = (path: string, content: string): DrivePreview => ({
    kind: "text",
    path,
    versionId,
    content,
    bytes: content.length,
    media: { mimeType: "text/plain", version: "1" },
  });
  if (texts.has(versionId)) return text(all.find((f) => f.versionId === versionId)?.path ?? "", texts.get(versionId)!);
  if (at >= 0) return text("MEMORY.md", memories[at]!);
  if (versionId.startsWith("log-") || versionId.endsWith(".log"))
    return text("logs/price-checks.log", log.slice(0, versionId === "log-2" ? 400 : undefined));
  if (versionId.endsWith(".png"))
    return {
      kind: "image",
      path: versionId.slice(8),
      versionId,
      bytes: 1_340_000,
      media: { mimeType: "image/png", version: "1" },
    };
  return versionId.endsWith(".pdf")
    ? {
        kind: "binary",
        path: "Brand guide.pdf",
        versionId,
        bytes: 1,
        media: { mimeType: "application/pdf", version: "1" },
      }
    : text(versionId.slice(8), "Lantern\n");
}
const uploads: DriveUpload[] =
  scene === "exists"
    ? [
        {
          source: "/Users/sam/Desktop/launch-plan.md",
          path: "launch-plan.md",
          code: "taken",
          versionId: "version:notes/launch-plan.md",
        },
      ]
    : [
        { source: "/Users/sam/Desktop/flights.csv", path: "flights.csv" },
        { source: "/Users/sam/Desktop/server.txt", path: "server.txt", code: "key" },
        { source: "/Users/sam/Desktop/screen-recording.mov", path: "screen-recording.mov", code: "size" },
      ];

/** The picture an agent saved: a made-up sign-up screen. */
const picture = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800" viewBox="0 0 1200 800" font-family="Inter,Arial,sans-serif"><rect width="1200" height="800" fill="black"/><circle cx="980" cy="120" r="260" fill="midnightblue"/><circle cx="1040" cy="90" r="120" fill="sandybrown"/><g transform="translate(130 200)"><text y="40" fill="white" font-size="54" font-weight="700">Lantern</text><text y="92" fill="silver" font-size="26">Trips that light up your week.</text><rect y="150" width="460" height="64" rx="12" fill="black" stroke="dimgray"/><text x="24" y="190" fill="gray" font-size="22">you@example.com</text><rect y="236" width="460" height="64" rx="12" fill="sandybrown"/><text x="230" y="277" fill="black" font-size="24" font-weight="600" text-anchor="middle">Start</text></g></svg>',
)}`;
Object.assign(window, {
  __ZEROS_NATIVE__: {
    localDevelopment: false,
    on: () => () => {},
    pathForFile: (dropped: File) => `/Users/sam/Desktop/${dropped.name}`,
    invoke: async (op: string) => (op === "workspace_clone_list" ? [] : op === "file_media_open" ? picture : null),
  },
});

type Answers = {
  [K in keyof DriveOperations as `drive.${K}`]?: (params: DriveOperations[K][0]) => DriveOperations[K][1];
};

const texts = new Map<string, string>();
const folders = new Set<string>();
if (scene === "deep") {
  folders.add("notes/planning");
  const latest = file("notes/planning/quarterly/report.md", 24, 7000, "person");
  all.push(latest);
  histories[latest.fileId] = [version(latest.versionId, 1, "saved", latest.bytes, 7000, "person")];
}
const main = projects[0]!.id;
const parent = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
const name = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const paths = () => [...new Set([...folders, ...all.map((f) => parent(f.path)).filter(Boolean)])];
function remove(selected: DriveFile[], groupFolder?: string) {
  const groupId = crypto.randomUUID();
  bin = [...selected.map((f) => ({ ...f, groupId, groupFolder, groupCount: selected.length })), ...bin];
  all = all.filter((f) => !selected.includes(f));
  return { count: selected.length, groupId };
}
let cancel = params.has("cancel");
const driveAnswers: Answers = {
  "drive.drives": () => ({
    drives:
      scene === "all"
        ? [
            {
              id: main,
              kind: "project",
              name: "Lantern",
              owner: "Lantern",
              files: 15,
              bytes: 7_600_000,
              changed: now - 24 * MIN,
            },
            {
              id: "private",
              kind: "private",
              name: "Your drive",
              owner: "",
              files: 1,
              bytes: 6_300,
              changed: now - 3 * DAY,
            },
            {
              id: "mine",
              kind: "project-private",
              name: "Your drive in Lantern",
              owner: "Lantern",
              files: 0,
              bytes: 0,
              changed: null,
            },
            { id: "bot", kind: "bot", name: "Pip", owner: "Pip", files: 2, bytes: 82_900, changed: now - HOUR },
            {
              id: "org",
              kind: "organization",
              name: "Northwind",
              owner: "Northwind",
              files: 2,
              bytes: 2_904_000,
              changed: now - 9 * DAY,
              limit: 10_000_000_000,
            },
          ]
        : (scene === "none" ? [] : projects).map(({ id, name }) => ({
            id,
            name,
            owner: name,
            kind: "project",
            files: id === main ? all.length : 0,
            bytes: id === main ? all.reduce((n, f) => n + f.bytes, 0) : 0,
            changed: id === main ? now - 24 * MIN : null,
          })),
  }),
  "drive.folder": ({ id, folder, after }) => ({
    folders:
      id === main && !after
        ? paths()
            .filter((p) => parent(p) === folder)
            .sort()
            .map((path) => ({ path, files: all.filter((f) => f.path.startsWith(path + "/")).length }))
        : [],
    files: id === main
      ? all.filter((f) => parent(f.path) === folder)
          .slice(after ? 1 : 0, scene === "deep" && folder === "notes" && !after ? 1 : undefined)
      : [],
    after: scene === "deep" && folder === "notes" && !after ? "second" : null,
  }),
  "drive.find": ({ search }) => {
    if (cancel) {
      cancel = false;
      return { cancelled: true, hits: [], more: false };
    }
    return {
      hits: [
        ...all.map((f) => ({ id: main, path: f.path, kind: "file" as const })),
        ...paths().map((path) => ({ id: main, path, kind: "folder" as const })),
      ].filter((h) => h.path.toLowerCase().includes(search.toLowerCase())),
      more: false,
    };
  },
  "drive.bin": () => ({ files: bin, more: false }),
  "drive.delete": ({ files }) => ({
    ...remove(all.filter((f) => files.some((t) => t.fileId === f.fileId))),
    skipped: [],
  }),
  "drive.deleteFolder": ({ folder }) => {
    folders.delete(folder);
    return {
      ...remove(
        all.filter((f) => f.path.startsWith(folder + "/")),
        folder,
      ),
      kept: false,
      skipped: 0,
    };
  },
  "drive.undoDelete": ({ groupId }) => {
    const restored = bin.filter((f) => f.groupId === groupId);
    bin = bin.filter((f) => f.groupId !== groupId);
    all.push(...restored);
    return { count: restored.length, besideCount: 0, beside: [] };
  },
  "drive.rename": ({ path, name: label }) => {
    const next = path.slice(0, -name(path).length) + label;
    if (folders.delete(path)) folders.add(next);
    all = all.map((f) =>
      f.path === path || f.path.startsWith(path + "/") ? { ...f, path: next + f.path.slice(path.length) } : f,
    );
    return { path: next, count: 1 };
  },
  "drive.create": ({ path, kind }) => {
    if (kind === "folder") {
      folders.add(path);
      return { path };
    }
    const created = file(path, 0, 0, "person");
    all.push(created);
    texts.set(created.versionId, "");
    return { file: created, path };
  },
  "drive.save": ({ base, text }) => {
    const f = all.find((f) => f.versionId === base)!;
    const saved = { ...f, versionId: crypto.randomUUID(), when: Date.now(), bytes: text.length, who: "person" };
    texts.set(saved.versionId, text);
    all = all.map((x) => (x === f ? saved : x));
    histories[f.fileId] = [{ ...saved, kind: "saved", number: f.versions + 1 }, ...(histories[f.fileId] ?? [])];
    return { file: saved };
  },
  "drive.upload": () => ({ results: uploads }),
  "drive.history": ({ fileId }) => ({
    versions: histories[fileId] ?? [version(`version:${fileId.slice(5)}`, 1, "saved", 1, HOUR, "person")],
    before: null,
  }),
  "drive.restore": () => ({ file: pinned[0]! }),
  "drive.read": ({ versionId }) => preview(versionId),
};
const answers: Record<string, (params: Record<string, unknown>) => unknown> = {
  ...Object.fromEntries(
    Object.entries(driveAnswers).map(([op, answer]) => [
      op,
      (given: Record<string, unknown>) => ({ available: true, ...(answer as (value: unknown) => object)(given) }),
    ]),
  ),
  "workspace.list": (given) => ({
    workspaces: given.archived === true ? [] : rows.filter((row) => !given.repoSlug || row.repoSlug === given.repoSlug),
  }),
  "git.status": () => ({ staged: [], unstaged: [], untracked: [], conflicted: [], conflictState: null }),
  "git.changeCounts": () => ({ all: 2, uncommitted: 2, staged: 0, unstaged: 2 }),
  "git.diff": () => ({ diff: "" }),
  "git.log": () => ({ commits: [] }),
  "file.tree": () => ({ files: [] }),
  "settings.resolve": () => ({ effective: {}, sources: {}, warnings: [] }),
  "settings.read": () => ({ doc: {}, text: "", exists: false }),
  "git.changeLineCounts": () => ({ additions: 0, deletions: 0 }),
  "workspace.runInfo": () => ({ actions: {} }),
};
const { RuntimeClient: Client } = await import("../platform/bridge/ws-client");
const { setActiveBridge } = await import("../platform/bridge/active-bridge");
const requests: { op: string; params: unknown; placement: string }[] = [];
const failures = new Set<string>();
const { refreshDrive } = await import("../features/drive/drive-data");
Object.assign(window, { __drive: { requests: () => requests, failures, refreshDrive } });
const failOnce = new Set(params.getAll("fail"));
if (params.has("fail-save")) failOnce.add("drive.save");
const request = async function (this: RuntimeClient, message: { op: string; params?: Record<string, unknown> }) {
  if (message.op?.startsWith("drive.")) requests.push({ op: message.op, params: message.params, placement: this.executionIdentity.kind });
  if (failures.has(message.op) || failOnce.delete(message.op)) {
    return { type: "WORKSPACE_RESPONSE", result: { available: false, reason: "io", message: "Drive unavailable." } };
  }
  return { type: "WORKSPACE_RESPONSE", result: answers[message.op]?.(message.params ?? {}) ?? {} };
};
Client.prototype.connect = async function () {
  (this as unknown as { setStatus(status: string): void }).setStatus("connected");
};
Client.prototype.request = request as unknown as RuntimeClient["request"];
setActiveBridge({
  executionIdentity: { kind: "local", sidecar: "active" },
  status: "connected",
  onStatusChange: () => () => {},
  onMessage: () => () => {},
  on: () => () => {},
  request,
} as unknown as RuntimeClient);

const { setPrefs } = await import("../shared/theme/store");
Object.assign(window, { driveTheme: (theme: "dark" | "light") => setPrefs({ mode: theme }) });
const { useWorkspaceStore } = await import("../state/store");
useWorkspaceStore.setState({
  lastWorkspaceFolder: scene === "remote" || scene === "cloud"
    ? scene + "://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222" : null,
  chats: rows.map(
    (row) =>
      ({
        id: `chat-${row.id}`,
        folder: row.path,
        agentId: "claude",
        agentName: "Claude",
        model: null,
        effort: "high",
        title: row.title,
        createdAt: 1,
        updatedAt: row.lastActiveAt,
        archived: false,
        messages: [],
      }) as unknown as ChatThread,
  ),
});

useWorkspaceStore
  .getState()
  .dispatch({ type: "SET_ACTIVE_PAGE", page: params.has("windows") || ["restart", "remote", "cloud", "organization"].includes(scene) ? "drive" : "dashboard" });
const { useActiveOrganization } = await import("../features/team/team-store");
if (scene === "organization") {
  const { acceptOrganizationSnapshot } = await import("../features/team/team-store");
  const { setActiveOrganizationSelection } = await import("../features/team/active-team");
  const { accountSnapshot, defaultOrganizationRow, teamOrganizationRow, TEAM_ORGANIZATION_ID } = await import("./default-organization-fixture");
  acceptOrganizationSnapshot(accountSnapshot([defaultOrganizationRow(), teamOrganizationRow()]));
  setActiveOrganizationSelection(TEAM_ORGANIZATION_ID, false);
}
const { useShellPage } = await import("../shell/use-shell-page");
const { useDriveTab } = await import("../features/drive/drive-page");
const { AppSidebar } = await import("../shell/app-sidebar");
const { ShellFrame } = await import("../shell/shell-frame");
const { ShellTabStrip } = await import("../shell/shell-tab-strip");
const { BridgeProvider } = await import("../platform/bridge/use-bridge");
const { AddProjectProvider } = await import("../shell/add-project-provider");
const { ActionsCtx } = await import("../features/agent/sessions-context");
const { AuthContext } = await import("../features/auth/auth-context");
const { TooltipProvider } = await import("../shared/ui/primitives/tooltip");
const { Toaster } = await import("../shared/ui/primitives/elements/toast");

const sessions = {
  listAgents: async () => [],
  ensureSession: async () => {},
  prepareForSend: () => null,
  releaseQueue: () => {},
  loadIntoChat: async () => true,
  getSession: () => undefined,
  hydrateChat: async () => {},
  setRetainedChatIds: () => {},
  getCloseActivity: () => ({ running: false, queuedCount: 0 }),
} as unknown as SessionsActions;
const auth = {
  status: "unauthenticated",
  session: null,
  userId: null,
  email: null,
  accounts: [],
  refreshAccounts: async () => {},
  startBrowserSignIn: async () => ({ ok: false }),
  oauthError: null,
  clearOAuthError() {},
  cancelPendingOAuth() {},
  signOut: async () => {},
  signOutEverywhere: async () => {},
} as unknown as AuthContextValue;

function Window() {
  const { activePage } = useShellPage();
  const tab = useDriveTab(activePage === "drive", useActiveOrganization()?.isPersonal);
  return (
    <div
      data-zeros-root=""
      className="bg-nav-bg text-fg1 fixed inset-0 flex flex-col overflow-hidden font-sans text-sm"
    >
      <Toaster />
      <ShellFrame
        sidebar={
          <>
            <AppSidebar hidden />
            {tab.sidebar}
          </>
        }
        sidebarNavActive={false}
        sidebarAvailable={tab.open}
        tabStrip={<ShellTabStrip />}
      >
        <main className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">{tab.page}</main>
      </ShellFrame>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <AuthContext.Provider value={auth}>
    <BridgeProvider>
      <ActionsCtx.Provider value={sessions}>
        <TooltipProvider>
          <AddProjectProvider>
            <Window />
          </AddProjectProvider>
        </TooltipProvider>
      </ActionsCtx.Provider>
    </BridgeProvider>
  </AuthContext.Provider>,
);
