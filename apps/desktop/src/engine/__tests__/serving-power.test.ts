import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MacAccess } from "../host/mac-access";
import { MachineRemovedError } from "../host/named-room";
import { ZerosEngine } from "../index";
import { ServingPower } from "../serving-power";

const account = randomUUID();
const config = { account, origin: "https://zeros-relay-staging.example.workers.dev", base: "https://example.test", selection: "all" as const };
interface Internals {
  independent: boolean; running: boolean;
  activityHeartbeat: { start(): void; stop(): void; refresh(): void };
  local: { replaceDesktopAuthority(): void };
  sessionAgent: Map<string, string>;
  sessionChat: Map<string, string>;
  sessionLoadResponses: Map<string, unknown>;
  pendingPermissionRequests: Map<string, unknown>;
  pendingQuestionRequests: Map<string, unknown>;
  enterPrompt(prompt: object): void;
  exitPrompt(prompt: object): void;
  clearBusy(): void;
}

let root: string, engine: Internals, held: number, taken: number, power: ServingPower;
let endpoint: ReturnType<ZerosEngine["desktopEndpoint"]>;

beforeEach(async () => {
  vi.useFakeTimers();
  root = await realpath(await mkdtemp(path.join(tmpdir(), "zeros-serving-power-")));
  const profile = new ZerosEngine({ root, port: 29_885 });
  engine = profile as unknown as Internals;
  Object.assign(engine, { independent: true, running: true });
  vi.spyOn(engine.local, "replaceDesktopAuthority").mockImplementation(() => {});
  held = taken = 0;
  power = new ServingPower(() => {
    held++;
    taken++;
    return { release: () => { held--; } };
  });
  endpoint = profile.desktopEndpoint(undefined, power.engine);
  engine.activityHeartbeat.start();
});

afterEach(async () => {
  engine.activityHeartbeat.stop();
  engine.clearBusy();
  vi.useRealTimers();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

function mac() {
  const runs: Array<{ removed(): void; end(): void }> = [], state: { error?: Error } = {};
  const start = async ({ signal, removed }: { signal: AbortSignal; removed(): void }) => {
    let end!: () => void;
    const ended = new Promise<void>(resolve => { end = resolve; signal.addEventListener("abort", () => resolve()); });
    runs.push({ removed, end });
    if (state.error) throw state.error;
    return { hostId: account, ready: Promise.resolve(), ended, outcome: Promise.resolve(null), refresh() {}, reachableSince: () => undefined };
  };
  const access = new MacAccess({ data: root, profileKey: randomBytes(32), ports: {} as never, changed: power.serving }, start, async () => {}, () => () => {});
  const tell = (on: boolean) => access.accept({ type: "host.macAccess", id: randomUUID(), account, config: on ? config : null }, () => {});
  return { access, runs, state, tell };
}

const turn = () => ({ sessionId: randomUUID(), agentId: "claude", chatId: null, turnId: randomUUID(), promptId: randomUUID(), startedAt: Date.now(), lastActivityAt: Date.now() });

it("lets the computer sleep while remote access is off and nothing works", async () => {
  endpoint.attach(() => {}, {}).detach();
  await mac().tell(false);
  expect(taken).toBe(0);
});

it("holds it from switching remote access on until it is off or signed out, also between two connectors", async () => {
  const { access, runs, tell } = mac();
  const app = endpoint.attach(() => {}, {});
  await tell(true);
  expect(held).toBe(1);
  runs[0]!.end();
  await vi.advanceTimersByTimeAsync(500);
  expect(access.active).toBe(false);
  expect(held).toBe(1);
  await vi.advanceTimersByTimeAsync(500);
  app.detach();
  expect([runs.length, held, taken]).toEqual([2, 1, 1]);

  const off = tell(false);
  expect(held).toBe(0);
  await off;
  await tell(true);
  expect(held).toBe(1);
  await access.stop();
  expect(held).toBe(0);
});

it("releases it when this Mac is removed from the account, while it serves and at its next start", async () => {
  const { runs, state, tell } = mac();
  endpoint.attach(() => {}, {});
  await tell(true);
  runs[0]!.removed();
  expect(held).toBe(0);
  await vi.advanceTimersByTimeAsync(60_000);
  expect([runs.length, held]).toEqual([1, 0]);

  state.error = new MachineRemovedError();
  await tell(true);
  expect(held).toBe(0);
});

it("holds it for a first start that failed only while an app is there to try again", async () => {
  const { state, tell } = mac();
  const app = endpoint.attach(() => {}, {});
  state.error = new Error("offline");
  await tell(true);
  expect(held).toBe(1);
  app.detach();
  expect(held).toBe(0);
});

it("holds it for an agent only without an app, until the last turn ends", () => {
  const app = endpoint.attach(() => {}, {}), first = turn(), second = turn();
  engine.enterPrompt(first);
  engine.enterPrompt(second);
  expect(held).toBe(0);
  app.detach();
  expect(held).toBe(1);
  engine.exitPrompt(first);
  expect(held).toBe(1);
  engine.exitPrompt(second);
  expect([held, taken]).toEqual([0, 1]);

  const third = turn();
  engine.enterPrompt(third);
  expect(held).toBe(1);
  endpoint.attach(() => {}, {});
  expect(held).toBe(0);
});

it("doesn't hold it for a turn that waits for its person, unless its background work goes on", () => {
  const waiting = turn();
  engine.sessionAgent.set(waiting.sessionId, "claude");
  engine.enterPrompt(waiting);
  expect(held).toBe(1);
  engine.pendingPermissionRequests.set("permission", { request: { sessionId: waiting.sessionId } });
  vi.advanceTimersByTime(3_000);
  expect(held).toBe(0);
  engine.sessionLoadResponses.set(waiting.sessionId, { backgroundTasks: { tasks: [{}] } });
  vi.advanceTimersByTime(3_000);
  expect(held).toBe(1);
  engine.sessionLoadResponses.delete(waiting.sessionId);
  engine.pendingPermissionRequests.clear();
  engine.exitPrompt(waiting);
  expect(held).toBe(0);
});

it("stays released once the engine ends", async () => {
  await mac().tell(true);
  power.release();
  expect(held).toBe(0);
  engine.enterPrompt(turn());
  expect([held, taken]).toEqual([0, 1]);
});

it.each(["approval", "question", "idle parent"])("counts a parked %s for quit without keeping the Mac awake", parked => {
  const frames: Record<string, unknown>[] = [];
  const desktop = endpoint.attach(line => { frames.push(JSON.parse(line)); }, {});
  const prompt = turn(), { sessionId } = prompt;
  engine.sessionAgent.set(sessionId, "claude");
  engine.enterPrompt(prompt);
  expect(frames.at(-1)).toMatchObject({ workingAgents: 1, needsKeepAwake: true });
  if (parked === "approval") engine.pendingPermissionRequests.set("p", { request: { sessionId } });
  if (parked === "question") engine.pendingQuestionRequests.set("q", { request: { sessionId, blocking: true } });
  const activity = { state: parked === "idle parent" ? "idle" : "running" };
  engine.sessionLoadResponses.set(sessionId, { backgroundTasks: { tasks: [], activity } });
  vi.advanceTimersByTime(3_000);
  expect(frames.at(-1)).toMatchObject({ workingAgents: 1, needsKeepAwake: false });
  const other = turn();
  engine.enterPrompt(other);
  expect(frames.at(-1)).toMatchObject({ workingAgents: 2, needsKeepAwake: true });
  engine.exitPrompt(other);
  engine.sessionLoadResponses.set(sessionId, { backgroundTasks: { tasks: [{}], activity } });
  vi.advanceTimersByTime(3_000);
  expect(frames.at(-1)).toMatchObject({ workingAgents: 1, needsKeepAwake: true });
  desktop.detach();
});

it("counts overlapping work once per chat, excluding retained idle sessions from the quit count", () => {
  const frames: Record<string, unknown>[] = [];
  const desktop = endpoint.attach(line => { frames.push(JSON.parse(line)); }, {});
  const prompt = { ...turn(), chatId: "child" };
  engine.sessionAgent.set(prompt.sessionId, "claude");
  engine.sessionLoadResponses.set(prompt.sessionId, { backgroundTasks: { tasks: [], activity: { state: "idle" } } });
  engine.sessionChat.set(prompt.sessionId, "child");
  engine.sessionChat.set("other", "child");
  engine.enterPrompt(prompt);
  engine.pendingPermissionRequests.set("approval", { request: { sessionId: prompt.sessionId } });
  engine.activityHeartbeat.refresh();
  expect(frames.at(-1)).toMatchObject({ activeTurns: 1, workingAgents: 1 });
  engine.pendingPermissionRequests.set("other", { request: { sessionId: "other" } });
  engine.activityHeartbeat.refresh();
  expect(frames.at(-1)).toMatchObject({ workingAgents: 1 });
  engine.sessionChat.set("other", "second");
  engine.activityHeartbeat.refresh();
  expect(frames.at(-1)).toMatchObject({ workingAgents: 2 });
  engine.pendingPermissionRequests.clear();
  engine.exitPrompt(prompt);
  expect(frames.at(-1)).toMatchObject({ activeTurns: 1, workingAgents: 0, needsKeepAwake: false });
  for (const backgroundTasks of [{ tasks: [{}] }, { tasks: [], waiting: true }, { tasks: [], activity: { state: "requires_action" } }]) {
    engine.sessionLoadResponses.set(prompt.sessionId, { backgroundTasks });
    engine.activityHeartbeat.refresh();
    expect(frames.at(-1)).toMatchObject({ workingAgents: 1 });
  }
  desktop.detach();
});
