import { randomUUID } from "node:crypto";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { CloudWorker } from "../worker";
import type { Driver } from "../drivers/driver";
import { ClaudeDriver } from "../drivers/claude/driver";
import { harness, result } from "../drivers/claude/__tests__/fake-query";
import { CodexDriver } from "../drivers/codex/driver";
import { CursorDriver } from "../drivers/cursor/driver";
import { fixtureHost } from "../drivers/cursor/__tests__/fixture-host";
import { repositoryFixture } from "../workspace/__tests__/repository-fixture";
import { CLIENT_A, FakeRelay, browserFrame, config } from "./worker-fixtures";

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

async function fixture(agentId: "claude" | "codex" | "cursor", create: () => Driver, text: string) {
  const { scope, state } = await repositoryFixture();
  const relay = new FakeRelay();
  const worker = new CloudWorker({ directory: state, transport: relay, prepareCheckout: async () => {}, drivers: { [agentId]: create } });
  const intervals = vi.spyOn(globalThis, "setInterval");
  worker.start();
  await relay.receive({ ...config, workspace: scope.workspace, agents: { ...config.agents, claude: { apiKey: "offline-provider-fixture" }, cursor: { apiKey: "offline-provider-fixture" } } });
  await relay.receive({ t: "open", clientId: CLIENT_A });
  await relay.request(CLIENT_A, browserFrame("AGENT_NEW_SESSION", { agentId, cwd: scope.key, chatId: "chat" }));
  const created = relay.bridge("AGENT_SESSION_CREATED")[0]?.frame;
  if (created?.type !== "AGENT_SESSION_CREATED") throw new Error("Missing session");
  const request = (type: string, fields = {}) => relay.request(CLIENT_A, browserFrame(type, { agentId, sessionId: created.session.sessionId, ...fields }));
  await request("AGENT_PROMPT", { prompt: [{ type: "text", text }] });
  const reports = () => relay.frames.filter(frame => frame.t === "idle");
  return { root: scope.root, sessionId: created.session.sessionId, relay, request, worker,
    completed: () => expect.poll(() => relay.bridge("AGENT_PROMPT_COMPLETE").length, { timeout: 5_000 }).toBe(1),
    idle: () => reports().at(-1)?.idle,
    heartbeat: async (idle: boolean) => {
      const pulse = intervals.mock.calls.find(([, delay]) => delay === 55_000)![0] as () => void;
      const before = reports().length;
      pulse();
      await expect.poll(() => reports().slice(before)[0], { timeout: 5_000 }).toEqual({ t: "idle", idle });
    } };
}

const codex = (killAfterMs?: number) => new CodexDriver({ command: process.execPath, environment: {}, args: [
  fileURLToPath(new URL("../drivers/codex/__tests__/fixtures/app-server.mjs", import.meta.url))], ...(killAfterMs ? { killAfterMs } : {}) });

it.runIf(process.platform === "linux").each(["exit", "Stop", "workspace stop", "ambient shell"])(
  "accounts for the Cursor background shell until %s", async end => {
    const home = await mkdtemp(join(tmpdir(), "cursor-pid-"));
    const host = await fixtureHost();
    const driver = new CursorDriver({ hostPath: host.path, environment: { PATH: process.env.PATH, HOME: home } });
    const f = await fixture("cursor", () => driver, JSON.stringify(end === "ambient shell"
      ? { ambientPid: process.pid } : { backgroundShell: true }));
    try {
      await f.completed();
      if (end === "ambient shell") {
        expect(process.kill(process.pid, 0)).toBe(true);
        await expect.poll(f.idle).toBe(true);
        return;
      }
      const pid = Number(await readFile(join(f.root, "fixture-cursor-pid"), "utf8"));
      expect(process.kill(pid, 0)).toBe(true);
      expect(driver.backgroundWork).toBe(true);
      await f.heartbeat(false);
      if (end === "workspace stop") {
        const id = randomUUID();
        await f.relay.receive({ t: "stop", id });
        expect(f.relay.frames).toContainEqual({ t: "stop-ack", id });
        expect(driver.backgroundWork).toBe(false);
      } else if (end === "Stop") await f.request("AGENT_CANCEL");
      else process.kill(pid);
      await expect.poll(() => driver.backgroundWork, { timeout: 10_000 }).toBe(false);
      if (end !== "workspace stop") await expect.poll(f.idle).toBe(true);
    } finally { await f.worker.dispose(); await host.dispose(); await rm(home, { recursive: true, force: true }); }
  }, 20_000);

it.each([["subagent", "retired"], ["terminal", "retired"], ["terminal", "disconnect"], ["terminal", "cancel"]])(
  "tracks Codex %s through parent settlement and provider %s", async (work, end) => {
    const f = await fixture("codex", codex, `fixture-${work}`);
    try {
      await f.completed();
      await f.heartbeat(false);
      if (end === "cancel") await f.request("AGENT_CANCEL");
      else await writeFile(join(f.root, `fixture-${end}`), "");
      await expect.poll(f.idle, { timeout: 10_000 }).toBe(true);
    } finally { await f.worker.dispose(); }
  }, 15_000);

it("cannot resurrect a Codex terminal from an inventory reply after Stop", async () => {
  const f = await fixture("codex", codex, "fixture-held-terminal");
  try {
    await expect.poll(() => access(join(f.root, "fixture-list-started")).then(() => true, () => false)).toBe(true);
    const stopping = f.request("AGENT_CANCEL");
    await writeFile(join(f.root, "fixture-release-list"), "");
    await stopping;
    await expect.poll(f.idle).toBe(true);
    await f.request("AGENT_PROMPT", { prompt: [{ type: "text", text: "settings-configuration" }] });
    await expect.poll(() => f.relay.bridge("AGENT_PROMPT_COMPLETE").length).toBeGreaterThan(1);
  } finally { await f.worker.dispose(); }
});

it("tracks a Codex background terminal after a native cancellation", async () => {
  const f = await fixture("codex", codex, "fixture-cancelled-terminal");
  try {
    await f.completed();
    expect(f.relay.bridge("AGENT_PROMPT_COMPLETE")[0]?.frame).toMatchObject({ stopReason: "cancelled" });
    await f.heartbeat(false);
    await writeFile(join(f.root, "fixture-retired"), "");
    await expect.poll(f.idle, { timeout: 10_000 }).toBe(true);
  } finally { await f.worker.dispose(); }
}, 15_000);

it("Conversation Stop retires Codex when its first turn spawns an unobserved child", async () => {
  // The fixture holds SIGTERM until released: the default escalation would end it on a slow runner and answer Stop early.
  const driver = codex(60_000);
  const f = await fixture("codex", () => driver, "fixture-live-parent-with-subagent");
  const ready = (file: string) => expect.poll(() => access(join(f.root, file)).then(() => true, () => false)).toBe(true);
  const release = () => writeFile(join(f.root, "fixture-release-stop"), "");
  try {
    await ready("fixture-child-started");
    const pid = Number(await readFile(join(f.root, "fixture-child-started"), "utf8"));
    const stopFrame = browserFrame("AGENT_CANCEL", { agentId: "codex", sessionId: f.sessionId });
    let providerAliveAtStopResponse: boolean | undefined;
    const send = f.relay.send.bind(f.relay);
    vi.spyOn(f.relay, "send").mockImplementation(frame => {
      if (frame.t === "frame" && (frame.frame as { requestId?: string }).requestId === stopFrame.id) {
        try { providerAliveAtStopResponse = process.kill(pid, 0); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
          providerAliveAtStopResponse = false;
        }
      }
      return send(frame);
    });
    const stop = f.relay.request(CLIENT_A, stopFrame);
    await ready("fixture-stop-signal");
    await f.completed();
    // A slow runner: the fixture still holds SIGTERM past the driver's default 500 ms SIGKILL escalation.
    await new Promise(resolve => setTimeout(resolve, 700));
    expect(f.relay.bridge("AGENT_PROMPT_COMPLETE")[0]?.frame).toMatchObject({ stopReason: "cancelled" });
    expect(f.relay.response(stopFrame.id)).toBeUndefined();
    expect(process.kill(pid, 0)).toBe(true);
    await release();
    await stop;
    expect(f.relay.response(stopFrame.id)).toMatchObject({ type: "WORKSPACE_RESPONSE", op: "AGENT_CANCEL", result: { state: "cancelled" } });
    expect(providerAliveAtStopResponse).toBe(false);
    await expect.poll(f.idle).toBe(true);
  } finally { await release(); await f.worker.dispose(); }
});

it.each(["fixture-rejected-root", "fixture-paged-subagents"])("discovers a Codex subagent after an earlier lookup rejects (%s)", async mode => {
  const driver = codex();
  const f = await fixture("codex", () => driver, mode);
  try {
    await f.completed();
    expect(driver.backgroundWork).toBe(true);
    await f.heartbeat(false);
  } finally { await f.worker.dispose(); }
});

it("discovers a surviving Codex terminal after the first inventory read fails", async () => {
  const driver = codex();
  const f = await fixture("codex", () => driver, "fixture-retry-terminal");
  try {
    await f.completed();
    await expect.poll(f.idle).toBe(true);
    expect(driver.backgroundWork).toBe(false);
    expect(driver.backgroundWorkPending).toBe(true);
    await expect.poll(() => driver.backgroundWork, { timeout: 10_000 }).toBe(true);
    await f.heartbeat(false);
    await writeFile(join(f.root, "fixture-retired"), "");
    await expect.poll(f.idle, { timeout: 10_000 }).toBe(true);
  } finally { await f.worker.dispose(); }
}, 20_000);

it("stops the Codex route during the initial inventory retry delay", async () => {
  const driver = codex();
  const f = await fixture("codex", () => driver, "fixture-retry-terminal");
  try {
    await f.completed();
    await f.request("AGENT_CANCEL");
    expect(driver.closed).toBe(true);
    expect(driver.backgroundWork).toBe(false);
    await expect.poll(f.idle).toBe(true);
  } finally { await f.worker.dispose(); }
});

it("stays idle when the first Codex inventory read exhausts its retry budget", async () => {
  const driver = codex();
  const f = await fixture("codex", () => driver, "fixture-failing-terminal");
  const attempts = () => readFile(join(f.root, "fixture-inventory-reads"), "utf8");
  try {
    await f.completed();
    await expect.poll(attempts, { timeout: 15_000 }).toBe("3");
    await expect.poll(f.idle).toBe(true);
    expect(driver.backgroundWork).toBe(false);
  } finally { await f.worker.dispose(); }
}, 20_000);

it.each(["foreground interrupt", "conversation Stop"])(
  "%s has the right scope for a Codex follow-up with an older terminal", async scope => {
  const driver = codex();
  const f = await fixture("codex", () => driver, "fixture-terminal");
  try {
    await f.completed();
    await f.heartbeat(false);
    await f.request("AGENT_PROMPT", { prompt: [{ type: "text", text: "fixture-follow-up" }] });
    await expect.poll(() => access(join(f.root, "fixture-follow-up-started")).then(() => true, () => false)).toBe(true);
    if (scope === "foreground interrupt") await driver.interrupt();
    else await f.request("AGENT_CANCEL");
    await expect.poll(() => f.relay.bridge("AGENT_PROMPT_COMPLETE").length).toBe(2);
    expect(f.relay.bridge("AGENT_PROMPT_COMPLETE").at(-1)?.frame).toMatchObject({ stopReason: "cancelled" });
    if (scope === "conversation Stop") {
      await expect.poll(f.idle).toBe(true);
    } else {
      await f.heartbeat(false);
      await writeFile(join(f.root, "fixture-retired"), "");
      await expect.poll(f.idle, { timeout: 10_000 }).toBe(true);
    }
  } finally { await f.worker.dispose(); }
}, 15_000);

it.each([["local_agent", "completed"], ["local_bash", "completed"], ["local_bash", "cancel"], ["local_agent", "disconnect"]])(
  "tracks Claude %s through parent settlement and %s", async (taskType, end) => {
    const sdk = harness();
    const f = await fixture("claude", () => new ClaudeDriver({ query: sdk.query, executable: "/fixture/claude", environment: {} }), "run task");
    try {
      await expect.poll(() => sdk.queries.length).toBe(1);
      const query = sdk.queries[0], input = await query.read();
      const session_id = query.args.options.sessionId;
      query.push({ type: "system", subtype: "task_started", session_id, task_id: "owned", task_type: taskType, is_backgrounded: true, description: "Run task" });
      query.push(result(input.uuid, { session_id }));
      await f.completed();
      await f.heartbeat(false);
      if (end === "cancel") await f.request("AGENT_CANCEL");
      else if (end === "disconnect") query.end();
      else query.push({ type: "system", subtype: "task_notification", session_id, task_id: "owned", status: "completed", summary: "Done" });
      await expect.poll(f.idle).toBe(true);
    } finally { await f.worker.dispose(); }
  });

it("counts Cursor work during its observable run and releases a start-only background task at settlement", async () => {
  const host = await fixtureHost();
  const task = { type: "task", args: { agentId: "child", description: "Inspect" } };
  const native = { hang: true, frames: [
    { kind: "delta", value: { type: "tool-call-started", callId: "task", toolCall: task } },
    { kind: "delta", value: { type: "tool-call-completed", callId: "task", toolCall: {
      ...task, result: { status: "success", value: { agentId: "child", isBackground: true } } } } },
  ] };
  const f = await fixture("cursor", () => new CursorDriver({ hostPath: host.path, environment: { PATH: process.env.PATH } }), JSON.stringify(native));
  try {
    await expect.poll(() => f.relay.bridge("AGENT_SESSION_UPDATE").some(({ frame }) => {
      if (frame.type !== "AGENT_SESSION_UPDATE") return false;
      const update = frame.notification.update;
      return update.sessionUpdate === "tool_call_update" && update.nativeToolCallId === "task" && update.status === "in_progress";
    }), { timeout: 10_000 }).toBe(true);
    expect(f.idle()).toBe(false);
    await f.request("AGENT_STEER", { prompt: [{ type: "text", text: "finish run" }] });
    await f.completed();
    await expect.poll(f.idle).toBe(true);
  } finally { await f.worker.dispose(); await host.dispose(); }
}, 15_000);
