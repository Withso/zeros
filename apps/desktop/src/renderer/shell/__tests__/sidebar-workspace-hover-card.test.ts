// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Workspace, WorkspaceRepository } from "../../platform/git";
import type { RemoteCheckout } from "../pr/remote-checkout";
import { SidebarWorkspaceHoverCard } from "../sidebar-workspace-hover-card";

const mocks = vi.hoisted(() => ({
  checkedOutBranch: vi.fn(),
  cloudStatus: vi.fn(),
  availability: vi.fn(),
  waitingId: null as string | null,
  hydrate: vi.fn(async (_id: string) => {}),
  chats: [] as unknown[],
  sessions: {} as Record<string, unknown>,
  activity: null as "running" | "waiting" | null,
  liveTurn: null as "working" | "waiting" | null,
  remote: { chat: null, messages: [] } as { chat: { key?: string; title: string; updatedAt: number } | null; messages: unknown[] },
  computer: null as RemoteCheckout | null,
  send: vi.fn((_chatId: string | null, _message: { text: string }) => true),
  hasChanges: false,
  createPr: vi.fn(),
  remotePreview: vi.fn(),
}));

vi.mock("../conversation/workspace-branch-label", () => ({
  useCheckedOutBranch: mocks.checkedOutBranch,
}));
vi.mock("../sidebar-cloud-mark", () => ({
  useCloudWorkspaceStatus: mocks.cloudStatus,
}));
vi.mock("../../state/workbench-availability", () => ({
  useWorkbenchAvailability: mocks.availability,
}));
vi.mock("../../features/team/organization-capabilities", () => ({ localWorkShowsEverywhere: () => false }));
vi.mock("../../features/agent/sessions-hooks", () => {
  const actions = { hydrateChat: mocks.hydrate };
  return { useOptionalAgentSessions: () => actions };
});
vi.mock("../../features/agent/sessions-store", async importOriginal => ({
  ...await importOriginal<typeof import("../../features/agent/sessions-store")>(),
  useSessionsStore: (selector: (state: { sessions: Record<string, unknown>; askingChats: Set<string> }) => unknown) =>
    selector({ sessions: mocks.sessions, askingChats: new Set() }),
  useAnyChatWorking: () => false,
  useAnyChatWorkingActivity: () => mocks.activity,
}));
vi.mock("../../features/remote-hosts/remote-preview", () => ({ useRemotePreview: (key: string | null) => { mocks.remotePreview(key); return key ? mocks.remote : { chat: null, messages: [] }; } }));
vi.mock("../pr/remote-checkout", () => ({ useRemoteCheckout: () => mocks.computer }));
vi.mock("../sidebar-cloud-live", () => ({ useCloudLiveTurn: () => mocks.liveTurn, useCloudWaitingChat: () => mocks.waitingId }));
vi.mock("../../features/repositories/use-repository-remote", () => ({ useRepositoryRemote: (_root: string, originUrl: string | null) => ({ remoteUrl: originUrl }) }));
vi.mock("../../state/local-main-workspace", () => ({ isLocalMainWorkspace: () => false }));
vi.mock("../../state/store", () => ({ useWorkspaceStore: (selector: (state: { chats: unknown[] }) => unknown) => selector({ chats: mocks.chats }) }));
vi.mock("../pr/pr-island-state-store", () => ({ usePrIslandKind: () => null }));
vi.mock("../pr/github-url", () => ({ isGithubDotComRemote: (url: string | null) => !!url }));
vi.mock("../pr/use-send-to-active-chat", () => ({ useSendToChat: () => mocks.send }));
vi.mock("../pr/create-pr-button", () => ({ CreatePrButton: (props: Record<string, unknown>) => { mocks.createPr(props); return null; } }));
vi.mock("../pr/use-workspace-has-changes", () => ({ useWorkspaceHasChanges: () => mocks.hasChanges }));
vi.mock("../sidebar-workspace-preview", async (importOriginal) => ({
  ...await importOriginal<typeof import("../sidebar-workspace-preview")>(),
  sidebarWorkspaceDisplayId: () => "w-1",
}));
vi.mock("../workspace-glyph", () => ({ workspacePrTone: () => null }));
vi.mock("../workspace-tabs", () => ({ workspaceLabel: (workspace: Workspace) => workspace.id }));

const cloudPath = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const multiRepoCloud = {
  ...workspace("cloud-project", cloudPath, "zeros/w-4", "org-1"),
  repositories: [
    { repository: "example/first", folder: "first", target: `${cloudPath}/first`, branch: "zeros/w-4", baseBranch: "main", prNumber: null, prState: null, prUrl: null },
    { repository: "example/second", folder: "second", target: `${cloudPath}/second`, branch: "main", baseBranch: "main", prNumber: null, prState: null, prUrl: null },
  ] as WorkspaceRepository[],
} as Workspace;
const cloudStatuses = new Map<string, string>();
const connections = new Map<string, string>();
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function workspace(id: string, path: string, branch: string, organizationId: string | null): Workspace {
  return {
    id,
    path,
    branch,
    baseBranch: "main",
    organizationId,
    repoRoot: path,
    repoSlug: "fixture-repo",
    status: "in-progress",
    createdAt: 1,
    archivedAt: null,
    stashRef: null,
    prState: null,
    prNumber: null,
    prUrl: null,
    agentId: null,
    lastActiveAt: null,
    present: true,
  } as Workspace;
}

function renderCard(target: Workspace, activeAt?: number) {
  return createElement(SidebarWorkspaceHoverCard, {
    workspace: target,
    project: null,
    chatIds: mocks.chats.map(chat => (chat as { id: string }).id),
    activeAt,
    changeLines: { additions: 0, deletions: 0 },
    onSelect: () => {},
    onArchive: () => {},
    onMenuOpenChange: () => {},
  });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.checkedOutBranch.mockReset().mockImplementation((_folder: string, _id: string, active: boolean) =>
    active ? { data: `live-${_id}` } : undefined);
  mocks.cloudStatus.mockImplementation((folder: string | null) => folder ? cloudStatuses.get(folder) ?? null : null);
  mocks.availability.mockImplementation((folder: string) => ({
    availability: { connection: connections.get(folder) ?? "connected" },
  }));
  cloudStatuses.clear();
  connections.clear();
  mocks.hydrate.mockClear();
  mocks.waitingId = null;
  mocks.chats = [];
  mocks.sessions = {};
  mocks.activity = null;
  mocks.liveTurn = null;
  mocks.remote = { chat: null, messages: [] };
  mocks.computer = null;
  mocks.hasChanges = false;
  mocks.send.mockClear();
  mocks.remotePreview.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function show(target: Workspace, activeAt?: number) {
  await act(async () => root.render(renderCard(target, activeAt)));
}

describe("sidebar workspace hover PR title", () => {
  it.each([
    ["Local", workspace("local-pr", "/fixture/local-pr", "zeros/w-5", null)],
    ["Cloud", workspace(cloudPath, cloudPath, "zeros/w-6", "org-1")],
  ])("shows the %s pull request's title in its own row", async (_placement, target) => {
    await show({ ...target, prNumber: 42, prState: "ready", prUrl: "https://github.com/example/fixture/pull/42", prTitle: "Fix login redirect loop" });
    expect(host.querySelector("[data-workspace-preview-pr-title]")?.textContent).toBe("Fix login redirect loop");
  });

  it("shows no row while the title is unknown or there is no pull request", async () => {
    await show({ ...workspace("local-pr", "/fixture/local-pr", "zeros/w-5", null), prNumber: 42, prState: "ready", prUrl: "https://github.com/example/fixture/pull/42" });
    expect(host.querySelector("[data-workspace-preview-pr-title]")).toBeNull();
    await show({ ...workspace("local-no-pr", "/fixture/local-no-pr", "zeros/w-7", null), prTitle: "Stale title" });
    expect(host.querySelector("[data-workspace-preview-pr-title]")).toBeNull();
  });
});

describe("sidebar workspace hover branch", () => {
  it.each([
    ["Personal Local", workspace("personal-w1", "/fixture/personal", "zeros/w-1", null)],
    ["historical organization-owned Local", workspace("org-w1", "/fixture/org-local", "zeros/w-2", "org-1")],
    ["running organization Cloud", workspace(cloudPath, cloudPath, "zeros/w-3", "org-1")],
    ["running organization Cloud with several repositories", multiRepoCloud],
  ])("prefers the live checkout for %s", async (_placement, target) => {
    if (target.path === cloudPath) cloudStatuses.set(cloudPath, "ready");
    await show(target);

    const branchTarget = target.repositories?.[0]?.target ?? target.id;
    expect(host.textContent).toContain(`live-${branchTarget}`);
    expect(host.textContent).not.toContain(target.branch);
    expect(mocks.checkedOutBranch).toHaveBeenCalledWith(target.path, branchTarget, true);
  });

  it.each([
    ["Local", workspace("personal-detached", "/fixture/personal-detached", "zeros/w-detached", null)],
    ["Cloud", workspace(cloudPath, cloudPath, "zeros/w-detached", "org-1")],
  ])("shows Detached HEAD from the live checkout for %s", async (_placement, target) => {
    if (target.path === cloudPath) cloudStatuses.set(cloudPath, "ready");
    mocks.checkedOutBranch.mockReturnValue({ data: null });
    await show(target);

    expect(host.textContent).toContain("Detached HEAD");
    expect(host.textContent).not.toContain(target.branch);
  });

  it.each([
    ["stopped", "stopped", "connected"],
    ["disconnected", "ready", "disconnected"],
  ])("keeps Cloud's catalog branch when the workspace is %s", async (_case, status, connection) => {
    const target = workspace(cloudPath, cloudPath, "zeros/w-cloud", "org-1");
    cloudStatuses.set(cloudPath, status);
    connections.set(cloudPath, connection);
    mocks.checkedOutBranch.mockReturnValue({ data: "cached-live-cloud-branch" });
    await show(target);

    expect(host.textContent).toContain("zeros/w-cloud");
    expect(host.textContent).not.toContain("cached-live-cloud-branch");
    expect(mocks.checkedOutBranch).toHaveBeenCalledWith(cloudPath, cloudPath, false);
  });

  it("re-keys the branch when the hover moves between owners and placements", async () => {
    const personal = workspace("personal-owner", "/fixture/personal-switch", "zeros/personal", null);
    const organization = workspace("organization-owner", "/fixture/organization-switch", "zeros/organization", "org-1");
    cloudStatuses.set(cloudPath, "busy");
    const cloud = workspace(cloudPath, cloudPath, "zeros/cloud", "org-1");

    for (const target of [personal, organization, cloud, personal]) {
      await show(target);
      const branchTarget = target.repositories?.[0]?.target ?? target.id;
      expect(host.textContent).toContain(`live-${branchTarget}`);
      expect(host.textContent).not.toContain(target.branch);
    }
  });
});

describe("sidebar workspace hover activity", () => {
  const rowAt = Date.now() - 29 * 60_000;
  const untitledAt = Date.now() - 4_000;
  const unfinished = { id: "call", kind: "tool", toolCallId: "call", title: "Running python3 -m unittest discover",
    toolKind: "execute", status: "in_progress", createdAt: 2, updatedAt: 2 };

  function seed(path: string) {
    mocks.chats = [
      { id: "titled", folder: path, title: "Fix the checks", updatedAt: rowAt },
      { id: "untitled", folder: path, title: "Untitled", updatedAt: untitledAt },
    ];
    const reply = { id: "reply", kind: "text", role: "agent", text: "Ran the suite; 2 tests still fail", createdAt: 1 };
    mocks.sessions = {
      titled: { messages: [reply, unfinished] },
      untitled: { messages: [] },
    };
  }
  const time = () => host.querySelector("time")?.getAttribute("datetime");

  it.each([
    ["Personal", "/personal", null],
    ["organization Local", "/org", "org-1"],
    ["Cloud", cloudPath, "org-1"],
  ])("uses one waiting %s chat for the title, question and clock while work continues", async (_, path, owner) => {
    seed(path);
    mocks.activity = "running";
    const target = workspace(path, path, "main", owner);
    const prompt = "<b>Which API?</b> " + "x".repeat(250);
    const ask = (prompt: string) => ({ request: { blocking: false, questions: [{ prompt }] } });
    const slot = { messages: [unfinished], pendingQuestions: [ask("First?"), ask(prompt)] };
    mocks.sessions.titled = slot;
    await show(target, untitledAt);
    expect(host.textContent).toContain("Fix the checksFirst?");
    expect(time()).toBe(new Date(rowAt).toISOString());
    expect(mocks.hydrate).toHaveBeenCalledExactlyOnceWith("titled");
    slot.pendingQuestions.shift();
    await show(target);
    const line = host.querySelector("div.truncate");
    expect(line?.textContent).toBe(prompt);
    expect(line?.getAttribute("title")).toBe(prompt);
    expect(line?.childElementCount).toBe(0);
    slot.pendingQuestions.shift();
    await show(target);
    expect(host.textContent).not.toContain("Fix the checks");
  });

  const planReview = { request: { toolCall: { title: "ExitPlanMode", rawInput: { plan: "# Use <Button> for login" } } } };
  const approval = { request: { toolCall: unfinished } };
  const question = (blocking: boolean) => ({ request: { blocking, questions: [{ prompt: "Which browser?" }] } });

  it("keeps a Cloud approval visible when the latest saved item is an async question", async () => {
    seed(cloudPath);
    const asyncAsk = { ...unfinished, toolCallId: "async", title: "request_user_input", toolKind: "question",
      status: "completed", rawInput: { questions: [{ question: "Which browser?" }] } };
    mocks.sessions.titled = { messages: [unfinished, asyncAsk], pendingPermission: approval, pendingQuestions: [question(false)] };
    mocks.liveTurn = "waiting";
    mocks.waitingId = "titled";
    await show(workspace(cloudPath, cloudPath, "main", "org-1"));
    expect(host.textContent).toContain(unfinished.title);
    expect(host.textContent).not.toContain("Which browser?");
  });

  it.each([
    [false, approval, unfinished.title],
    [false, planReview, "Use <Button> for login"],
    [true, approval, "Which browser?"],
    [true, planReview, "Which browser?"],
  ] as const)("respects the row priority for blocking=%s and %o", async (blocking, pendingPermission, expected) => {
    const target = workspace("local", "/personal", "main", null);
    seed(target.path);
    mocks.sessions.titled = { messages: [unfinished], pendingPermission, pendingQuestions: [question(blocking)] };
    await show(target);
    const line = host.querySelector("div.truncate");
    expect(line?.textContent).toBe(expected);
    expect(line?.childElementCount).toBe(0);
  });

  it.each([
    ["Personal", "/personal", null],
    ["organization Local", "/org", "org-1"],
    ["Cloud", cloudPath, "org-1"],
  ])("prefers an approval in another %s chat over a plan, until a question blocks", async (_, path, owner) => {
    const target = workspace(path, path, "main", owner);
    seed(path);
    mocks.activity = "running";
    mocks.sessions.titled = { messages: [], pendingPermission: planReview };
    mocks.sessions.untitled = { messages: [unfinished], pendingPermission: approval };
    await show(target);
    expect(mocks.hydrate).toHaveBeenCalledExactlyOnceWith("untitled");
    expect(host.textContent).toContain(unfinished.title);
    expect(time()).toBe(new Date(untitledAt).toISOString());
    mocks.sessions.titled = { messages: [], pendingPermission: planReview, pendingQuestions: [question(true)] };
    await show(target);
    expect(host.textContent).toContain("Fix the checksWhich browser?");
  });

  it("reads the pending plan but leaves a permission's command in place", async () => {
    const target = workspace("local", "/personal", "main", null);
    seed(target.path);
    const toolCall = { title: "ExitPlanMode", rawInput: { plan: "# Check contrast\nDetails" } };
    mocks.sessions.untitled = { messages: [unfinished], pendingPermission: { request: { toolCall } } };
    await show(target);
    expect(host.textContent).toContain("Check contrast");
    mocks.sessions.untitled = { messages: [unfinished], pendingPermission: { request: { toolCall: unfinished } } };
    await show(target);
    expect(host.textContent).toContain(unfinished.title);
  });

  it("reads only the waiting Cloud chat on cold hover and follows a change of waiting chat", async () => {
    const target = workspace(cloudPath, cloudPath, "main", "org-1");
    seed(cloudPath);
    mocks.liveTurn = "waiting";
    mocks.waitingId = "titled";
    mocks.sessions = {};
    await show(target, untitledAt);
    expect(mocks.hydrate).toHaveBeenCalledExactlyOnceWith("titled");
    const question = { ...unfinished, toolKind: "question", title: "User input",
      rawInput: { questions: [{ prompt: "Should search find archived items?" }] } };
    const stopped = { ...question, rawInput: { questions: [{ prompt: "Previous turn?" }] } };
    const user = { kind: "text", role: "user", text: "Try again" };
    const answered = { ...stopped, rawOutput: { zerosQuestion: { outcome: "answered" } } };
    mocks.sessions.titled = { messages: [stopped, user, answered, question, unfinished] };
    await show(target, untitledAt);
    expect(host.textContent).toContain("Fix the checksShould search find archived items?");
    expect(time()).toBe(new Date(rowAt).toISOString());
    expect(mocks.hydrate).toHaveBeenCalledTimes(1);
    mocks.waitingId = "untitled";
    mocks.sessions.untitled = { messages: [{ ...question, rawInput: { questions: [{ question: "Next?" }] } }] };
    await show(target);
    expect(host.textContent).toContain("Next?");
    expect(host.textContent).not.toContain("Should search");
    mocks.liveTurn = mocks.waitingId = null;
    await show(target);
    expect(host.textContent).not.toContain("Should search");
  });

  it("reads a live Cloud plan before it is parked", async () => {
    seed(cloudPath);
    mocks.liveTurn = "waiting";
    mocks.waitingId = "titled";
    mocks.sessions.titled = { messages: [{ ...unfinished, toolKind: "switch_mode", title: "ExitPlanMode",
      status: "pending", rawInput: { plan: "## Fix the tests" } }] };
    await show(workspace(cloudPath, cloudPath, "main", "org-1"));
    expect(host.textContent).toContain("Fix the checksFix the tests");
  });

  it("finds a parked Cloud plan even after its turn ended", async () => {
    seed(cloudPath);
    mocks.chats.push({ id: "recent", folder: cloudPath, title: "Other chat", updatedAt: untitledAt });
    mocks.sessions.titled = { messages: [{ ...unfinished, toolKind: "switch_mode", title: "ExitPlanMode",
      status: "pending", rawInput: { plan: "## Fix the tests" }, rawOutput: { zerosPlanReview: "review" } }] };
    await show(workspace(cloudPath, cloudPath, "main", "org-1"));
    expect(host.textContent).toContain("Fix the checksFix the tests");
  });

  it.each([
    ["a stopped", () => { cloudStatuses.set(cloudPath, "stopped"); }],
    ["an idle running", () => { cloudStatuses.set(cloudPath, "ready"); }],
  ])("shows %s cloud card's last finished work on the row's clock", async (_case, arrange) => {
    arrange();
    seed(cloudPath);
    await show(workspace(cloudPath, cloudPath, "zeros/w-34", "org-1"), rowAt);

    expect(host.textContent).toContain("Fix the checks");
    expect(host.textContent).toContain("Ran the suite; 2 tests still fail");
    expect(host.textContent).not.toContain("Running python3");
    expect(time()).toBe(new Date(rowAt).toISOString());
  });

  it.each([
    ["this Mac's turn", () => { mocks.activity = "running"; }],
    ["another Mac's turn", () => { mocks.liveTurn = "working"; }],
  ])("keeps a cloud card's live call and newest chat while %s runs", async (_case, arrange) => {
    cloudStatuses.set(cloudPath, "busy");
    arrange();
    seed(cloudPath);
    mocks.chats = mocks.chats.map(chat => ({ ...chat as object, title: "Fix the checks" }));
    mocks.sessions = { ...mocks.sessions, untitled: mocks.sessions.titled };
    await show(workspace(cloudPath, cloudPath, "zeros/w-34", "org-1"), rowAt);

    expect(host.textContent).toContain("Running python3 -m unittest discover");
    expect(time()).toBe(new Date(untitledAt).toISOString());
  });

  it.each([
    ["Personal Local", "/fixture/personal-activity", null],
    ["organization Local", "/fixture/org-activity", "org-1"],
  ])("leaves the %s card unchanged", async (_placement, path, organizationId) => {
    seed(path);
    mocks.sessions = { ...mocks.sessions, untitled: mocks.sessions.titled };
    await show(workspace(`${path}-id`, path, "zeros/w-local", organizationId), rowAt);

    expect(host.textContent).toContain("Running python3 -m unittest discover");
    expect(time()).toBe(new Date(untitledAt).toISOString());
  });
});

describe("sidebar workspace hover of another computer", () => {
  const path = "remote://aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/22222222-2222-4222-8222-222222222222";
  const there = { ...workspace(path, path, "zeros/fix-login", null), title: "boston", placement: "remote", createdAt: 0, lastActiveAt: Date.now() - 3 * 3_600_000 } as Workspace;
  const open = (machine: { name: string; connected: boolean; paused?: true }) =>
    act(async () => root.render(createElement(SidebarWorkspaceHoverCard, { ...renderCard(there).props, machine, repositoryName: "web" })));

  it("names the computer, its newest chat and the last of what was said there", async () => {
    mocks.remote = { chat: { title: "Fix login redirect", updatedAt: Date.now() - 2 * 3_600_000 }, messages: [{ id: "1", kind: "text", role: "agent", text: "Added a test.\nAll pass.", createdAt: 1 }] };
    await open({ name: "studio", connected: true });
    expect([...host.querySelectorAll("[data-workspace-preview] > div")].map(row => row.textContent)).toEqual(["studioweb", "Fix login redirect", "Added a test. All pass.", "Open workspace2h ago"]);
    expect(host.querySelector(".lucide-server")?.getAttribute("aria-label")).toBe("Another computer");
    expect([mocks.remotePreview.mock.lastCall, mocks.checkedOutBranch.mock.lastCall]).toEqual([[path], [path, path, true]]);
  });

  it("falls back to the workspace's name and branch, and says that the computer is away without asking it", async () => {
    await open({ name: "studio", connected: false });
    expect([...host.querySelectorAll("[data-workspace-preview] > div")].map(row => row.textContent).slice(0, 3)).toEqual(["studio·Offlineweb", path, "zeros/fix-login"]);
    expect(mocks.checkedOutBranch.mock.lastCall).toEqual([path, path, false]);
    await open({ name: "studio", connected: false, paused: true });
    expect(host.textContent).toContain("studio·Paused by Zeros");
  });

  describe("with a repository on GitHub", () => {
    const pr = { prNumber: 42, prState: "ready", prUrl: "https://github.com/example/web/pull/42" } as const;
    const computer = (change: Partial<Workspace> = {}, rest: Partial<RemoteCheckout> = {}): RemoteCheckout => ({
      workspace: { ...there, baseBranch: "main", prNumber: null, prState: null, prUrl: null, ...change }, originUrl: "https://github.com/example/web",
      head: "alex/fix-login", connected: true, settled: true, account: "", agentsPush: true, publishes: true, renames: true, archives: false, refusals: {}, ...rest,
    });
    const button = (name: string) => [...host.querySelectorAll("button")].find(({ textContent }) => textContent === name);
    beforeEach(() => { mocks.remote = { chat: { key: "chat-there", title: "Fix login redirect", updatedAt: 1 }, messages: [] }; });

    it("asks the newest chat there for a pull request once there is something in it", async () => {
      for (const [hasChanges, create] of [[false, undefined], [true, "This computer needs permission."], [true, undefined]] as const) {
        mocks.hasChanges = hasChanges;
        mocks.computer = computer({}, { refusals: { create } });
        await open({ name: "studio", connected: true });
        expect(mocks.createPr.mock.lastCall![0]).toMatchObject({ chatId: "chat-there", computerHead: "alex/fix-login", disabled: !hasChanges || !!create,
          ...(create && { disabledReason: create }) });
      }
    });

    it("commits, and pushes only where an agent there can", async () => {
      mocks.hasChanges = true;
      for (const [agentsPush, name] of [[true, "Commit and push"], [false, "Commit"]] as const) {
        mocks.send.mockClear();
        mocks.computer = computer(pr, { agentsPush });
        await open({ name: "studio", connected: true });
        await act(async () => button(name)!.click());
        expect([mocks.send.mock.lastCall![0], / push/i.test(mocks.send.mock.lastCall![1].text)]).toEqual(["chat-there", agentsPush]);
      }
    });

    it("offers nothing this device may not do, nothing before it is known, and never Merge", async () => {
      mocks.hasChanges = true;
      mocks.computer = computer(pr, { refusals: { commit: "This device needs permission." } });
      await open({ name: "studio", connected: true });
      expect(button("Commit and push")!.disabled).toBe(true);
      mocks.computer = computer({}, { settled: false });
      await open({ name: "studio", connected: true });
      expect(host.querySelectorAll("button")).toHaveLength(0);
      mocks.hasChanges = false;
      for (const change of [pr, { ...pr, prState: "merged" as const }]) {
        mocks.computer = computer(change);
        await open({ name: "studio", connected: true });
        expect([...host.querySelectorAll("button, a")].map(({ textContent }) => textContent)).toEqual(["Open workspace", "#42"]);
      }
    });

    it("archives there once the pull request is over, where that computer can", async () => {
      for (const [change, archives, name] of [[{ prState: "merged" }, true, "Archive"], [{ prState: "closed" }, true, "Archive"], [{ prState: "merged" }, false, "Open workspace"], [{}, true, "Open workspace"]] as const) {
        mocks.hasChanges = false;
        mocks.computer = computer({ ...pr, ...change }, { archives });
        await open({ name: "studio", connected: true });
        expect([...host.querySelectorAll("button")].map(({ textContent }) => textContent)).toEqual([name]);
      }
    });
  });

  it("reads no computer for a workspace here", async () => {
    await show(workspace("w1", "/fixture/w1", "zeros/w-1", null));
    expect(mocks.remotePreview.mock.lastCall).toEqual([null]);
  });
});
