// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentMessage } from "@zeros/protocol/agent-messages";

const f = vi.hoisted(() => ({ on: true, listeners: new Set<() => void>(), archived: [] as unknown[], bridge: "connected", retry: vi.fn(async (..._args: unknown[]) => {}), lifecycle: vi.fn(),
  sessions: {
    getCloseActivity: vi.fn(() => ({ running: false, queuedCount: 0 })), hydrateChat: vi.fn(async () => {}), ensureSession: vi.fn(async (_id: string, ..._rest: unknown[]) => {}),
    loadIntoChat: vi.fn(async (_id: string, ..._rest: unknown[]) => true),
    recoverCloudPrompt: vi.fn(async () => false), getSession: vi.fn((_id: string): unknown => undefined),
  } }));
vi.mock("../sessions-hooks", () => ({ useAgentSessions: () => f.sessions }));
vi.mock("../retry-agent-turn", () => ({ retryAgentTurn: f.retry }));
vi.mock("../../settings/resume-at-limit-reset", () => ({ getResumeAtLimitReset: () => f.on,
  subscribeResumeAtLimitReset: (listener: () => void) => { f.listeners.add(listener); return () => f.listeners.delete(listener); } }));
vi.mock("../../../state/use-projects", () => ({ useLiveWorkspaces: () => ({ workspaces: [] }), useArchivedWorkspaceRows: () => ({ workspaces: f.archived }), useProjects: () => ({ projects: [] }) }));
vi.mock("../../../platform/bridge/active-bridge", () => ({ getActiveBridge: () => ({ status: f.bridge }), onActiveBridgeChange: () => () => {} }));
vi.mock("../../team/team-store", async (original) => ({ ...await original<object>(), getTeamStoreState: () => ({ me: { user: { id: "person" } } }) }));
vi.mock("../../../platform/cloud-workspaces", async (original) => ({ ...await original<object>(), changeCloudWorkspaceLifecycle: f.lifecycle }));
import { cloudScopedId, cloudWorkspaceKey } from "../../../platform/bridge/cloud-workspace-key";
import type { CloudWorkspaceDocument } from "../../../platform/cloud-workspaces";
import { acceptCloudWorkspaceDocument, clearCloudWorkspaceCatalog, manageCloudWorkspace } from "../../../state/cloud-workspace-catalog";
import { useWorkspaceStore } from "../../../state/workspace-store";
import { askAutoFix } from "../../../shell/pr/auto-fix";
import { LimitResumeController } from "../limit-resume-controller";
import { getLimitResumes, LIMIT_RESUME_TICK_MS, noteCloudMessageSent } from "../limit-resume";
import { BLANK, useSessionsStore } from "../sessions-store";

const START = Date.parse("2026-12-26T02:00:00Z"), RESET = START + 60 * 60_000, FOLDER = "/repo/checkout";
const chat = { id: "chat", folder: FOLDER, agentId: "claude", agentName: "Claude", model: null, effort: "high", permissionMode: "danger", title: "Fix", createdAt: 1, updatedAt: 1 };
const stopped = (turnId: string): AgentMessage[] => [
  { id: turnId, kind: "text", role: "user", text: "Fix the race", createdAt: START },
  { id: `notice-${turnId}`, kind: "error_notice", severity: "error", recoverable: false, message: "limit", createdAt: START + 1_000, limitResetsAt: RESET,
    turnFailure: { turnId, kind: "rate-limited" } },
];
const roots: Root[] = [];
const mount = () => { const root = createRoot(document.createElement("div")); roots.push(root); act(() => root.render(createElement(LimitResumeController))); };
const unmount = () => act(() => { for (const root of roots.splice(0)) root.unmount(); });

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers({ now: START }); localStorage.clear(); vi.clearAllMocks();
  f.on = true; f.archived = []; f.bridge = "connected";
  useWorkspaceStore.setState({ chats: [chat] as never });
  useSessionsStore.setState({ sessions: { chat: { ...BLANK, agentId: "claude", cwd: FOLDER, status: "streaming", transcriptState: "resident", messages: [], sessionId: "live" } } });
  f.sessions.getSession.mockImplementation((id: string) => useSessionsStore.getState().sessions[id]);
  f.sessions.loadIntoChat.mockImplementation(async (id: string) => { useSessionsStore.getState().patchSession(id, { sessionId: "live", status: "ready" }); return true; });
});
afterEach(() => { unmount(); vi.useRealTimers(); });
const end = (turnId = "turn") => act(async () => {
  useSessionsStore.getState().patchSession("chat", { status: "failed", messages: stopped(turnId) });
  await vi.advanceTimersByTimeAsync(300);
});

it("resumes a stopped chat without any view of it, and sends it only once", async () => {
  mount();
  await end();
  await vi.advanceTimersByTimeAsync(RESET - START);
  await vi.advanceTimersByTimeAsync(3 * LIMIT_RESUME_TICK_MS);
  expect(f.retry).toHaveBeenCalledOnce();
  expect(f.retry.mock.calls[0]![0]).toMatchObject({ chatId: "chat", prompt: { id: "turn" }, newChat: false, resumeAs: { id: "resume-1-turn" } });
  await vi.advanceTimersByTimeAsync(60 * 60_000);
  expect(f.retry).toHaveBeenCalledOnce();
  expect(f.sessions.ensureSession).not.toHaveBeenCalled();
});

it("hands Retry the way to ask Auto-fix, for a chat that stopped at its note", async () => {
  mount();
  await end();
  await vi.advanceTimersByTimeAsync(RESET - START + 3 * LIMIT_RESUME_TICK_MS);
  expect(f.retry.mock.calls[0]![1]).toMatchObject({ askAutoFix });
});

it("starts the agent of a chat that was closed over a restart, and waits for the engine", async () => {
  mount(); await end(); unmount();
  expect(getLimitResumes()).toBeNull();
  useSessionsStore.setState({ sessions: {} }); f.bridge = "disconnected";
  vi.setSystemTime(RESET + 60 * 60_000);
  f.sessions.hydrateChat.mockImplementation(async () => {
    useSessionsStore.getState().setSession("chat", { ...BLANK, agentId: "claude", cwd: FOLDER, status: "idle", transcriptState: "resident", messages: stopped("turn") });
  });
  f.sessions.loadIntoChat.mockImplementation(async () => false);
  f.sessions.ensureSession.mockImplementation(async () => { useSessionsStore.getState().patchSession("chat", { sessionId: "new", status: "ready" }); });
  mount();
  await vi.advanceTimersByTimeAsync(5 * LIMIT_RESUME_TICK_MS);
  expect(f.sessions.hydrateChat).not.toHaveBeenCalled();
  f.bridge = "connected";
  await vi.advanceTimersByTimeAsync(2 * LIMIT_RESUME_TICK_MS);
  expect(f.sessions.ensureSession).toHaveBeenCalledExactlyOnceWith("chat", "claude", expect.objectContaining({ cwd: FOLDER }));
  expect(f.retry).toHaveBeenCalledOnce();
});

it.each([
  ["on its agent", { status: "failed" }, 1],
  ["after a restart", { status: "ready", turnFailed: true }, 1],
  ["in a cloud workspace", { status: "ready", foregroundTurnId: "turn", cloudOutbox: { rows: [], states: { turn: "failed" }, pendingCount: 0, waiting: false } }, 1],
  ["with an answer", { status: "ready" }, 0],
  ["while the setting is off", { status: "failed" }, 0],
] as const)("reads a chat again once that let go of its messages when its turn ended %s", async (name, end, reads) => {
  f.on = name !== "while the setting is off";
  mount();
  await act(async () => {
    useSessionsStore.getState().patchSession("chat", { ...end, transcriptState: "cold", messages: [] } as never);
    await vi.advanceTimersByTimeAsync(10 * LIMIT_RESUME_TICK_MS);
  });
  expect(f.sessions.hydrateChat).toHaveBeenCalledTimes(reads);
});

it("gives up when the workspace was archived, and when the setting is turned off", async () => {
  f.archived = [{ id: "ws", path: FOLDER, repoRoot: "/repo", archivedAt: 1 }];
  mount(); await end();
  await vi.advanceTimersByTimeAsync(2 * (RESET - START));
  expect(f.retry).not.toHaveBeenCalled();
  unmount(); f.archived = []; localStorage.clear(); vi.setSystemTime(START);
  mount(); await end("again");
  f.on = false; for (const listener of f.listeners) listener();
  await vi.advanceTimersByTimeAsync(2 * (RESET - START));
  expect(f.retry).not.toHaveBeenCalled();
});

it("lets one of two windows send", async () => {
  let free: Promise<void> = Promise.resolve();
  Object.defineProperty(navigator, "locks", { configurable: true, value: { request: (_name: string, _options: unknown, run: () => Promise<void>) => (free = free.then(run)) } });
  mount(); mount();
  await end();
  await vi.advanceTimersByTimeAsync(RESET - START + 4 * LIMIT_RESUME_TICK_MS);
  expect(f.retry).toHaveBeenCalledOnce();
  Reflect.deleteProperty(navigator, "locks");
});

describe("in a cloud workspace", () => {
  const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
  const id = cloudScopedId(target, "chat"), folder = cloudWorkspaceKey(target);
  let version = 0;
  let lastStop: string | null = null;
  const document = (status: string) => ({ personStoppedAt: lastStop, id: target.workspaceId, organizationId: target.organizationId, teamId: target.organizationId, name: "Cloud", placement: "cloud", ownerUserId: target.organizationId,
    createdBy: target.organizationId, status, version: ++version, error: null, createdAt: "2026-12-26T00:00:00Z", updatedAt: "2026-12-26T00:00:00Z", deletedAt: null,
    capabilities: { promptOutbox: 1, canWrite: true, canEdit: true, canManage: true, canStart: true, startUnavailableReason: null },
    repository: { forge: "github.com", owner: "example", name: "app", revision: "main" },
    generation: { number: 1, architecture: "linux/amd64", resources: { cpuMillicores: 1, memoryMiB: 1, storageMiB: 1 }, observedState: "running", lastObservedAt: "2026-12-26T00:00:00Z" } }) as unknown as CloudWorkspaceDocument;
  const machine = (status: string) => act(async () => { acceptCloudWorkspaceDocument(document(status)); });
  const press = (operation: "stop" | "restart" | "archive") => act(async () => { await manageCloudWorkspace(target, operation); });
  /** The person presses Stop here, or this app only sees in its list that the workspace was stopped. */
  const stopFrom = (where: string) => where === "here" ? press("stop")
    : act(async () => { lastStop = new Date().toISOString(); acceptCloudWorkspaceDocument(document("stopping")); });
  const EVERY_STOP = ["a click", "the setting"].flatMap((how) => ["here", "on another device"].map((where) => [how, where] as const));
  const limit = (turnId: string) => act(async () => {
    noteCloudMessageSent(id, turnId, lastStop);
    useSessionsStore.getState().patchSession(id, { status: "ready", messages: stopped(turnId), cloudOutbox: { rows: [], states: { [turnId]: "failed" }, pendingCount: 0, waiting: false } } as never);
    await vi.advanceTimersByTimeAsync(300);
  });
  /** The chat stopped at its limit and waits, asked by a click or by the setting. */
  const wait = async (how: string) => {
    f.on = how === "the setting";
    await machine("ready");
    mount(); await limit("turn");
    if (how === "a click") expect(getLimitResumes()!.wait(id)).toBe(true);
  };
  const pastReset = () => vi.advanceTimersByTimeAsync(RESET - Date.now() + 5 * LIMIT_RESUME_TICK_MS);

  beforeEach(() => {
    version = 0; clearCloudWorkspaceCatalog();
    lastStop = null;
    f.lifecycle.mockImplementation(async (_target: unknown, operation: string) => {
      if (operation !== "restart") lastStop = new Date().toISOString();
      return document(({ stop: "stopping", restart: "stopping", archive: "archiving" } as Record<string, string>)[operation]!);
    });
    useWorkspaceStore.setState({ chats: [{ ...chat, id, folder }] as never });
    useSessionsStore.setState({ sessions: { [id]: { ...BLANK, agentId: "claude", cwd: folder, status: "streaming", transcriptState: "resident", messages: [] } } });
  });
  afterEach(() => { unmount(); clearCloudWorkspaceCatalog(); });

  it.each(EVERY_STOP)("Stop just before the reset ends the resume for good (%s, stopped %s)", async (how, where) => {
    await wait(how);
    await vi.advanceTimersByTimeAsync(RESET - START - 2_000);
    await stopFrom(where); await machine("stopped");
    await pastReset();
    // Opening the workspace again brings nothing back.
    await machine("waking"); await machine("ready");
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(f.sessions.recoverCloudPrompt).not.toHaveBeenCalled(); expect(f.retry).not.toHaveBeenCalled();
  });
  it.each(EVERY_STOP)("Stop while the message's receipt is being read ends it too (%s, stopped %s)", async (how, where) => {
    await wait(how);
    let answer!: (sent: boolean) => void;
    f.sessions.recoverCloudPrompt.mockImplementationOnce(() => new Promise<boolean>((resolve) => { answer = resolve; }));
    await pastReset();
    expect(f.sessions.recoverCloudPrompt).toHaveBeenCalledOnce();
    await stopFrom(where); answer(false);
    await machine("stopped"); await machine("ready");
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(f.retry).not.toHaveBeenCalled();
  });
  it.each(["a click", "the setting"])("a machine that went to sleep by itself still resumes (%s)", async (how) => {
    await wait(how);
    await machine("stopping"); await machine("stopped");
    await pastReset();
    expect(f.retry).toHaveBeenCalledOnce();
    // The server refuses it if someone has stopped the workspace and this app hasn't heard of it yet.
    expect(f.retry.mock.calls[0]![0]).toMatchObject({ resumeAs: { id: "resume-1-turn", lastStop: null } });
  });
  it("Restart keeps the resume, and Archive ends it", async () => {
    await wait("a click"); await press("restart"); await machine("ready"); await pastReset();
    expect(f.retry).toHaveBeenCalledOnce();
    vi.setSystemTime(START); await limit("next");
    expect(getLimitResumes()!.wait(id)).toBe(true);
    await press("archive"); await pastReset();
    expect(f.retry).toHaveBeenCalledOnce();
  });
  it("a new message sent after Stop waits for its own limit", async () => {
    await wait("the setting"); await press("stop"); await machine("stopped");
    await machine("ready"); await limit("new");
    await pastReset();
    expect(f.retry).toHaveBeenCalledOnce();
    expect(f.retry.mock.calls[0]![0]).toMatchObject({ prompt: { id: "new" } });
  });
});
