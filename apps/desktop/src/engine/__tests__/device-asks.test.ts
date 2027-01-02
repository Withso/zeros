// A message from another device runs in a chat's live session, which belongs to
// this computer. It asks before each step there, whatever the chat's own mode
// is, and the chat is in its own mode again afterwards.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { initialAgentControlAvailability } from "@zeros/protocol/agent-control-rollout";
import type { EngineMessage } from "../types";
import type { StartedSince } from "../agents/types";
import { ZerosEngine } from "../index";
import { setAgentControlAvailability } from "../agent-control/availability";
import { closeZerosDb, setZerosDbPathForTesting } from "../db";
import { getChat, upsertChat, type ChatRow } from "../db/chats";
import { engineRuntimeDir } from "../db/paths";
import { upsertRepoByRoot } from "../db/projects";
import type { LocalEnginePorts } from "../local-orchestration/engine-ports";
import type { TransportClient } from "../transport/types";

const POSTURE = "zeros.permissionPosture";
const DEVICE = "11111111-1111-4111-8111-111111111111";

interface Internals {
  router: { register(client: TransportClient): void };
  agents: {
    events: { onSessionUpdate(agent: string, notification: { sessionId: string; update: object }): void };
    ensureAgent(...args: unknown[]): Promise<unknown>;
    prompt(agentId: string, sessionId: string): Promise<unknown>;
    cancel(...args: unknown[]): Promise<void>;
    setMode(agentId: string, sessionId: string, modeId: string): Promise<void>;
    setConfigOption(agentId: string, sessionId: string, id: string, value: string, revision: number): Promise<unknown>;
    modeWouldEndBackground(agentId: string, sessionId: string, modeId: string): boolean;
    eachStep(agentId: string, sessionId: string): unknown;
  };
  sessionAgent: Map<string, string>;
  sessionChat: Map<string, string>;
  sessionLoadResponses: Map<string, { modes?: { currentModeId: string }; configOptions?: { id: string; currentValue: string }[]; configRevision?: number }>;
  conversationExecution: Map<string, string>;
  localOrchestration: { ports: LocalEnginePorts } | null;
  agentSpawnOpts(...args: unknown[]): Promise<unknown>;
  finishTurn(...args: unknown[]): Promise<void>;
  handleMessage(message: EngineMessage, client: TransportClient): Promise<void>;
  clearBusy(): void;
}

const roots: string[] = [];
const engines: Internals[] = [];
let port = 31_400;

/** A running chat with an agent that only notes what it was asked to run in. */
function chat(agentId: string, modeId: string, permissionMode: string, posture?: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-device-asks-"));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-device-asks-repo-"));
  roots.push(root, repo);
  vi.stubEnv("ZEROS_WORKSPACES_DIR", path.join(root, "workspaces"));
  setZerosDbPathForTesting(path.join(root, "zeros.db"));
  upsertRepoByRoot({ repoRoot: repo, name: "repo" });
  setAgentControlAvailability({ ...initialAgentControlAvailability(), localOrchestration: true });
  const state = new ZerosEngine({ root, port: port++ }) as unknown as Internals;
  engines.push(state);
  upsertChat({
    id: "chat", folder: repo, agentId, agentName: agentId, model: null, effort: "high", permissionMode, lastModeId: modeId,
    prePlanModeId: null, fast: false, additionalDirectories: [], title: "chat", createdAt: 1, updatedAt: 1, sessionId: null,
    providerBinding: null, providerMetadata: null, pinned: false, archived: false, sourceChatId: null, kind: null,
  } as ChatRow);
  state.sessionAgent.set("live", agentId);
  state.sessionChat.set("live", "chat");
  state.conversationExecution.set("chat", "live");
  state.sessionLoadResponses.set("live", {
    modes: { currentModeId: modeId },
    ...(posture && { configOptions: [{ id: "mode", currentValue: modeId }, { id: POSTURE, currentValue: posture }], configRevision: 1 }),
  });
  const session = () => state.sessionLoadResponses.get("live")!;
  const runsIn = () => [session().modes?.currentModeId, session().configOptions?.find(o => o.id === POSTURE)?.currentValue].filter(Boolean).join("+");
  const configured = (id: string, value: string) => {
    const { configOptions, configRevision } = session();
    state.agents.events.onSessionUpdate(agentId, { sessionId: "live", update: {
      sessionUpdate: "session_config_options_update", configRevision: configRevision! + 1,
      configOptions: configOptions!.map(o => o.id === id ? { ...o, currentValue: value } : o),
    } });
  };
  vi.spyOn(state, "agentSpawnOpts").mockResolvedValue({ cwd: repo, env: {} });
  vi.spyOn(state, "finishTurn").mockResolvedValue(undefined);
  vi.spyOn(state.agents, "ensureAgent").mockResolvedValue({});
  const setMode = vi.spyOn(state.agents, "setMode").mockImplementation(async (_agent, _session, mode) => {
    if (posture) configured("mode", mode);
    state.agents.events.onSessionUpdate(agentId, { sessionId: "live", update: { sessionUpdate: "current_mode_update", currentModeId: mode } });
  });
  vi.spyOn(state.agents, "setConfigOption").mockImplementation(async (_agent, _session, id, value, revision) => {
    if (revision !== session().configRevision) throw new Error("Session options changed. Select the option again.");
    configured(id, value);
    return session();
  });
  const ran: string[] = [];
  const turns: (() => void)[] = [];
  vi.spyOn(state.agents, "prompt").mockImplementation(() => {
    ran.push(runsIn());
    return new Promise(resolve => turns.push(() => resolve({ stopReason: "end_turn" })));
  });
  /** What the agent says is at work of all that the turn began. */
  const left: StartedSince = { running: false, work: "none" };
  const eachStep = { begin: vi.fn(), end: vi.fn(), ...(agentId === "claude" && { since: () => ({ ...left }) }) };
  vi.spyOn(state.agents, "eachStep").mockReturnValue(eachStep);
  const endsBackground = vi.spyOn(state.agents, "modeWouldEndBackground").mockReturnValue(false);
  const messages: EngineMessage[] = [];
  const client: TransportClient = { id: "window", kind: "local", send: (m) => messages.push(m), close: vi.fn() };
  state.router.register(client);
  /** The mode that the window heard last. */
  const windowShows = () => messages.flatMap(m => m.type === "AGENT_SESSION_UPDATE" && m.notification.update.sessionUpdate === "current_mode_update"
    ? [m.notification.update.currentModeId] : []).at(-1);
  const say = (message: object) => state.handleMessage({ source: "browser", timestamp: 1, agentId, sessionId: "live", executionId: "live", ...message } as unknown as EngineMessage, client);
  const reports = (run: "running" | "idle" | null, tasks: object[] = []) => state.agents.events.onSessionUpdate(agentId, { sessionId: "live", update: {
    sessionUpdate: "background_tasks_update", tasks, waiting: false, activity: run && { state: run, startedAt: 1 },
  } });
  const { ports } = state.localOrchestration!;
  const settled = vi.fn();
  const claim = { current: () => true, dispatch: () => true, settled };
  const request = { chatId: "chat", agentId, folder: repo, env: {}, text: "Go on" };
  return {
    state, ports, ran, runsIn, setMode, settled, left, eachStep, endsBackground, messages, windowShows, say, reports, claim, request,
    window: (turnId: string, more: object = {}) => say({ type: "AGENT_PROMPT", id: turnId, userMessageId: turnId, prompt: [{ type: "text", text: "From here" }], ...more }),
    device: (turnId = DEVICE) => ports.startTurn({ ...request, turnId, asksEachStep: true }, claim),
    async end() {
      await vi.waitFor(() => expect(turns.length).toBeGreaterThan(0));
      turns.shift()!();
    },
  };
}

afterEach(() => {
  for (const state of engines.splice(0)) state.clearBusy();
  setAgentControlAvailability(initialAgentControlAvailability());
  closeZerosDb();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (roots.length > 0) {
    const dir = roots.pop()!;
    fs.rmSync(engineRuntimeDir(dir), { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("A message from another device", () => {
  it.each([
    ["claude", "bypass", "danger", undefined, "default"],
    ["claude", "auto", "auto", undefined, "default"],
    ["claude", "plan", "plan", undefined, "plan"],
    ["codex", "full-access", "danger", undefined, "ask"],
    ["codex", "auto-edit", "auto", undefined, "ask"],
    ["codex", "read-only", "plan", undefined, "read-only"],
    ["opencode", "build", "danger", "bypass", "build+ask"],
    ["opencode", "plan", "plan", "bypass", "plan+ask"],
  ])("asks before each step in an open %s chat in %s", async (agentId, modeId, permissionMode, posture, asks) => {
    const { device, ran, end, runsIn, settled } = chat(agentId, modeId, permissionMode, posture);
    const before = runsIn();
    expect((await device()).kind).toBe("accepted");
    await end();
    expect(ran).toEqual([asks]);
    await vi.waitFor(() => expect(settled).toHaveBeenCalledWith("completed"));
    await vi.waitFor(() => expect(runsIn()).toBe(before));
    expect(getChat("chat")).toMatchObject({ lastModeId: modeId, permissionMode });
  });

  it("sends nothing when the switch fails", async () => {
    const { device, setMode, ran, runsIn, eachStep } = chat("claude", "bypass", "danger");
    setMode.mockRejectedValueOnce(new Error("no"));
    expect((await device()).kind).toBe("failed");
    expect(ran).toEqual([]);
    await vi.waitFor(() => expect(eachStep.end).toHaveBeenCalled());
    expect(runsIn()).toBe("bypass");
  });

  it("tries a changed OpenCode session once more, and sends nothing if that fails too", async () => {
    const { device, state, ran, end, settled } = chat("opencode", "build", "danger", "bypass");
    vi.mocked(state.agents.setConfigOption).mockRejectedValueOnce(new Error("Session options changed."));
    expect((await device()).kind).toBe("accepted");
    await end();
    await vi.waitFor(() => expect(settled).toHaveBeenCalled());
    await vi.waitFor(() => expect(state.sessionLoadResponses.get("live")!.configOptions!.at(-1)!.currentValue).toBe("bypass"));
    vi.mocked(state.agents.setConfigOption).mockRejectedValueOnce(new Error("no")).mockRejectedValueOnce(new Error("no"));
    expect((await device("second")).kind).toBe("failed");
    expect(ran).toEqual(["build+ask"]);
  });

  it("leaves the mode alone for a device that may act freely", async () => {
    const { ports, claim, request, ran, setMode, eachStep, end } = chat("claude", "bypass", "danger");
    expect((await ports.startTurn({ ...request, turnId: DEVICE }, claim)).kind).toBe("accepted");
    await end();
    expect(ran).toEqual(["bypass"]);
    expect(setMode).not.toHaveBeenCalled();
    expect(eachStep.begin).not.toHaveBeenCalled();
  });

  it("changes nothing for the window and for another agent", async () => {
    const { ports, request, ran, setMode, eachStep, end, window } = chat("claude", "bypass", "danger");
    void window("first");
    await end();
    await vi.waitFor(async () => expect((await ports.startTurn({ ...request, turnId: "agent" })).kind).toBe("accepted"));
    await end();
    expect(ran).toEqual(["bypass", "bypass"]);
    expect(setMode).not.toHaveBeenCalled();
    expect(eachStep.begin).not.toHaveBeenCalled();
  });

  it("waits while something runs that the switch would end, and hears when that is over", async () => {
    const { device, endsBackground, ports, reports, setMode, eachStep } = chat("claude", "bypass", "danger");
    const queue = vi.fn();
    ports.ownerQueue = queue;
    endsBackground.mockReturnValue(true);
    reports("idle", [{ taskId: "server" }]);
    expect(await device()).toMatchObject({ kind: "busy", backgroundRestart: true });
    expect(setMode).not.toHaveBeenCalled();
    expect(eachStep.begin).not.toHaveBeenCalled();
    expect(queue).not.toHaveBeenCalled();
    endsBackground.mockReturnValue(false);
    reports("idle");
    expect(queue).toHaveBeenCalledExactlyOnceWith("chat", "end");
    expect((await device()).kind).toBe("accepted");
  });

  it.each(["command", "agent"] as const)("asks on while a %s of it is left, and goes back after the run that follows", async work => {
    const { device, end, left, settled, runsIn, ports, windowShows, reports, messages, say, state } = chat("claude", "auto", "auto");
    await device();
    expect(windowShows()).toBe("default");
    left.work = work;
    reports("running", [{ taskId: "one" }]);
    await end();
    await vi.waitFor(() => expect(settled).toHaveBeenCalled());
    await vi.waitFor(() => expect(windowShows()).toBe("auto"));
    expect(ports.liveChat("chat").modeId).toBe("default");
    expect(ports.asksEachStep!("chat")).toBe(true);
    await say({ type: "AGENT_LOAD_SESSION", id: "reload", chatId: "chat", cwd: "/", env: {} });
    expect(messages.find(m => m.type === "AGENT_SESSION_LOADED")).toMatchObject({ response: { modes: { currentModeId: "auto" } } });
    left.work = "none";
    reports("idle");
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(runsIn()).toBe("default");
    left.running = true;
    reports("running");
    left.running = false;
    reports("idle");
    await vi.waitFor(() => expect(runsIn()).toBe("auto"));
    expect(ports.asksEachStep!("chat")).toBe(false);
    expect(state.agents.setMode).toHaveBeenCalledTimes(2);
  });

  it("goes back when the agent's program has ended", async () => {
    const { device, end, left, settled, runsIn, reports } = chat("claude", "auto", "auto");
    await device();
    left.work = "command";
    await end();
    await vi.waitFor(() => expect(settled).toHaveBeenCalled());
    left.work = "none";
    reports(null);
    await vi.waitFor(() => expect(runsIn()).toBe("auto"));
  });

  it.each([
    ["auto", "auto", "command", "sends"], ["auto", "auto", "agent", "waits"],
    ["bypass", "danger", "command", "waits"], ["bypass", "danger", "agent", "waits"],
  ] as const)("the window's next message in %s (%s) with a %s left: %s", async (modeId, permissionMode, work, outcome) => {
    const { device, end, left, settled, ran, window, messages, endsBackground, windowShows } = chat("claude", modeId, permissionMode);
    await device();
    left.work = work;
    await end();
    await vi.waitFor(() => expect(settled).toHaveBeenCalled());
    await vi.waitFor(() => expect(windowShows()).toBe(modeId));
    endsBackground.mockImplementation((_agent, _session, mode) => mode === "bypass");
    void window("next");
    if (outcome === "waits") {
      await vi.waitFor(() => expect(messages.find(m => m.type === "AGENT_PROMPT_FAILED")).toMatchObject({ localPromptDeferred: "background-restart" }));
      expect(ran).toEqual(["default"]);
      void window("next", { localBackgroundOverride: true });
    }
    await vi.waitFor(() => expect(ran).toEqual(["default", modeId]));
  });

  it("keeps the first mode through a second message, and the windows see that it asks again", async () => {
    const { device, end, left, settled, ran, runsIn, windowShows } = chat("claude", "bypass", "danger");
    await device();
    left.work = "command";
    await end();
    await vi.waitFor(() => expect(settled).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(windowShows()).toBe("bypass"));
    expect((await device("second")).kind).toBe("accepted");
    expect(windowShows()).toBe("default");
    left.work = "none";
    await vi.waitFor(() => expect(ran).toEqual(["default", "default"]));
    await end();
    await vi.waitFor(() => expect(runsIn()).toBe("bypass"));
  });

  it("asks on when a window sets the saved mode again, and is free once a person picks one", async () => {
    const { device, end, say, messages, runsIn, ports, settled } = chat("claude", "bypass", "danger");
    await device();
    await say({ type: "AGENT_SET_MODE", id: "opened", modeId: "bypass" });
    expect(messages.find(m => m.type === "AGENT_MODE_CHANGED")).toMatchObject({ requestId: "opened", modeId: "default" });
    expect(runsIn()).toBe("default");
    await ports.setMode("chat", "bypass");
    expect(runsIn()).toBe("default");
    await say({ type: "AGENT_SET_MODE", id: "picked", modeId: "accept-edits", picked: true });
    expect(messages.filter(m => m.type === "AGENT_MODE_CHANGED").at(-1)).toMatchObject({ requestId: "picked", modeId: "accept-edits" });
    expect(ports.asksEachStep!("chat")).toBe(false);
    await end();
    await vi.waitFor(() => expect(settled).toHaveBeenCalled());
    expect(runsIn()).toBe("accept-edits");
  });

  it("goes back to the mode that was saved meanwhile", async () => {
    const { device, end, runsIn } = chat("claude", "bypass", "danger");
    await device();
    upsertChat({ ...getChat("chat")!, lastModeId: "accept-edits", permissionMode: "auto" });
    await end();
    await vi.waitFor(() => expect(runsIn()).toBe("accept-edits"));
  });

  it.each([["accept-edits", "accept-edits"], [null, "auto"]])("leaves Plan once its plan was approved (before it: %s)", async (prePlanModeId, modeId) => {
    const { device, end, runsIn, state } = chat("claude", "plan", "plan");
    upsertChat({ ...getChat("chat")!, prePlanModeId });
    await device();
    state.agents.events.onSessionUpdate("claude", { sessionId: "live", update: { sessionUpdate: "current_mode_update", currentModeId: "default" } });
    await end();
    await vi.waitFor(() => expect(runsIn()).toBe(modeId));
    expect(getChat("chat")).toMatchObject({ lastModeId: modeId, permissionMode: "auto", prePlanModeId: null });
  });

  it.each(["plan", "default"])("asks on when its plan is approved at this computer, and is free with the next pick (Claude is in %s by then)", async already => {
    const { device, end, runsIn, state, say, messages, ports } = chat("claude", "plan", "plan");
    const answered = () => messages.filter(m => m.type === "AGENT_MODE_CHANGED").at(-1);
    await device();
    state.agents.events.onSessionUpdate("claude", { sessionId: "live", update: { sessionUpdate: "current_mode_update", currentModeId: already } });
    await say({ type: "AGENT_SET_MODE", id: "approved", modeId: "bypass", picked: true });
    upsertChat({ ...getChat("chat")!, lastModeId: "bypass", permissionMode: "danger" });
    expect(answered()).toMatchObject({ requestId: "approved", modeId: "default" });
    expect(runsIn()).toBe("default");
    expect(ports.asksEachStep!("chat")).toBe(true);
    await say({ type: "AGENT_SET_MODE", id: "picked", modeId: "accept-edits", picked: true });
    expect(answered()).toMatchObject({ requestId: "picked", modeId: "accept-edits" });
    expect(ports.asksEachStep!("chat")).toBe(false);
    await end();
  });

  it("is in the mode from before Plan once a plan that was approved at this computer is done", async () => {
    const { device, end, runsIn, say, ran } = chat("claude", "plan", "plan");
    await device();
    await vi.waitFor(() => expect(ran).toEqual(["plan"]));
    await say({ type: "AGENT_SET_MODE", id: "approved", modeId: "bypass", picked: true });
    upsertChat({ ...getChat("chat")!, lastModeId: "bypass", permissionMode: "danger" });
    await end();
    await vi.waitFor(() => expect(runsIn()).toBe("bypass"));
    expect((await device("second")).kind).toBe("accepted");
    await vi.waitFor(() => expect(ran).toEqual(["plan", "default"]));
    await end();
  });

  it("asks in the next message too after a person gave an OpenCode chat Full access meanwhile", async () => {
    const { device, end, runsIn, state, settled, ran } = chat("opencode", "build", "auto", "ask");
    await device();
    await vi.waitFor(() => expect(ran).toEqual(["build+ask"]));
    await state.agents.setConfigOption("opencode", "live", POSTURE, "bypass", state.sessionLoadResponses.get("live")!.configRevision!);
    upsertChat({ ...getChat("chat")!, permissionMode: "danger" });
    await end();
    await vi.waitFor(() => expect(settled).toHaveBeenCalledOnce());
    expect((await device("second")).kind).toBe("accepted");
    await vi.waitFor(() => expect(ran).toEqual(["build+ask", "build+ask"]));
    await end();
    await vi.waitFor(() => expect(runsIn()).toBe("build+bypass"));
  });

  it("is in its own mode again after a stop and after an error", async () => {
    const { device, runsIn, state, say, settled, messages } = chat("claude", "bypass", "danger");
    vi.spyOn(state.agents, "cancel").mockResolvedValue(undefined);
    let stop!: () => void;
    vi.mocked(state.agents.prompt).mockImplementationOnce(() => new Promise(resolve => { stop = () => resolve({ stopReason: "cancelled" }); }));
    await device();
    await vi.waitFor(() => expect(stop).toBeDefined());
    void say({ type: "AGENT_CANCEL", id: "stop" });
    stop();
    await vi.waitFor(() => expect(settled).toHaveBeenCalledWith("cancelled"));
    await vi.waitFor(() => expect(runsIn()).toBe("bypass"));
    vi.mocked(state.agents.prompt).mockRejectedValueOnce(new Error("broken"));
    expect((await device("second")).kind).toBe("accepted");
    await vi.waitFor(() => expect(settled).toHaveBeenCalledWith("failed"));
    await vi.waitFor(() => expect(runsIn()).toBe("bypass"));
    expect(messages.length).toBeGreaterThan(0);
  });

  it("asks in a turn that no person wrote until somebody writes at this computer", async () => {
    const { device, end, ports, request, ran, runsIn, window } = chat("claude", "bypass", "danger");
    await device();
    await end();
    await vi.waitFor(() => expect(runsIn()).toBe("bypass"));
    expect((await ports.startTurn({ ...request, turnId: "note" })).kind).toBe("accepted");
    await end();
    await vi.waitFor(() => expect(runsIn()).toBe("bypass"));
    void window("here");
    await end();
    await vi.waitFor(async () => expect((await ports.startTurn({ ...request, turnId: "later-note" })).kind).toBe("accepted"));
    await end();
    expect(ran).toEqual(["default", "default", "bypass", "bypass"]);
  });

  it("keeps the engine from being replaced while it asks", async () => {
    const { device, end, state, runsIn } = chat("codex", "full-access", "danger");
    const idle = () => (state as unknown as { isProfileIdle(): boolean }).isProfileIdle();
    Object.assign(state, { running: true });
    vi.spyOn(state as unknown as { activeAgentExecutionCount(): number }, "activeAgentExecutionCount").mockReturnValue(0);
    Object.defineProperty((state as unknown as { activityHeartbeat: object }).activityHeartbeat, "idle", { get: () => true });
    expect(idle()).toBe(true);
    await device();
    expect(idle()).toBe(false);
    await end();
    await vi.waitFor(() => expect(runsIn()).toBe("full-access"));
    expect(idle()).toBe(true);
  });
});
