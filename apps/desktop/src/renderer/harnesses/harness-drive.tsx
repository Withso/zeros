// The real window frame, sidebar and project page with a made-up project's
// Drive. Only the engine's answers are synthetic.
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
localStorage.clear();
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
// A fixed afternoon keeps the day groups the same whenever this runs.
const now = new Date(new Date().setHours(16, 40, 0, 0)).getTime();
Date.now = () => now;

const projects: Project[] = [["lantern", "Lantern"], ["harbor", "Harbor"], ["field-notes", "Field notes"]].map(([slug, name], index) => ({
  id: `project-${slug}`, name: name!, repoRoot: `/fixture/${slug}`, repoSlug: slug!,
  originUrl: `https://github.com/example/${slug}.git`, isGitRepository: true, addedAt: index + 1,
}));
if (scene.startsWith("tab")) projects.push({ id: "project-compass", name: "Compass", repoRoot: "/fixture/compass", isGitRepository: false, addedAt: 4 } as Project);
localStorage.setItem("zeros-projects-v1", JSON.stringify(projects));
localStorage.setItem("zeros.internalFeatures", JSON.stringify({ drive: !params.has("today") }));
const rows: Workspace[] = ([
  ["lantern", "oslo", "Shorten the sign-up", "in-progress", 24 * MIN],
  ["lantern", "lisbon", "Compare trip prices", "in-review", 3 * HOUR],
  ["lantern", "kyoto", "Offline maps", "in-progress", DAY],
  ["harbor", "quito", "Berth calendar", "backlog", 2 * DAY],
  ["field-notes", "tunis", "Import old notes", "done", 4 * DAY],
] as const).map(([slug, name, title, status, age]) => ({
  id: `ws-${name}`, repoSlug: slug, repoRoot: `/fixture/${slug}`, branch: `zeros/${name}`, baseBranch: "main",
  path: `/fixture-workspaces/${slug}/${name}`, status, createdAt: now - age - DAY, archivedAt: null, stashRef: null,
  prNumber: null, prState: null, prUrl: null, agentId: null, lastActiveAt: now - age, present: true, title,
}) as unknown as Workspace);

const file = (path: string, bytes: number, age: number, who: string, versions = 1, chat?: string): DriveFile => ({
  fileId: `file:${path}`, versionId: `version:${path}`, path, bytes, when: now - age, who, versions, chatId: chat ? `chat-ws-${chat}` : null,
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
const deleted = (path: string, bytes: number, age: number, who: string, groupId: string, groupCount = 1): DriveFile =>
  ({ ...file(path, bytes, age, who), groupId, groupCount, until: now - age + 30 * DAY });
const bin = [
  ...(scene === "many" ? [deleted("results/run-01.csv", 612_000, 12 * MIN, "codex", "many", 34)] : []),
  deleted("notes/old-plan.md", 5_100, 2 * DAY, "person", "one"),
  deleted("results/sign-up-test-draft.csv", 44_900, 8 * DAY, "codex", "two"),
];
const all = [...pinned, ...files];
const refusal = ["cloud", "organization", "remote"].find((reason) => reason === scene);

const memory = (lines: string[]) => `# Memory\n\nWhat every agent should know about Lantern.\n\n${lines.map((line) => `- ${line}`).join("\n")}\n`;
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
const launchPlan = `# Launch plan

Lantern opens on 20 January, first for 200 people.

## Before the launch

- Decide the price of the family trip.
- Write to everybody who asked for offline maps.
- Try the sign-up once more on a small window.

## On the day

`;
const version = (id: string, number: number, kind: DriveVersion["kind"], bytes: number, age: number, who: string, chat?: string): DriveVersion =>
  ({ versionId: id, number, kind, bytes, when: now - age, who, chatId: chat ? `chat-ws-${chat}` : null });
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
    { ...version("version:logs/price-checks.log", 3, "added", 1_240, 5 * HOUR, "claude", "lisbon"), contributors: [
      { who: "claude", chatId: "chat-ws-lisbon", bytes: 760 }, { who: "codex", chatId: "chat-ws-kyoto", bytes: 410 }, { who: "person", chatId: null, bytes: 70 }] },
    version("log-2", 2, "saved", 640, DAY, "codex", "kyoto"),
    version("log-1", 1, "saved", 210, 3 * DAY, "claude", "lisbon"),
  ],
  "file:pictures/sign-up-dark.png": [version("version:pictures/sign-up-dark.png", 1, "saved", 1_340_000, DAY + 2 * HOUR, "cursor", "oslo")],
};
const log = Array.from({ length: 14 }, (_, index) =>
  `2026-12-${String(16 + index).padStart(2, "0")} 08:00  ${["Lisbon", "Oslo", "Kyoto"][index % 3]}  ${212 + index * 7} EUR  ${index % 4 ? "unchanged" : "changed"}`).join("\n") + "\n";
function preview(versionId: string): DrivePreview {
  const at = histories["file:MEMORY.md"]!.findIndex((entry) => entry.versionId === versionId);
  const text = (path: string, content: string): DrivePreview => ({ kind: "text", path, versionId, content, bytes: content.length, media: { mimeType: "text/plain", version: "1" } });
  if (at >= 0) return text("MEMORY.md", memories[at]!);
  if (versionId.startsWith("log-") || versionId.endsWith(".log")) return text("logs/price-checks.log", log.slice(0, versionId === "log-2" ? 400 : undefined));
  if (versionId.endsWith(".png")) return { kind: "image", path: versionId.slice(8), versionId, bytes: 1_340_000, media: { mimeType: "image/png", version: "1" } };
  if (versionId.endsWith("launch-plan.md")) return text("notes/launch-plan.md", launchPlan);
  if (versionId.endsWith("trip-prices.csv")) return text("research/trip-prices.csv", "city,week,price,currency\nLisbon,3,212,EUR\nOslo,3,284,EUR\nKyoto,4,961,EUR\nTunis,4,198,EUR\n");
  return versionId.endsWith(".pdf") ? { kind: "binary", path: "Brand guide.pdf", versionId, bytes: 1, media: { mimeType: "application/pdf", version: "1" } }
    : text(versionId.slice(8), "Lantern\n");
}

function listFiles({ search }: { search?: string }) {
  if (scene === "empty") return { pinned: [], files: [], more: false };
  if (!search) return { pinned, files, more: false };
  const lines: Record<string, string> = {
    "MEMORY.md": "Prices are compared in euros. The price list is research/trip-prices.csv.",
    "notes/launch-plan.md": "Decide the price of the family trip before the launch.",
  };
  const term = search.toLowerCase();
  return { more: false, files: all.filter((entry) => entry.path.toLowerCase().includes(term)), lines: all.flatMap((entry) => {
    const text = lines[entry.path];
    return text?.toLowerCase().includes(term) ? [{ ...entry, line: 4, text }] : [];
  }) };
}

const uploads: DriveUpload[] = scene === "exists"
  ? [{ source: "/Users/sam/Desktop/launch-plan.md", path: "launch-plan.md", code: "taken", versionId: "version:notes/launch-plan.md" }]
  : [{ source: "/Users/sam/Desktop/flights.csv", path: "flights.csv" },
    { source: "/Users/sam/Desktop/server.txt", path: "server.txt", code: "key" },
    { source: "/Users/sam/Desktop/screen-recording.mov", path: "screen-recording.mov", code: "size" }];

/** The picture an agent saved: a made-up sign-up screen. */
const picture = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800" viewBox="0 0 1200 800" font-family="Inter,Arial,sans-serif"><rect width="1200" height="800" fill="black"/><circle cx="980" cy="120" r="260" fill="midnightblue"/><circle cx="1040" cy="90" r="120" fill="sandybrown"/><g transform="translate(130 200)"><text y="40" fill="white" font-size="54" font-weight="700">Lantern</text><text y="92" fill="silver" font-size="26">Trips that light up your week.</text><rect y="150" width="460" height="64" rx="12" fill="black" stroke="dimgray"/><text x="24" y="190" fill="gray" font-size="22">you@example.com</text><rect y="236" width="460" height="64" rx="12" fill="sandybrown"/><text x="230" y="277" fill="black" font-size="24" font-weight="600" text-anchor="middle">Start</text></g></svg>',
)}`;
Object.assign(window, { __ZEROS_NATIVE__: {
  localDevelopment: true,
  on: () => () => {},
  pathForFile: (dropped: File) => `/Users/sam/Desktop/${dropped.name}`,
  invoke: async (op: string) => op === "workspace_clone_list" ? [] : op === "file_media_open" ? picture : null,
} });

type Answers = { [K in keyof DriveOperations as `drive.${K}`]?: (params: DriveOperations[K][0]) => DriveOperations[K][1] };
const chatChange = { turnId: "ask", fileId: "file:MEMORY.md", path: "MEMORY.md", before: "memory-5", after: "version:MEMORY.md", kind: "changed" as const };
const driveAnswers: Answers = {
  "drive.chatChanges": () => ({ changes: params.has("today") ? [] : scene === "chat-many"
    ? [chatChange, ...files.slice(0, 3).map((entry) => ({ turnId: "ask", fileId: entry.fileId, path: entry.path, before: "a", after: entry.versionId, kind: "added" as const }))]
    : [chatChange] }),
  "drive.undoChange": ({ fileId, before, after }) => ({ change: { ...chatChange, fileId, before: after, after: before! } }),
  "drive.get": () => ({ id: "drive", name: "Lantern", finder: "/Users/sam/Zeros/Drive/Lantern", files: scene === "empty" ? 0 : all.length,
    current: all.reduce((sum, entry) => sum + entry.bytes, 0), history: 0, bin: 0, counter: 1 }),
  "drive.list": listFiles,
  "drive.search": ({ search }) => ({ files: listFiles({ search }).lines ?? [], after: null }),
  "drive.bin": () => ({ files: scene === "empty" ? [] : bin, more: false }),
  "drive.changes": () => ({ files: [], more: false, next: 1, reset: false }),
  "drive.upload": () => ({ results: uploads }),
  "drive.delete": () => ({ groupId: "deleted", count: 1, skipped: [] }),
  "drive.history": ({ fileId }) => ({ versions: histories[fileId] ?? [version(`version:${fileId.slice(5)}`, 1, "saved", 1, HOUR, "person")], before: null }),
  "drive.restore": () => ({ file: pinned[0]! }),
  "drive.undoDelete": () => ({ count: 1, besideCount: 0, beside: [] }),
  "drive.read": ({ versionId }) => preview(versionId),
};
const turn = { chatId: "chat-ws-oslo", turnId: "ask", folder: rows[0]!.path, workspaceId: rows[0]!.id, agentId: "claude", ord: 1,
  summary: "Ask for the email address only", startedAt: now - 27 * MIN, endedAt: now - 24 * MIN, status: "completed", stopReason: "end_turn",
  preSnapshot: "pre", postSnapshot: "post", files: [
    { path: "src/sign-up/form.tsx", status: "modified", additions: 12, deletions: 31 },
    { path: "src/sign-up/form.test.tsx", status: "modified", additions: 18, deletions: 9 }] };
const answers: Record<string, (params: Record<string, unknown>) => unknown> = {
  ...Object.fromEntries(Object.entries(driveAnswers).map(([op, answer]) => [op, (given: Record<string, unknown>) =>
    refusal ? { available: false, reason: refusal } : { available: true, ...(answer as (value: unknown) => object)(given) }])),
  "workspace.list": (given) => ({ workspaces: given.archived === true ? [] : rows.filter((row) => !given.repoSlug || row.repoSlug === given.repoSlug) }),
  "turns.get": () => ({ turn }),
  "turns.list": () => ({ turns: [turn] }),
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
const requests: { op: string; params: unknown }[] = [];
Object.assign(window, { __drive: { requests: () => requests } });
const request = async (message: { op: string; params?: Record<string, unknown> }) => {
  if (message.op?.startsWith("drive.")) requests.push({ op: message.op, params: message.params });
  if (scene === "loading" && message.op === "drive.list") await new Promise(() => {});
  return { type: "WORKSPACE_RESPONSE", result: answers[message.op]?.(message.params ?? {}) ?? {} };
};
Client.prototype.connect = async function () { (this as unknown as { setStatus(status: string): void }).setStatus("connected"); };
Client.prototype.request = request as unknown as RuntimeClient["request"];
setActiveBridge({ executionIdentity: { kind: "local", sidecar: "active" }, status: "connected", onStatusChange: () => () => {},
  onMessage: () => () => {}, on: () => () => {}, request } as unknown as RuntimeClient);

const { setPrefs } = await import("../shared/theme/store");
Object.assign(window, { driveTheme: (theme: "dark" | "light") => setPrefs({ mode: theme }) });
const { useWorkspaceStore } = await import("../state/store");
useWorkspaceStore.setState({ chats: rows.map((row) => ({ id: `chat-${row.id}`, folder: row.path, agentId: "claude", agentName: "Claude",
  model: null, effort: "high", title: row.title, createdAt: 1, updatedAt: row.lastActiveAt, archived: false, messages: [] }) as unknown as ChatThread) });
useWorkspaceStore.getState().dispatch({ type: "OPEN_REPO_PAGE", projectId: projects[0]!.id, view: params.has("today") ? "workspaces" : "drive" });
const inChat = scene.startsWith("chat");
if (inChat) {
  const { useSessionsStore, BLANK } = await import("../features/agent/sessions-store");
  useSessionsStore.getState().setSession(turn.chatId, { ...BLANK, cwd: turn.folder, agentId: "claude", transcriptState: "resident", messages: [
    { id: "ask", kind: "text", role: "user", text: "Ask for the email address only when somebody signs up. Name and home airport can come later.", createdAt: turn.startedAt },
    { id: "answer", kind: "text", role: "agent", createdAt: turn.endedAt, text: [
      "Sign-up now has one field: the email address. The name and the home airport moved to the first trip.",
      "I also tried it on a small window, because the old form broke there twice. It fits now, and the tests for the form pass.",
    ].join("\n\n") },
  ] });
  useWorkspaceStore.getState().dispatch({ type: "OPEN_WORKSPACE", folder: turn.folder, repoRoot: rows[0]!.repoRoot, chatId: turn.chatId });
}
const { ConversationPane } = await import("../shell/conversation/conversation-pane");
const { useActiveWorkspace } = await import("../state/use-active-workspace");
const { AppSidebar } = await import("../shell/app-sidebar");
const { ShellFrame } = await import("../shell/shell-frame");
const { ShellTabStrip } = await import("../shell/shell-tab-strip");
const { RepoPage } = await import("../features/repositories/repo-page");
const { BridgeProvider } = await import("../platform/bridge/use-bridge");
const { useProjects } = await import("../state/use-projects");
const { AddProjectProvider } = await import("../shell/add-project-provider");
const { ActionsCtx } = await import("../features/agent/sessions-context");
const { AuthContext } = await import("../features/auth/auth-context");
const { TooltipProvider } = await import("../shared/ui/primitives/tooltip");
const { Toaster } = await import("../shared/ui/primitives/elements/toast");

const sessions = { listAgents: async () => [], ensureSession: async () => {}, prepareForSend: () => null, releaseQueue: () => {}, loadIntoChat: async () => true, getSession: () => undefined, hydrateChat: async () => {}, setRetainedChatIds: () => {},
  getCloseActivity: () => ({ running: false, queuedCount: 0 }) } as unknown as SessionsActions;
const auth = { status: "unauthenticated", session: null, userId: null, email: null, accounts: [], refreshAccounts: async () => {},
  startBrowserSignIn: async () => ({ ok: false }), oauthError: null, clearOAuthError() {}, cancelPendingOAuth() {},
  signOut: async () => {}, signOutEverywhere: async () => {} } as unknown as AuthContextValue;

// ?scene=tab-…: the drawing of the tab "Drive" in the left bar.
const drawing = scene.startsWith("tab") ? scene.slice(4) || "list" : null;
if (drawing) useWorkspaceStore.getState().dispatch({ type: "SET_ACTIVE_PAGE", page: "drive" });
const { useDriveDrawing } = await import("./drawing-drive");
const drawn = (path: string, bytes: number, age: number, who = "person") => ({ path, bytes, when: now - age, who });
const project = (index: number) => ({ id: projects[index]!.id, kind: "project" as const, name: projects[index]!.name, owner: projects[index]!.name, project: projects[index]! });
const drives: import("./drawing-drive").DriveEntry[] = [
  { ...project(0), files: [...all.map((entry) => drawn(entry.path, entry.bytes, now - entry.when, entry.who)),
    drawn("handoffs/offline-maps.md", 4_300, 20 * HOUR, "claude"), drawn("handoffs/sign-up.md", 3_100, 2 * DAY, "claude"), drawn("handoffs/trip-prices.md", 5_800, 4 * DAY, "codex"),
    drawn("notes/interviews/lisbon-trip.md", 8_200, 3 * DAY), drawn("notes/interviews/oslo-trip.md", 7_400, 5 * DAY)] },
  { ...project(1), files: [drawn("MEMORY.md", 512, 6 * HOUR, "claude"), drawn("berths/calendar.csv", 38_400, 2 * DAY, "codex"), drawn("berths/prices.csv", 12_900, 3 * DAY, "codex"), drawn("harbor-map.png", 2_210_000, 8 * DAY)] },
  { ...project(2), files: [drawn("MEMORY.md", 300, 4 * DAY, "claude"), drawn("birds-2026.csv", 22_100, 4 * DAY)] },
  { ...project(3), files: [] },
];
const northwind: typeof drives = [
  drives[0]!,
  { id: "private", kind: "private", name: "Your drive", owner: "", files: [drawn("a.md", 6_300, 3 * DAY)] },
  { id: "private-lantern", kind: "private-project", name: "Your drive in Lantern", owner: "Lantern", files: [] },
  { id: "bot", kind: "bot", name: "Pip", owner: "Pip", files: [drawn("a.md", 900, HOUR, "claude"), drawn("b.md", 82_000, DAY, "claude")] },
  { id: "organization", kind: "organization", name: "Northwind", owner: "Northwind", files: [drawn("a.pdf", 1_900_000, 9 * DAY), drawn("b.md", 4_000, 9 * DAY)] },
];
const total = northwind.flatMap((entry) => entry.files).reduce((sum, entry) => sum + entry.bytes, 0);
const lantern = projects[0]!.id, tree = [lantern, `${lantern}:notes`];
const scenes: Record<string, Partial<import("./drawing-drive").DriveDrawing>> = {
  "all": { entries: northwind, limit: { used: total, bytes: 10e9, label: `${Math.round(total / 1e6)} MB of 10 GB` } },
  "none": { entries: [] },
  "org": { note: "Drives for organizations come later." },
  "drive": { place: { drive: lantern, path: "" }, opened: tree },
  "folder": { place: { drive: lantern, path: "notes" }, opened: tree },
  "empty": { place: { drive: projects[3]?.id ?? "", path: "" }, opened: [] },
  "filter": { place: { drive: lantern, path: "" }, opened: tree, query: "price" },
  "nohit": { place: { drive: lantern, path: "" }, opened: tree, query: "invoice" },
  "file": { place: { drive: lantern, path: "MEMORY.md" }, opened: tree },
  "history": { place: { drive: lantern, path: "MEMORY.md", history: true }, opened: tree },
  "write": { place: { drive: lantern, path: "notes/launch-plan.md", write: true }, opened: tree },
  "csv": { place: { drive: lantern, path: "research/trip-prices.csv" }, opened: [lantern, `${lantern}:research`] },
  "picture": { place: { drive: lantern, path: "pictures/sign-up-dark.png" }, opened: [lantern, `${lantern}:pictures`] },
};
function DriveWindow() {
  const { column, page } = useDriveDrawing({ entries: drives, bin: [{ path: "drafts", count: 12, when: now - 5 * HOUR }, ...bin.map(({ path, when }) => ({ path, count: 1, when }))], ...scenes[drawing!] });
  return (
    <div data-zeros-root="" className="bg-nav-bg text-fg1 fixed inset-0 flex flex-col overflow-hidden font-sans text-sm">
      <Toaster />
      <ShellFrame sidebar={<><AppSidebar hidden />{column ? <div className="absolute inset-0 flex min-w-0">{column}</div> : null}</>} sidebarNavActive={false}
        sidebarAvailable={!!column} tabStrip={<ShellTabStrip />}>
        <main className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">{page}</main>
      </ShellFrame>
    </div>
  );
}

function Window() {
  const { projects: registered } = useProjects();
  const id = useWorkspaceStore((value) => value.activeRepoId);
  const project = registered.find((entry) => entry.id === id);
  const page = useWorkspaceStore((value) => value.activePage);
  const { workspace } = useActiveWorkspace();
  return (
    <div data-zeros-root="" className="bg-nav-bg text-fg1 fixed inset-0 flex flex-col overflow-hidden font-sans text-sm">
      <Toaster />
      <ShellFrame sidebar={<AppSidebar hidden={false} />} sidebarNavActive={false} sidebarAvailable tabStrip={<ShellTabStrip />}>
        <main className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {page === "workspace" ? (
            <div className="flex min-h-0 min-w-0 flex-1"><ConversationPane workspace={workspace} workbenchCollapsed /></div>
          ) : project ? <RepoPage project={project} /> : null}
        </main>
      </ShellFrame>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <AuthContext.Provider value={auth}>
    <BridgeProvider>
      <ActionsCtx.Provider value={sessions}>
        <TooltipProvider>
          <AddProjectProvider>{drawing ? <DriveWindow /> : <Window />}</AddProjectProvider>
        </TooltipProvider>
      </ActionsCtx.Provider>
    </BridgeProvider>
  </AuthContext.Provider>,
);
