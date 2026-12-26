// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentMessage } from "@zeros/protocol/agent-messages";

const f = vi.hoisted(() => ({ on: true, listeners: new Set<() => void>(), archived: [] as unknown[], bridge: "connected", retry: vi.fn(async (..._args: unknown[]) => {}),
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
import { useWorkspaceStore } from "../../../state/workspace-store";
import { LimitResumeController } from "../limit-resume-controller";
import { getLimitResumes, LIMIT_RESUME_TICK_MS } from "../limit-resume";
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
  expect(f.retry.mock.calls[0]![0]).toMatchObject({ chatId: "chat", prompt: { id: "turn" }, newChat: false, resumeAs: "resume-1-turn" });
  await vi.advanceTimersByTimeAsync(60 * 60_000);
  expect(f.retry).toHaveBeenCalledOnce();
  expect(f.sessions.ensureSession).not.toHaveBeenCalled();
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
