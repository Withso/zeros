import { RemoteTranscripts } from "../../../src/renderer/platform/bridge/remote-transcripts";
import type { PanelHost } from "../../../src/renderer/platform/bridge/remote-panel-requests";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { REMOTE_SESSION_CAPABILITIES_AT_ONCE } from "@zeros/protocol/remote-agents";
import {
  FULL, HOST, repoDestination, startHarness, tempDir, workspaceDestination, type Harness,
} from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import { CONTROLLER_SESSION_CAPABILITIES, type ConnectOptions, type RemoteHostEventView, type RemoteHostSession } from "../controller";
import { RemoteHostController } from "../controller";
import { DevControllerRelay } from "../controller-relay";
import { APP_SESSION_CAPABILITIES } from "../service";
import { pairWithHarness, socketCarrier, testController, waitingOnly, type CarrierScript } from "./controller-fixtures";
import { relayFixture } from "./relay-fixture";

type Frame = Record<string, unknown>;
const AGENT = [...FULL, "read", "edit", "terminal"] as typeof FULL;

const harnesses: Harness[] = [];
const sessions: RemoteHostSession[] = [];
afterEach(async () => {
  for (const session of sessions.splice(0)) session.close();
  for (const h of harnesses.splice(0)) {
    await h.transport.stop();
    h.pairings?.close();
    h.db.close();
  }
});

/** A paired controller over SSH to a device host; `sent` is every frame it wrote. */
async function setup(options: { host?: Parameters<typeof startHarness>[1]; inbound?: CarrierScript["inbound"] } = {}) {
  const h = await startHarness(tempDir(), { device: {}, ...options.host });
  harnesses.push(h);
  const sent: Frame[] = [];
  let recording = false;
  const gate = { dropNext: false };
  const open = socketCarrier(() => h.socketPath, gate, {
    outbound: frame => { if (recording) sent.push(frame); },
    inbound: frame => {
      if (shortened && frame.type === "welcome") limits.timeoutMs = shortened;
      return options.inbound?.(frame) ?? "pass";
    },
  });
  const c = await testController(open);
  let shortened: number | undefined;
  const limits = c.controller as unknown as { timeoutMs: number }, normal = limits.timeoutMs;
  await pairWithHarness(h, c, { web: AGENT });
  /** `answerMs`: how long this one waits for each answer, once the host has let it in. */
  const attempt = (connectOptions: ConnectOptions, answerMs?: number) => {
    recording = true;
    shortened = answerMs;
    return c.controller.connect(HOST, connectOptions).finally(() => { shortened = undefined; limits.timeoutMs = normal; });
  };
  const connect = async (connectOptions: ConnectOptions = {}, answerMs?: number) => {
    const outcome = await attempt(connectOptions, answerMs);
    if (!outcome.ok) throw new Error(`connect failed: ${JSON.stringify(outcome.reading)}`);
    sessions.push(outcome.session);
    (outcome.session as unknown as { options: { timeoutMs: number } }).options.timeoutMs = normal;
    return outcome.session;
  };
  return { h, c, sent, attempt, connect, gate, open };
}

const capabilityReads = (sent: Frame[]) =>
  sent.filter(frame => frame.type === "read" && (frame.request as { operation?: string }).operation === "session.capabilities");

/** A turn whose provider reported a tool call and then failed, as the session's consumer received it. */
async function failedTurn(h: Harness, session: RemoteHostSession) {
  const { workspaceId } = (await session.operate("workspace.create", repoDestination("web"), {})).result as { workspaceId: string };
  const chatId = crypto.randomUUID();
  await session.operate("chats.upsert", workspaceDestination(workspaceId), { chat: { chatId } });
  const { turnId } = (await session.operate("AGENT_PROMPT", workspaceDestination(workspaceId), { chatId, prompt: "go" })).result as { turnId: string };
  h.port.emit({ kind: "update", turnId, update: { sessionUpdate: "tool_call", toolCallId: "x", title: "Read", kind: "read" } });
  h.port.emit({ kind: "done", turnId, stopReason: "failed" });
  return { workspaceId, turnId };
}

describe("a controller's session capabilities", () => {
  it("sends no capability request when the caller omits its announcement", async () => {
    expect(CONTROLLER_SESSION_CAPABILITIES).toEqual([]);
    expect(Object.isFrozen(CONTROLLER_SESSION_CAPABILITIES)).toBe(true);
    const { sent, connect } = await setup();
    const session = await connect();
    expect(session.agentSessions).toBe(false);
    expect(sent.map(frame => frame.type)).toEqual(["introduce", "hello", "snapshot"]);
    expect(Object.keys(sent[0]!).sort()).toEqual(["mode", "nonce", "protocol", "type", "versions"]);
    expect(Object.keys(sent[1]!).sort()).toEqual(["controllerId", "controllerKey", "signature", "type"]);
    // The first request of the session still has the first request id.
    expect(sent[2]).toEqual({ type: "snapshot", id: "c1" });
    expect(await session.operate("AGENT_SIGN_IN", workspaceDestination(crypto.randomUUID()), { provider: "codex", cols: 80, rows: 24 }))
      .toMatchObject({ ok: false });
  });

  it("negotiates agent sessions when asked to, once, before catching up, and then sees everything", async () => {
    const { h, sent, connect } = await setup();
    const events: RemoteHostEventView[] = [];
    const session = await connect({ announce: ["agent-sessions"], onEvent: event => events.push(event) });
    expect(session.agentSessions).toBe(true);
    expect(sent.map(frame => frame.type)).toEqual(["introduce", "hello", "read", "snapshot"]);
    expect(capabilityReads(sent)).toEqual([{
      type: "read", id: "c1", request: { principal: session.principal, operation: "session.capabilities", params: { announce: ["agent-sessions"] } },
    }]);
    const { workspaceId, turnId } = await failedTurn(h, session);
    await expect.poll(() => events.filter(event => "turnId" in event && event.turnId === turnId).map(event => event.kind)).toEqual(["update", "done"]);
    expect(events.at(-1)).toMatchObject({ kind: "done", stopReason: "failed" });
    // A sign-in goes to the host, which runs none here.
    const signIn = await session.operate("AGENT_SIGN_IN", workspaceDestination(workspaceId), { provider: "codex", cols: 80, rows: 24 });
    expect(signIn).not.toMatchObject({ reason: "not-available" });
  });

  it("reads what a host supports, and asks one that never offered to say nothing", async () => {
    const { sent, connect } = await setup();
    const asked = () => sent.filter(frame => (frame.request as { operation?: string } | undefined)?.operation === "session.operations").length;
    const session = await connect({ announce: ["operation-catalog"] });
    const catalog = await session.read("session.operations");
    expect(catalog).toMatchObject({ ok: true, result: { operations: expect.arrayContaining([{ operation: "git.diff", revision: 2, state: "available" }]) } });
    expect(asked()).toBe(1);
    expect(await session.read("session.operations", workspaceDestination(crypto.randomUUID()))).toEqual({ ok: false, reason: "invalid-request" });
    expect(await session.read("session.operations", undefined, { all: true })).toEqual({ ok: false, reason: "invalid-request" });
    session.close();

    const earlier = await setup({ host: { sessionCapabilities: ["agent-sessions"] } });
    const older = await earlier.connect({ announce: ["agent-sessions", "operation-catalog"] });
    expect(older.agentSessions).toBe(true);
    expect(await older.read("session.operations")).toEqual({ ok: false, reason: "not-available" });
    expect(earlier.sent.filter(frame => frame.type === "read")).toHaveLength(1);
    expect(asked()).toBe(1);

    const paused = await setup({ inbound: frame => frame.type === "result" && frame.id === "c3" ? [{ ...frame, result: { ok: false, reason: "not-available" } }] : "pass" });
    expect(await (await paused.connect({ announce: ["operation-catalog"] })).read("session.operations")).toEqual({ ok: false, reason: "no-answer" });
  });

  it("names more than eight in two announcements, sent together, and does without the second on a computer from before", async () => {
    const second = ["questions", "agent-modes", "permission-options", "chat-rewinds", "chat-focus", "question-notes", "interruptions"];
    expect(APP_SESSION_CAPABILITIES.slice(REMOTE_SESSION_CAPABILITIES_AT_ONCE)).toEqual(second);
    expect(second.length).toBeLessThanOrEqual(REMOTE_SESSION_CAPABILITIES_AT_ONCE);
    const { h, sent, connect } = await setup();
    const session = await connect({ announce: APP_SESSION_CAPABILITIES });
    expect(capabilityReads(sent).map(frame => (frame.request as { params: { announce: string[] } }).params.announce))
      .toEqual([APP_SESSION_CAPABILITIES.slice(0, 8), second]);
    expect(session.agentSessions).toBe(true);
    expect(h.transport.showsQuestions(() => true)).toBe(true);
    session.close();

    const refused = await setup({ inbound: frame => frame.type === "result" && frame.id === "c2" ? [{ ...frame, result: { ok: false, reason: "invalid-request" } }] : "pass" });
    const older = await refused.connect({ announce: APP_SESSION_CAPABILITIES });
    expect(older.agentSessions).toBe(true);
    expect(await older.read("session.operations")).toMatchObject({ ok: true });
  });

  it("sends an answer to several questions only when it fits them", async () => {
    const { h, sent, connect } = await setup();
    const events: RemoteHostEventView[] = [];
    const session = await connect({ announce: APP_SESSION_CAPABILITIES, onEvent: event => events.push(event) });
    const { workspaceId } = (await session.operate("workspace.create", repoDestination("web"), {})).result as { workspaceId: string };
    const chatId = crypto.randomUUID();
    await session.operate("chats.upsert", workspaceDestination(workspaceId), { chat: { chatId } });
    const { turnId } = (await session.operate("AGENT_PROMPT", workspaceDestination(workspaceId), { chatId, prompt: "go" })).result as { turnId: string };
    const question = { prompt: "Which?", choices: [{ label: "A" }, { label: "B" }], several: false, other: false };
    h.port.open.set("ask", { turnId, kind: "question" });
    h.port.emit({ kind: "question", turnId, providerRequestId: "ask", prompt: "As text", questions: [question, { ...question, several: true }] });
    await expect.poll(() => events.at(-1)).toMatchObject({ kind: "question", questions: [question, { ...question, several: true }] });
    const { requestId, resolverEpoch } = events.at(-1) as Extract<RemoteHostEventView, { kind: "question" }>;
    const target = { destination: { hostId: HOST, workspaceId }, requestId, resolverEpoch, turnId, kind: "question" }, before = sent.length;
    for (const answers of [[{ choices: [0] }], [{ choices: [0, 1] }, { choices: [0] }], [{ choices: [0] }, { choices: [2] }]])
      expect(await session.answer(target, { answers })).toEqual({ ok: false, reason: "invalid-request" });
    expect(sent).toHaveLength(before);
    expect(await session.answer(target, { answers: [{ choices: [1] }, { choices: [0, 1] }] })).toEqual({ ok: true, result: { answered: true } });
    expect(h.port.answers).toEqual([{ providerRequestId: "ask", response: { answers: [{ choices: [1] }, { choices: [0, 1] }] } }]);
  });

  it.each([true, false])("sends notes in the form the computer accepts (separate notes %s)", async separate => {
    const { h, sent, connect } = await setup({ host: { sessionCapabilities: separate ? undefined : ["questions"] } });
    const events: RemoteHostEventView[] = [];
    const session = await connect({ announce: APP_SESSION_CAPABILITIES, onEvent: event => events.push(event) });
    const { workspaceId } = (await session.operate("workspace.create", repoDestination("web"), {})).result as { workspaceId: string };
    const chatId = crypto.randomUUID();
    await session.operate("chats.upsert", workspaceDestination(workspaceId), { chat: { chatId } });
    const { turnId } = (await session.operate("AGENT_PROMPT", workspaceDestination(workspaceId), { chatId, prompt: "go" })).result as { turnId: string };
    const question = { prompt: "Which?", choices: [{ label: "A" }, { label: "Postgres" }], several: false, other: true };
    h.port.open.set("ask", { turnId, kind: "question" });
    h.port.emit({ kind: "question", turnId, providerRequestId: "ask", prompt: "As text", questions: [question, { ...question, several: true }] });
    await expect.poll(() => events.at(-1)).toMatchObject({ kind: "question", questions: [question, { ...question, several: true }] });
    const { requestId, resolverEpoch } = events.at(-1) as Extract<RemoteHostEventView, { kind: "question" }>;
    const target = { destination: { hostId: HOST, workspaceId }, requestId, resolverEpoch, turnId, kind: "question" }, before = sent.length;
    const many = { choices: [1, 0], text: "except logs" }, one = { choices: [1], text: "only for new tables" };
    expect(await session.answer(target, { answers: [{ choices: [1], text: "x".repeat(4087) }, many] })).toEqual({ ok: false, reason: "invalid-request" });
    expect(sent).toHaveLength(before);
    expect(await session.answer(target, { answers: [one, many] })).toMatchObject({ ok: true });
    expect(h.port.answers).toEqual([{ providerRequestId: "ask", response: { answers: [
      separate ? one : { choices: [], text: "Postgres, only for new tables" }, many,
    ] } }]);
  });

  it("sends only a choice that the request has, and shows choices only where the person may take them", async () => {
    const { h, sent, connect } = await setup();
    const events: RemoteHostEventView[] = [];
    const session = await connect({ announce: APP_SESSION_CAPABILITIES, onEvent: event => events.push(event) });
    const { workspaceId } = (await session.operate("workspace.create", repoDestination("web"), {})).result as { workspaceId: string };
    const chatId = crypto.randomUUID();
    await session.operate("chats.upsert", workspaceDestination(workspaceId), { chat: { chatId } });
    const { turnId } = (await session.operate("AGENT_PROMPT", workspaceDestination(workspaceId), { chatId, prompt: "go" })).result as { turnId: string };
    const options = [{ optionId: "once", name: "Yes", kind: "allow_once" as const }, { optionId: "no", name: "No", kind: "reject_once" as const }];
    const may = vi.spyOn(h.adapter, "keepsApprovals").mockReturnValue(false);
    const ask = async () => {
      h.port.open.set("ask", { turnId, kind: "permission" });
      h.port.emit({ kind: "permission", turnId, providerRequestId: "ask", title: "Run command: npm test", options });
      await expect.poll(() => events.at(-1)?.kind).toBe("permission");
      const { requestId, resolverEpoch, options: shown } = events.at(-1) as Extract<RemoteHostEventView, { kind: "permission" }>;
      return { target: { destination: { hostId: HOST, workspaceId }, requestId, resolverEpoch, turnId, kind: "permission" }, shown };
    };
    const plain = await ask(), before = sent.length;
    expect(plain.shown).toBeUndefined();
    expect(await session.answer(plain.target, { optionId: "once" })).toEqual({ ok: false, reason: "invalid-request" });
    expect(sent).toHaveLength(before);
    expect(await session.answer(plain.target, { decision: "allow" })).toEqual({ ok: true, result: { answered: true } });
    may.mockReturnValue(true); events.length = 0;
    const { target, shown } = await ask();
    expect(shown).toEqual(options);
    expect(await session.answer(target, { optionId: "chat" })).toEqual({ ok: false, reason: "invalid-request" });
    expect(await session.answer(target, { optionId: "once" })).toEqual({ ok: true, result: { answered: true } });
    expect(h.port.answers.at(-1)).toMatchObject({ response: { optionId: "once" } });
  });

  it.each(["c1", "c2"])("ends the attempt when no answer to an announcement (%s) comes, and accepts everything at the next", async lost => {
    let losing = true;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => { warn.mockRestore(); });
    const { c, sent, attempt, connect } = await setup({
      inbound: frame => losing && frame.type === "result" && frame.id === lost ? [] : "pass",
    });
    expect(await attempt({ announce: APP_SESSION_CAPABILITIES }, 400)).toEqual({ ok: false, reading: { state: "unreachable", cause: "no-answer" } });
    expect(c.controller.status(HOST).connected).toBe(false);
    expect(warn.mock.calls.flat()).toEqual([`[remote-hosts] connection ended here computer=${HOST.slice(0, 8)} reason=start detail=no-answer`]);
    expect(capabilityReads(sent)).toHaveLength(2);
    expect(sent.map(frame => frame.type)).not.toContain("snapshot");
    losing = false;
    const session = await connect({ announce: APP_SESSION_CAPABILITIES });
    expect(session.agentSessions).toBe(true);
    expect(await session.read("session.operations")).toMatchObject({ ok: true });
  });

  it("ends the attempt when the host pauses for an update at the announcement, even if it is awake for the next question", async () => {
    let answered: unknown, wake = () => {};
    const { h, sent, attempt, connect } = await setup({
      inbound: frame => {
        if (frame.type === "result" && frame.id === "c1") {
          answered ??= frame.result;
          wake();
        }
        return "pass";
      },
    });
    wake = () => { (h.transport as unknown as { pausedUntil: number }).pausedUntil = 0; };
    expect(h.transport.prepareUpdate(() => true)).toBe(true);
    expect(await attempt({ announce: ["agent-sessions"] })).toEqual({ ok: false, reading: { state: "unreachable", cause: "no-answer" } });
    expect(answered).toEqual({ ok: false, reason: "not-available" });
    expect(sent.map(frame => frame.type)).not.toContain("snapshot");
    expect((await connect({ announce: ["agent-sessions"] })).agentSessions).toBe(true);
  });

  it("waits five seconds for an answer over a slow line, as for any other", async () => {
    let held = false;
    const { sent, connect, open } = await setup({
      inbound: frame => {
        if (held || frame.type !== "result") return "pass";
        held = true;
        return "hold";
      },
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    onTestFinished(() => { vi.useRealTimers(); });
    const connecting = connect({ announce: APP_SESSION_CAPABILITIES }, 20_000);
    while (!held) await new Promise(resolve => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sent.map(frame => frame.type)).toEqual(["introduce", "hello", "read", "read"]);
    open.release();
    const session = await connecting;
    expect(session.agentSessions).toBe(true);
    expect(await session.read("session.operations")).toMatchObject({ ok: true });
  });

  it("saves a chat's mode and model once agent sessions are accepted, checking both before anything is sent", async () => {
    const { h, connect } = await setup();
    const calls: unknown[][] = [];
    Object.assign(h.port, {
      setChatMode: async (...args: unknown[]) => { calls.push(["mode", ...args.slice(1)]); return "saved"; },
      setChatModel: async (...args: unknown[]) => { calls.push(["model", ...args.slice(1)]); return "saved"; },
    });
    const session = await connect({ announce: ["agent-sessions"] });
    const { workspaceId } = (await session.operate("workspace.create", repoDestination("web"), {})).result as { workspaceId: string };
    const destination = workspaceDestination(workspaceId);
    const chatId = crypto.randomUUID();
    await session.operate("chats.upsert", destination, { chat: { chatId, title: "Plan" } });
    expect(await session.operate("AGENT_SET_MODE", destination, { chatId, modeId: "plan" }))
      .toMatchObject({ ok: true, result: { modeId: "plan", appliesTo: "next-turn" } });
    expect(await session.operate("AGENT_SET_MODEL", destination, { chatId, modelId: "claude-opus" }))
      .toMatchObject({ ok: true, result: { modelId: "claude-opus", appliesTo: "next-turn" } });
    expect(calls).toEqual([
      ["mode", chatId, "plan", { authorize: expect.any(Function), mayActFreely: expect.any(Function), turnId: undefined }],
      ["model", chatId, "claude-opus", { authorize: expect.any(Function) }],
    ]);
    // A mode that acts without asking, refused before it is sent.
    expect(await session.operate("AGENT_SET_MODE", destination, { chatId, modeId: "dontAsk" })).toEqual({ ok: false, reason: "invalid-params" });
    expect(calls).toHaveLength(2);
  });

  it("starts, reads and cancels a link sign-in once agent sessions are accepted", async () => {
    const { h, connect } = await setup();
    const signInId = crypto.randomUUID();
    const link = { provider: "codex", url: "https://auth.openai.com/codex/device", code: "ABCD-1234" };
    const calls: string[] = [];
    Object.assign(h.port, {
      signInLink: async () => { calls.push("link"); return { signInId, expiresAt: 5 }; },
      signInLinkState: () => { calls.push("state"); return { state: "waiting", expiresAt: 5, link }; },
      cancelSignInLink: () => { calls.push("cancel"); return true; },
    });
    const session = await connect({ announce: ["agent-sessions"] });
    const { workspaceId } = (await session.operate("workspace.create", repoDestination("web"), {})).result as { workspaceId: string };
    const destination = workspaceDestination(workspaceId);
    expect(await session.operate("AGENT_SIGN_IN_LINK", destination, { provider: "codex" })).toMatchObject({ ok: true, result: { signInId, expiresAt: 5 } });
    expect(await session.read("agents.signIn", destination, { signInId })).toEqual({ ok: true, result: { state: "waiting", expiresAt: 5, link } });
    expect(await session.operate("AGENT_SIGN_IN_CANCEL", destination, { signInId })).toMatchObject({ ok: true, result: { cancelled: true } });
    expect(calls).toEqual(["link", "state", "cancel"]);
    // Cursor's login gives its own address alone, with no code.
    const cursor = { provider: "cursor", url: `https://cursor.com/loginDeepControl?challenge=${"Q".repeat(43)}&uuid=0b6f3a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b&mode=login&redirectTarget=sdk` };
    Object.assign(h.port, { signInLinkState: () => { calls.push("state"); return { state: "waiting", expiresAt: 5, link: cursor }; } });
    expect(await session.operate("AGENT_SIGN_IN_LINK", destination, { provider: "cursor" })).toMatchObject({ ok: true, result: { signInId, expiresAt: 5 } });
    expect(await session.read("agents.signIn", destination, { signInId })).toEqual({ ok: true, result: { state: "waiting", expiresAt: 5, link: cursor } });
    expect(calls).toEqual(["link", "state", "cancel", "link", "state"]);
    calls.length = 3;
    // Only a provider whose login gives a link, checked before anything is sent.
    expect(await session.operate("AGENT_SIGN_IN_LINK", destination, { provider: "claude" })).toEqual({ ok: false, reason: "invalid-params" });
    expect(calls).toHaveLength(3);
  });

  it("takes any refusal, and an answer naming what it didn't announce, as nothing accepted", async () => {
    for (const answer of [
      { ok: false, reason: "invalid-request" }, { ok: false, reason: "unknown-operation" }, { ok: true, result: { accepted: ["later-thing"] } },
    ]) {
      const { sent, connect } = await setup({
        inbound: frame => frame.type === "result" && frame.id === "c1" ? [{ ...frame, result: answer }] : "pass",
      });
      const session = await connect({ announce: ["agent-sessions"] });
      expect(session.agentSessions, JSON.stringify(answer)).toBe(false);
      expect(session.closed).toBe(false);
      expect(capabilityReads(sent)).toHaveLength(1);
      expect((await session.read("workspace.list")).ok).toBe(true);
    }
  });

  it("works with a host from before negotiation, which answers that it doesn't know the read", async () => {
    let answered: unknown;
    const { h, sent, connect } = await setup({
      host: { sessionCapabilities: null },
      inbound: frame => {
        if (frame.type === "result" && frame.id === "c1") answered = frame.result;
        return "pass";
      },
    });
    const events: RemoteHostEventView[] = [];
    const session = await connect({ announce: ["agent-sessions"], onEvent: event => events.push(event) });
    expect(answered).toEqual({ ok: false, reason: "unknown-operation" });
    expect(session.agentSessions).toBe(false);
    const { workspaceId, turnId } = await failedTurn(h, session);
    await expect.poll(() => events.filter(event => "turnId" in event && event.turnId === turnId).map(event => event.kind)).toEqual(["done"]);
    expect(events.at(-1)).toMatchObject({ stopReason: "cancelled" });
    // Nothing that only agent sessions may send leaves.
    const before = sent.length, there = workspaceDestination(workspaceId), chatId = crypto.randomUUID(), signInId = crypto.randomUUID();
    for (const [operation, params] of [
      ["AGENT_SIGN_IN", { provider: "codex", cols: 80, rows: 24 }], ["AGENT_SIGN_IN_LINK", { provider: "codex" }], ["AGENT_SIGN_IN_CANCEL", { signInId }],
      ["AGENT_SET_MODE", { chatId, modeId: "plan" }], ["AGENT_SET_MODEL", { chatId, modelId: null }],
    ] as const) expect(await session.operate(operation, there, params), operation).toEqual({ ok: false, reason: "not-available" });
    expect(await session.read("agents.signIn", there, { signInId })).toEqual({ ok: false, reason: "not-available" });
    expect(sent).toHaveLength(before);
  });

  it.each([
    ["AGENT_SIGN_IN", { provider: "codex", cols: 80, rows: 24 }],
    ["AGENT_SIGN_IN_LINK", { provider: "codex" }],
    ["AGENT_SIGN_IN_CANCEL", { signInId: crypto.randomUUID() }],
    ["AGENT_SET_MODE", { chatId: crypto.randomUUID(), modeId: "plan" }],
    ["AGENT_SET_MODEL", { chatId: crypto.randomUUID(), modelId: null }],
  ] as const)("keeps an unconfirmed %s local while the host refuses agent sessions", async (operation, params) => {
    let refusing = false;
    const { h, c, sent, connect, gate } = await setup({
      inbound: frame => refusing && frame.type === "result" && frame.id === "c1" ? [{ ...frame, result: { ok: false, reason: "unknown-operation" } }] : "pass",
    });
    Object.assign(h.port, {
      signIn: async () => ({ terminalId: crypto.randomUUID() }),
      signInLink: async () => ({ signInId: crypto.randomUUID(), expiresAt: 5 }),
      cancelSignInLink: () => true,
      setChatMode: async () => "saved", setChatModel: async () => "saved",
    });
    const first = await connect({ announce: ["agent-sessions"] });
    const { workspaceId } = (await first.operate("workspace.create", repoDestination("web"), {})).result as { workspaceId: string };
    const destination = workspaceDestination(workspaceId);
    if ("chatId" in params) expect(await first.operate("chats.upsert", destination, { chat: { chatId: params.chatId } })).toMatchObject({ ok: true });
    gate.dropNext = true;
    const lost = await waitingOnly(first, 400, () => first.operate(operation, destination, params));
    expect(lost).toMatchObject({ ok: false, reason: "uncertain" });
    const id = lost.operationId!;
    const original = sent.filter(frame => frame.type === "operate").at(-1)!;
    expect(await first.statusOf(id)).toMatchObject({ ok: true, result: { state: "unconfirmed", operationId: id } });
    first.close();
    await first.ended;

    // As after the host went back to an earlier Zeros.
    refusing = true;
    const fallback = await connect({ announce: ["agent-sessions"] });
    expect(fallback.agentSessions).toBe(false);
    const before = sent.length;
    expect(await fallback.retry(id)).toEqual({ ok: false, reason: "not-available" });
    expect(await fallback.statusOf(id)).toEqual({ ok: false, reason: "not-available" });
    expect(sent).toHaveLength(before);
    expect(c.controller.uncertainSends(HOST)).toMatchObject([{ operationId: id, status: "unconfirmed" }]);
    fallback.close();
    await fallback.ended;

    refusing = false;
    const restored = await connect({ announce: ["agent-sessions"] });
    expect(await restored.retry(id)).toMatchObject({ ok: true, operationId: id });
    expect(sent.at(-1)).toMatchObject({ type: "operate", request: original.request, params: original.params });
    expect(c.controller.uncertainSends(HOST)).toEqual([]);
  });

  it("preserves a lost sign-in acknowledgement until a negotiated connection can read the receipt", async () => {
    let dropReply = false;
    const { h, c, sent, connect } = await setup({
      inbound: frame => dropReply && frame.type === "result" ? [] : "pass",
    });
    let starts = 0;
    const result = { signInId: crypto.randomUUID(), expiresAt: 5 };
    Object.assign(h.port, { signInLink: async () => { starts++; return result; } });
    const first = await connect({ announce: ["agent-sessions"] });
    const { workspaceId } = (await first.operate("workspace.create", repoDestination("web"), {})).result as { workspaceId: string };
    dropReply = true;
    const lost = await waitingOnly(first, 400, () => first.operate("AGENT_SIGN_IN_LINK", workspaceDestination(workspaceId), { provider: "codex" }));
    expect(lost).toMatchObject({ ok: false, reason: "uncertain" });
    expect(starts).toBe(1);
    first.close();
    await first.ended;

    dropReply = false;
    const fallback = await connect();
    const before = sent.length;
    expect(await fallback.statusOf(lost.operationId!)).toEqual({ ok: false, reason: "not-available" });
    expect(await fallback.retry(lost.operationId!)).toEqual({ ok: false, reason: "not-unconfirmed" });
    expect(sent).toHaveLength(before);
    expect(c.controller.uncertainSends(HOST)).toMatchObject([{ operationId: lost.operationId, status: "sent" }]);
    fallback.close();
    await fallback.ended;

    const restored = await connect({ announce: ["agent-sessions"] });
    expect(await restored.statusOf(lost.operationId!)).toEqual({ ok: true, result: { state: "succeeded", result } });
    expect(c.controller.uncertainSends(HOST)).toEqual([]);
    expect(starts).toBe(1);
  });

  it("starts each connection over: nothing accepted is kept past it", async () => {
    const { c, connect } = await setup();
    const first = await connect({ announce: ["agent-sessions"] });
    expect(first.agentSessions).toBe(true);
    first.close();
    await first.ended;
    const second = await connect();
    expect(second.agentSessions).toBe(false);
    expect(JSON.stringify(c.store.get(HOST))).not.toContain("agent-sessions");
  });
});

describe("session capabilities over Relay", () => {
  /** A controller paired over SSH that then connects over Relay only. */
  async function overRelay(harness: Parameters<typeof relayFixture>[1] = {}) {
    const { h, port } = await relayFixture(false, harness);
    const open = socketCarrier(() => h.socketPath);
    const c = await testController(open);
    const { profile, keys, store, notices, sealing } = c;
    const relay = new DevControllerRelay({ enabled: true, port, store, sealing, keys });
    const controller = c.controller = new RemoteHostController({ profile, store, keys, notices, open, timeoutMs: 3000, relay });
    const host = await pairWithHarness(h, c, { web: AGENT });
    const direct = await controller.connect(HOST);
    if (!direct.ok) throw new Error("connect failed");
    expect(await direct.session.enableRelay()).toBe(true);
    expect(controller.selectCarrier(host.hostId, host.pairingAlias, "relay")).toBe(true);
    const connect = async (options: ConnectOptions = {}) => {
      const outcome = await controller.connect(HOST, options);
      if (!outcome.ok) throw new Error(`connect failed: ${JSON.stringify(outcome.reading)}`);
      sessions.push(outcome.session);
      return outcome.session;
    };
    return { h, controller, open, connect };
  }

  it("negotiates agent sessions on a Relay session as on SSH", async () => {
    const { h, open, connect, controller } = await overRelay();
    const opened = open.opened;
    const events: RemoteHostEventView[] = [];
    const session = await connect({ announce: ["agent-sessions"], onEvent: event => events.push(event) });
    // Over Relay, not SSH.
    expect(open.opened).toBe(opened);
    expect(session.agentSessions).toBe(true);
    const { turnId } = await failedTurn(h, session);
    await expect.poll(() => events.filter(event => "turnId" in event && event.turnId === turnId).map(event => event.kind)).toEqual(["update", "done"]);
    session.close();
    await session.ended;
    // The app's connection, on the same Relay route, announces nothing.
    const plain = await connect();
    expect(plain.agentSessions).toBe(false);
    controller.shutdown();
  });

  it("works over Relay with a host from before negotiation", async () => {
    const { h, connect, controller } = await overRelay({ sessionCapabilities: null });
    const events: RemoteHostEventView[] = [];
    const session = await connect({ announce: ["agent-sessions"], onEvent: event => events.push(event) });
    expect(session.agentSessions).toBe(false);
    const { turnId } = await failedTurn(h, session);
    await expect.poll(() => events.filter(event => "turnId" in event && event.turnId === turnId).map(event => event.kind)).toEqual(["done"]);
    controller.shutdown();
  });
});

describe("agent sessions are negotiated, never read from a version", () => {
  it("has no version comparison that stands for them, and limits announcements to the service and driver", () => {
    const root = path.join(__dirname, "../../../../..");
    const sources = (...dirs: string[]) => dirs.flatMap(dir => fs.readdirSync(path.join(root, dir), { recursive: true, encoding: "utf8" })
      .filter(file => file.endsWith(".ts") && !file.includes("__tests__"))
      .map(file => path.join(dir, file)));
    const remote = sources("packages/protocol/src", "apps/desktop/src/engine/transport", "apps/desktop/src/engine/host", "apps/desktop/electron/remote-hosts");
    expect(remote.length).toBeGreaterThan(50);
    for (const file of remote)
      expect(fs.readFileSync(path.join(root, file), "utf8"), file).not.toMatch(/speaksAgentSessions|AGENT_SESSIONS_VERSION|version\s*>=\s*4\b/);
    const app = sources("apps/desktop/electron").filter(file =>
      !file.endsWith(path.join("remote-hosts", "controller.ts"))
      && !file.endsWith(path.join("remote-hosts", "service.ts")) && !file.includes(path.join("remote-hosts", "driver")));
    expect(app.length).toBeGreaterThan(50);
    for (const file of app) expect(fs.readFileSync(path.join(root, file), "utf8"), file).not.toMatch(/\bannounce\s*:/);
  });
});

it("sends only the observed chat, turn and task after the host accepts provider sessions", async () => {
  const { h, connect } = await setup();
  Object.assign(h.port, { sessionCommand: async (_native: string, _id: string, command: { operation: string; params: object }) => ({
    ...command.params, ...(command.operation === "AGENT_COMPACT" ? { started: true } :
      command.operation === "AGENT_STOP_BACKGROUND_TASK" ? { stopped: true } : { output: "tail", totalBytes: 4, truncated: false }),
  }) });
  const session = await connect({ announce: ["agent-sessions"] });
  const { workspaceId } = (await session.operate("workspace.create", repoDestination("web"), {})).result as { workspaceId: string };
  const destination = workspaceDestination(workspaceId);
  const turn = { chatId: crypto.randomUUID(), turnId: crypto.randomUUID() };
  const task = { ...turn, taskId: "job" };
  await session.operate("chats.upsert", destination, { chat: { chatId: turn.chatId } });
  expect(await session.read("AGENT_BACKGROUND_TASK_OUTPUT", destination, { ...task, sessionId: "foreign" }))
    .toEqual({ ok: false, reason: "invalid-params" });
  expect(await session.read("AGENT_BACKGROUND_TASK_OUTPUT", destination, task))
    .toMatchObject({ ok: true, result: { ...task, output: "tail" } });
  expect(await session.operate("AGENT_STOP_BACKGROUND_TASK", destination, task))
    .toMatchObject({ ok: true, result: { ...task, stopped: true } });
  expect(await session.operate("AGENT_COMPACT", destination, turn)).toMatchObject({ ok: true, result: { ...turn, started: true } });
});

it("negotiates focus before snapshot and replay, keeping questions and completion live on an unseen chat", async () => {
  const { h, connect, sent } = await setup();
  const events: RemoteHostEventView[] = [];
  const options: ConnectOptions = { announce: APP_SESSION_CAPABILITIES, focus: () => [], onEvent: e => events.push(e) };
  const first = await connect(options);
  expect(sent.map(f => f.type).slice(-2)).toEqual(["chat-focus", "snapshot"]);
  const { workspaceId } = (await first.operate("workspace.create", repoDestination("web"), {})).result as { workspaceId: string };
  const dest = workspaceDestination(workspaceId), chatId = crypto.randomUUID();
  await first.operate("chats.upsert", dest, { chat: { chatId } });
  const { turnId } = (await first.operate("AGENT_PROMPT", dest, { chatId, prompt: "go" })).result as { turnId: string };
  const write = () => h.port.emit({ kind: "text", turnId, text: "offscreen" });
  write(); write();
  h.port.open.set("ask", { turnId, kind: "question" });
  h.port.emit({ kind: "question", turnId, providerRequestId: "ask", prompt: "Which?" });
  await expect.poll(() => events.at(-1)?.kind).toBe("question");
  expect(events.filter(e => e.kind !== "message").map(e => e.kind)).toEqual(["deferred", "question"]);
  first.close();
  await first.ended;
  events.length = 0;
  write(); write();
  const second = await connect(options);
  expect(second.mode).toBe("replayed");
  expect(sent.map(f => f.type).slice(-3)).toEqual(["chat-focus", "resume", "pending"]);
  expect(events.map(e => e.kind)).toEqual(["deferred"]);
  await second.focus([{ workspaceId, chatId }]);
  write();
  await second.focus([]);
  write();
  await second.focus(null);
  write();
  h.port.emit({ kind: "done", turnId, stopReason: "end_turn" });
  await expect.poll(() => events.at(-1)?.kind).toBe("done");
  expect(events.map(e => e.kind)).toEqual(["deferred", "text", "deferred", "text", "done"]);
});

it("leaves a previous computer and an app without a selection on the full stream", async () => {
  for (const older of [true, false]) {
    const { h, connect, sent } = await setup(older ? { host: { sessionCapabilities: ["agent-sessions"] } } : {});
    const events: RemoteHostEventView[] = [];
    const session = await connect({ announce: APP_SESSION_CAPABILITIES, ...(older && { focus: () => [] }), onEvent: e => events.push(e) });
    await failedTurn(h, session);
    await expect.poll(() => events.at(-1)?.kind).toBe("done");
    expect(sent.some(f => f.type === "chat-focus")).toBe(false);
    expect(events.some(e => e.kind === "update")).toBe(true);
  }
});

it("streams a different chat per device and renders all five exactly as recorded on the host", async () => {
  const { h, connect } = await setup();
  const transcript = new RemoteTranscripts({ follows: () => true, now: Date.now, files: { of: async () => new Map() } });
  const first: RemoteHostEventView[] = [], second: RemoteHostEventView[] = [];
  const session = await connect({
    announce: APP_SESSION_CAPABILITIES, focus: () => [],
    onEvent: e => { first.push(e); if (e.kind !== "history") transcript.receive(HOST, e); },
  });
  const { workspaceId } = (await session.operate("workspace.create", repoDestination("web"), {})).result as { workspaceId: string };
  const dest = workspaceDestination(workspaceId);
  const panel = {
    target: { hostId: HOST, workspaceId }, bindingGeneration: async () => 1,
    read: async (operation: string, params: Record<string, unknown>) => (await session.read(operation, dest, params)).result,
  } as PanelHost;
  const chats = Array.from({ length: 5 }, () => ({ workspaceId, chatId: crypto.randomUUID() }));
  await session.focus([chats[0]!]);
  const other = await testController(socketCarrier(() => h.socketPath));
  await pairWithHarness(h, other, { web: AGENT });
  const linked = await other.controller.connect(HOST, {
    announce: APP_SESSION_CAPABILITIES, focus: () => [chats[1]!], onEvent: e => second.push(e),
  });
  if (!linked.ok) throw new Error("second device refused");
  sessions.push(linked.session);
  const turns: string[] = [];
  for (const { chatId } of chats) {
    await session.operate("chats.upsert", dest, { chat: { chatId } });
    const { turnId } = (await session.operate("AGENT_PROMPT", dest, { chatId, prompt: "go" })).result as { turnId: string };
    turns.push(turnId);
    await transcript.latest(panel, chatId);
  }
  for (const line of ["one ", "two\n", "three"]) for (const [i, turnId] of turns.entries())
    h.port.emit({ kind: "text", turnId, text: i + line });
  for (const turnId of turns) h.port.emit({ kind: "done", turnId, stopReason: "end_turn" });
  for (const [i, events] of [first, second].entries()) {
    await expect.poll(() => events.filter(e => e.kind === "done").length).toBe(5);
    expect(events.filter(e => e.kind === "deferred")).toHaveLength(4);
    expect(events.filter(e => e.kind === "text").map(e => e.chatId)).toEqual(Array(3).fill(chats[i]!.chatId));
  }
  for (const chat of chats) {
    await session.focus([chat]);
    const { chatId } = chat;
    const rendered = await transcript.latest(panel, chatId);
    const history = await panel.read<{ entries: { kind: string; text?: string }[] }>("messages.window", { chatId });
    const recorded = history.entries.filter(e => e.kind === "text").map(e => e.text).join("");
    expect(recorded).not.toBe("");
    expect(rendered.flatMap(m => m.kind === "text" && m.role === "agent" ? [m.text] : []).join("")).toBe(recorded);
  }
});

it("keeps the original cadence for an older viewer alongside a focused one", async () => {
  const { h, connect } = await setup();
  const session = await connect({ announce: APP_SESSION_CAPABILITIES, focus: () => [] });
  const { workspaceId } = (await session.operate("workspace.create", repoDestination("web"), {})).result as { workspaceId: string };
  const chatId = crypto.randomUUID();
  await session.operate("chats.upsert", workspaceDestination(workspaceId), { chat: { chatId } });
  const count = vi.fn();
  const view = () => h.transport.streamView({ hostId: HOST, profileId: session.host.profileId, repositoryId: "web", kind: "transcript" }, workspaceId, chatId, count);
  expect(h.transport.showingChat()).toBe(false);
  expect(view()).toBe("hidden");
  await session.focus([{ workspaceId, chatId }]);
  expect(h.transport.showingChat()).toBe(true);
  expect(view()).toBe("visible");
  const other = await testController(socketCarrier(() => h.socketPath));
  await pairWithHarness(h, other, { web: AGENT });
  const older = await other.controller.connect(HOST, {});
  if (!older.ok) throw new Error("second device refused");
  sessions.push(older.session);
  expect(view()).toBe("standard");
  expect(count).toHaveBeenLastCalledWith(2);
  await session.focus([]);
  expect(view()).toBe("standard");
  expect(count).toHaveBeenLastCalledWith(1);
  expect(h.transport.showingChat()).toBe(true);
  const changes: boolean[] = [];
  h.transport.onChatView = () => changes.push(h.transport.showingChat());
  older.session.close();
  await older.session.ended;
  await expect.poll(() => changes).toEqual([false]);
  await session.focus([{ workspaceId, chatId }]);
  expect(changes.pop()).toBe(true);
  changes.length = 0;
  session.close();
  await session.ended;
  await expect.poll(() => changes).toEqual([false]);
});

it("gathers while nobody is connected and restores the original cadence and complete history for an older app", async () => {
  const { h, connect } = await setup();
  const session = await connect();
  const { workspaceId } = (await session.operate("workspace.create", repoDestination("web"), {})).result as { workspaceId: string };
  const chatId = crypto.randomUUID(), dest = workspaceDestination(workspaceId);
  await session.operate("chats.upsert", dest, { chat: { chatId } });
  const { turnId } = (await session.operate("AGENT_PROMPT", dest, { chatId, prompt: "go" })).result as { turnId: string };
  const view = () => h.transport.streamView({ hostId: HOST, profileId: session.host.profileId, repositoryId: "web", kind: "transcript" }, workspaceId, chatId);
  expect(view()).toBe("standard");
  session.close();
  await session.ended;
  await expect.poll(view).toBe("hidden");
  h.port.emit({ kind: "text", turnId, text: "while away" });
  const back = await connect();
  expect(view()).toBe("standard");
  h.port.emit({ kind: "text", turnId, text: " and back" });
  h.port.emit({ kind: "done", turnId, stopReason: "end_turn" });
  const window = await back.read("messages.window", dest, { chatId });
  const { entries } = window.result as { entries: { kind: string; text: string }[] };
  expect(entries.filter(e => e.kind === "text").map(e => e.text).join("")).toBe("while away and back");
});

it.each([
  [256, 0, false, "replayed"], [257, 0, false, "resynced"],
  [3, 102, false, "replayed"], [4, 102, false, "resynced"],
  [4, 102, true, "replayed"],
] as const)("resumes %i ordinary and %i gathered updates with selection %s as %s", async (ordinary, gathered, selected, mode) => {
  const { h, connect } = await setup();
  const first = await connect({ announce: APP_SESSION_CAPABILITIES });
  const { workspaceId } = (await first.operate("workspace.create", repoDestination("web"), {})).result as { workspaceId: string };
  const dest = workspaceDestination(workspaceId), chatId = crypto.randomUUID();
  await first.operate("chats.upsert", dest, { chat: { chatId } });
  const { turnId } = (await first.operate("AGENT_PROMPT", dest, { chatId, prompt: "go" })).result as { turnId: string };
  first.close();
  await first.ended;
  for (let i = 0; i < ordinary; i++) h.port.emit({ kind: "text", turnId, text: "a" });
  for (let i = 0; i < gathered; i++) h.port.emit({ kind: "update", turnId, replayUnits: 10,
    update: { sessionUpdate: "agent_message_chunk", text: "b" } });
  h.port.open.set("ask", { turnId, kind: "question" });
  h.port.emit({ kind: "question", turnId, providerRequestId: "ask", prompt: "Which?" });
  const events: RemoteHostEventView[] = [];
  const back = await connect({ announce: APP_SESSION_CAPABILITIES, focus: () => selected ? [{ workspaceId, chatId }] : null,
    onEvent: event => events.push(event) });
  expect(back.mode).toBe(mode);
  if (mode === "resynced") expect(back.snapshot?.requests).toMatchObject([{ kind: "question", prompt: "Which?" }]);
  else if (selected) expect(events.map(e => e.kind)).toEqual(["deferred", "question"]);
  else expect(events).toHaveLength(ordinary + gathered + 1);
  h.port.emit({ kind: "text", turnId, text: "live" });
  await expect.poll(() => events.at(-1)?.kind).toBe("text");
});

it.each([true, false])("keeps slow output in history and sends markers only to capable viewers (%s)", async capable => {
  const { h, connect } = await setup();
  const events: RemoteHostEventView[] = [];
  const chatId = crypto.randomUUID();
  const session = await connect({ announce: capable ? APP_SESSION_CAPABILITIES : undefined, onEvent: e => events.push(e) });
  const { workspaceId } = (await session.operate("workspace.create", repoDestination("web"), {})).result as { workspaceId: string };
  const dest = workspaceDestination(workspaceId);
  if (capable) await session.focus([{ workspaceId, chatId }]);
  await session.operate("chats.upsert", dest, { chat: { chatId } });
  const { turnId } = (await session.operate("AGENT_PROMPT", dest, { chatId, prompt: "go" })).result as { turnId: string };
  for (const text of ["a", "b", "c", "d"]) h.port.emit({ kind: "update", turnId,
    delivery: "ac".includes(text) ? "history" : "deferred", update: { sessionUpdate: "agent_message_chunk", text } });
  h.port.emit({ kind: "done", turnId, stopReason: "end_turn" });
  await expect.poll(() => events.at(-1)?.kind).toBe("done");
  expect(events.filter(e => e.kind !== "message").map(e => e.kind)).toEqual(capable
    ? ["deferred", "deferred", "done"] : ["text", "text", "text", "text", "done"]);
  const win = await session.read("messages.window", dest, { chatId });
  const { entries } = win.result as { entries: { kind: string; text?: string; update?: { text: string } }[] };
  expect(entries.filter(e => e.kind !== "user").map(e => e.update?.text ?? e.text).join("")).toBe("abcd");
});


it("counts a live app until it explicitly reports an empty selection", async () => {
  const { h, connect } = await setup();
  const session = await connect({ announce: APP_SESSION_CAPABILITIES });
  expect(h.transport.showingChat()).toBe(true);
  const changes: boolean[] = [];
  h.transport.onChatView = () => changes.push(h.transport.showingChat());
  await session.focus([]);
  expect(changes).toEqual([false]);
});

it.each(["silent", "unavailable", "renewed", "daily"])("drops the last good monthly pace after an hour (%s)", async mode => {
  const { DirectoryRequests } = await import("../../../src/engine/host/directory-requests");
  const { StoredChatHistory } = await import("../../../src/engine/host/stored-history");
  const { CredentialTripwire } = await import("../../../src/engine/host/credential-tripwire");
  const { h, connect } = await setup();
  await connect();
  const host = h.transport;
  const history = new StoredChatHistory({ resolve: () => null, tripwire: new CredentialTripwire(), notify() {} });
  [...host["sessions"].values()][0]!.values().next().value!.history = history;
  host["dailySlow"] = mode === "daily";
  const updates = vi.spyOn(h.adapter, "relaySlow");
  const notices = vi.spyOn(history, "pace");
  vi.useFakeTimers();
  const minute = 60_000;
  const requests = new DirectoryRequests({
    look() {}, save() {}, pause() {}, take: () => ({ ok: true, changed: false, fresh: true }),
    question: () => ({ signed: {} }) as never,
  }, async () => {
    const elapsed = performance.now();
    if (!elapsed || (mode === "renewed" && elapsed === 59 * minute))
      return { answer: {}, pace: "0/1@" + elapsed };
    if (mode === "silent") throw new Error("offline");
    return { answer: {}, pace: "unavailable" };
  }, { chat: host });
  try {
    requests.start();
    await vi.advanceTimersByTimeAsync(1);
    expect(host["transfers"]).toBeDefined();
    expect(notices).toHaveBeenLastCalledWith(expect.anything());
    vi.setSystemTime(Date.now() + 2 * 60 * minute);
    await vi.advanceTimersByTimeAsync((mode === "renewed" ? 119 : 60) * minute - 2);
    expect(updates).toHaveBeenLastCalledWith(true, expect.anything());
    await vi.advanceTimersByTimeAsync(1);
    expect(updates).toHaveBeenLastCalledWith(mode === "daily");
    expect(notices).toHaveBeenLastCalledWith(undefined);
    expect(!!host["transfers"]).toBe(mode === "daily");
  } finally { await requests.stop(); vi.useRealTimers(); }
});

it.each(["older app", "older host", "both current"])("negotiates interruptions for live and recorded replies with %s", async versions => {
  const { h, connect } = await setup(versions === "older host" ? { host: { sessionCapabilities: ["agent-sessions"] } } : {});
  const events: RemoteHostEventView[] = [];
  const session = await connect({ announce: versions === "older app" ? ["agent-sessions"] : APP_SESSION_CAPABILITIES, onEvent: e => events.push(e) });
  const { workspaceId } = (await session.operate("workspace.create", repoDestination("web"), {})).result as { workspaceId: string };
  const chatId = crypto.randomUUID(), dest = workspaceDestination(workspaceId);
  await session.operate("chats.upsert", dest, { chat: { chatId } });
  const { turnId } = (await session.operate("AGENT_PROMPT", dest, { chatId, prompt: "go" })).result as { turnId: string };
  h.adapter.stopQueuedTurns();
  h.port.emit({ kind: "done", turnId, stopReason: "cancelled" });
  await expect.poll(() => events.at(-1)?.kind).toBe("done");
  const end = { kind: "done", turnId, stopReason: "interrupted", ...(versions === "both current" && { interruption: "restart" }) };
  expect(events.at(-1)).toEqual({ ...end, chatId, workspaceId });
  const window = await session.read("messages.window", dest, { chatId });
  const last = (window.result as { entries: object[] }).entries.at(-1);
  expect(last).toEqual({ ...end, seq: expect.any(Number), recordedAt: expect.any(Number) });
});
