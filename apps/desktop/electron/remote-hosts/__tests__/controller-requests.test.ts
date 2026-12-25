import { closeZerosDb, setZerosDbPathForTesting } from "../../../src/engine/db";
import { upsertChatMessagesBulk } from "../../../src/engine/db/messages";
import { StoredChatHistory } from "../../../src/engine/host/stored-history";
import { CredentialTripwire } from "../../../src/engine/host/credential-tripwire";
// What the controller sends and accepts, checked against review 11: a
// request leaves only in a shape the host admits, a reply settles only what
// was asked, a replay restores the prompts still waiting, and the cursor
// moves past an event only once the consumer took it.

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { acquireExclusiveLock } from "../../../../../scripts/exclusive-file-lock.mjs";
import { createWorkspaceStorage } from "../workspace-storage";
import type { RemoteDestination } from "@zeros/protocol/remote-host";
import {
  FULL, HOST, repoDestination, settle, startHarness, tempDir, workspaceDestination, type Harness,
} from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import type { ConnectOptions, RemoteHostEventView, RemoteHostPrompt, RemoteHostSession } from "../controller";
import { fixtureSealing, pairWithHarness, socketCarrier, testController, type CarrierScript, type DropGate, type TestController } from "./controller-fixtures";

type Frame = Record<string, unknown>;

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

async function deviceHarness() {
  const h = await startHarness(tempDir(), { device: {} });
  harnesses.push(h);
  return h;
}

async function connected(c: TestController, options: ConnectOptions = {}) {
  const outcome = await c.controller.connect(HOST, options);
  if (!outcome.ok) throw new Error(`connect failed: ${JSON.stringify(outcome.reading)}`);
  sessions.push(outcome.session);
  return outcome.session;
}

async function until(check: () => boolean, what: string, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await settle(5);
  }
}

/** Waits until the host lists a pending prompt with this title for the principal: it is in the host's event stream. */
async function hostPrompt(h: Harness, principal: RemoteHostSession["principal"], title: string) {
  for (const deadline = Date.now() + 5_000; Date.now() < deadline; await settle(5)) {
    const listed = await h.adapter.pendingRequests(principal) as { ok: boolean; result?: { requests: RemoteHostPrompt[] } };
    if (listed.ok && listed.result!.requests.some(prompt => "title" in prompt && prompt.title === title)) return;
  }
  throw new Error(`the host never listed "${title}"`);
}

/** Waits until the host's transcript of the chat holds this text: published, so any reconnect replays or snapshots it. */
async function hostText(h: Harness, principal: RemoteHostSession["principal"], workspaceId: string, chatId: string, text: string) {
  for (const deadline = Date.now() + 5_000; Date.now() < deadline; await settle(5)) {
    const read = await h.adapter.read(principal, {
      principal, operation: "messages.window", destination: { kind: "workspace", hostId: HOST, workspaceId }, params: { chatId },
    }) as { ok: boolean; result?: { entries: Array<{ kind: string; text?: string }> } };
    if (read.ok && read.result!.entries.some(entry => entry.kind === "text" && entry.text === text)) return;
  }
  throw new Error(`the host transcript never held "${text}"`);
}

async function workspace(session: RemoteHostSession) {
  const created = await session.operate("workspace.create", repoDestination("web"), {});
  if (!created.ok) throw new Error(`create refused: ${created.reason}`);
  const workspaceId = (created.result as { workspaceId: string }).workspaceId;
  const chatId = randomUUID();
  expect((await session.operate("chats.upsert", workspaceDestination(workspaceId), { chat: { chatId } })).ok).toBe(true);
  return { workspaceId, chatId };
}

async function startTurn(session: RemoteHostSession) {
  const { workspaceId, chatId } = await workspace(session);
  const started = await session.operate("AGENT_PROMPT", workspaceDestination(workspaceId), { chatId, prompt: "fix it" });
  if (!started.ok) throw new Error(`prompt refused: ${started.reason}`);
  return { workspaceId, chatId, turnId: (started.result as { turnId: string }).turnId };
}

/** Counts the frames the controller sends, by type, and lets a test replace the result of the next request of a type. */
function scripted(gate?: DropGate) {
  const sent: Record<string, number> = {};
  const frames: Frame[] = [];
  const pending: Array<{ type: string; id: string | null; replace: (result: Frame) => Frame }> = [];
  const script: CarrierScript = {
    outbound: frame => {
      const type = String(frame.type);
      sent[type] = (sent[type] ?? 0) + 1;
      frames.push(frame);
      const next = pending.find(entry => entry.type === type && entry.id === null);
      if (next) next.id = String(frame.id);
    },
    inbound: frame => {
      const at = frame.type === "result" ? pending.findIndex(entry => entry.id !== null && entry.id === frame.id) : -1;
      return at < 0 ? "pass" : [{ ...frame, result: pending.splice(at, 1)[0]!.replace(frame.result as Frame) }];
    },
  };
  return {
    sent, frames,
    carrier: socketCarrier(() => harnesses.at(-1)!.socketPath, gate, script),
    /** The next request of this type, not yet spoken for, gets `replace` applied to its result. */
    replaceNext(type: string, replace: (result: Frame) => Frame) {
      pending.push({ type, id: null, replace });
    },
  };
}

describe("a request leaves only in a shape the host admits", () => {
  it("sends nothing and keeps no notice for a destination or params the host would refuse", async () => {
    await deviceHarness();
    const s = scripted();
    const c = await testController(s.carrier);
    await pairWithHarness(harnesses[0]!, c, { web: FULL });
    const session = await connected(c);
    const { workspaceId, chatId } = await workspace(session);
    const operates = s.sent.operate ?? 0;
    const reads = s.sent.read ?? 0;
    const ws = workspaceDestination(workspaceId);
    const repo = repoDestination("web");
    const cases: Array<[Promise<unknown>, string, string]> = [
      // A repository destination only creates a workspace; everything else names one.
      [session.operate("AGENT_PROMPT", repo, { chatId, prompt: "fix it" }), "invalid-request", "prompt to a repository"],
      [session.operate("chats.upsert", repo, { chat: { chatId } }), "invalid-request", "chat in a repository"],
      [session.operate("AGENT_CANCEL", repo, { chatId, turnId: randomUUID() }), "invalid-request", "cancel in a repository"],
      [session.operate("workspace.create", ws, {}), "invalid-request", "create in a workspace"],
      [session.read("messages.window", repo, { chatId }), "invalid-request", "transcript of a repository"],
      [session.read("workspace.get", repo), "invalid-request", "workspace read of a repository"],
      [session.read("git.diff", repo), "invalid-request", "diff of a repository"],
      [session.read("workspace.list", ws), "invalid-request", "list with a destination"],
      // Params the host's own schemas refuse.
      [session.operate("AGENT_PROMPT", ws, { chatId, prompt: "" }), "invalid-params", "empty prompt"],
      [session.operate("AGENT_PROMPT", ws, { chatId: "not-an-id", prompt: "x" }), "invalid-params", "bad chat id"],
      [session.operate("AGENT_PROMPT", ws, { chatId, prompt: "x", extra: true }), "invalid-params", "extra key"],
      [session.operate("AGENT_PROMPT", ws, { chatId, prompt: "é".repeat(60_000) }), "invalid-params", "prompt over 100,000 UTF-8 bytes"],
      [session.operate("workspace.create", repo, { baseBranch: "../main" }), "invalid-params", "branch outside refs"],
      [session.operate("workspace.create", repo, { agentId: "another-agent" }), "invalid-params", "agent the host does not run"],
      [session.operate("chats.upsert", ws, { chat: { chatId: chatId.toUpperCase() } }), "invalid-params", "uppercase chat id"],
      [session.read("messages.window", ws, { chatId, limit: 500 }), "invalid-params", "window too large"],
      [session.read("git.diff", ws, { path: "../README.md" }), "invalid-params", "diff of a path outside the workspace"],
      [session.read("workspace.list", undefined, { all: true }), "invalid-params", "list params"],
    ];
    for (const [work, reason, what] of cases) expect(await work, what).toEqual({ ok: false, reason });
    expect(s.sent.operate ?? 0).toBe(operates);
    expect(s.sent.read ?? 0).toBe(reads);
    expect(c.controller.uncertainSends(HOST)).toEqual([]);
    expect(session.closed).toBe(false);
  });

  it("checks the frozen request again after the notice is kept, not the caller's destination", async () => {
    await deviceHarness();
    const s = scripted();
    const c = await testController(s.carrier);
    await pairWithHarness(harnesses[0]!, c, { web: FULL });
    const session = await connected(c);
    const { workspaceId, chatId } = await workspace(session);
    const operates = s.sent.operate ?? 0;
    // A destination object that reads as a known workspace when checked, but was another (unknown) one when frozen into the request.
    let reads = 0;
    const shifting = {
      kind: "workspace" as const,
      hostId: HOST,
      get workspaceId() {
        reads += 1;
        return reads === 2 ? randomUUID() : workspaceId;
      },
    };
    expect(await session.operate("AGENT_PROMPT", shifting as RemoteDestination, { chatId, prompt: "fix it" }))
      .toEqual({ ok: false, reason: "unknown-workspace" });
    expect(s.sent.operate ?? 0).toBe(operates);
    expect(c.controller.uncertainSends(HOST)).toEqual([]);
  });

  it("checks the grant again once the notice is kept: a grant that expired while the notice was written stops the send", async () => {
    const h = await deviceHarness();
    const s = scripted();
    const c = await testController(s.carrier, { now: () => h.clock.now });
    await pairWithHarness(h, c, { web: FULL }, h.clock.now + 60_000);
    const session = await connected(c);
    const { workspaceId, chatId } = await workspace(session);
    const operates = s.sent.operate ?? 0;
    const record = c.notices.record.bind(c.notices);
    let entered!: () => void;
    let open!: () => void;
    const writing = new Promise<void>(resolve => (entered = resolve));
    const held = new Promise<void>(resolve => (open = resolve));
    c.notices.record = async notice => {
      entered();
      await held;
      return record(notice);
    };
    const sent = session.operate("AGENT_PROMPT", workspaceDestination(workspaceId), { chatId, prompt: "fix it" });
    // Past the first check and writing the notice when the grant runs out.
    await writing;
    h.clock.now += 60_000;
    open();
    expect(await sent).toEqual({ ok: false, reason: "expired" });
    expect(s.sent.operate ?? 0).toBe(operates);
    expect(fs.readdirSync(c.profile.uncertain)).toEqual([]);
    expect(c.controller.uncertainSends(HOST)).toEqual([]);
  });
});

describe("a structured refusal reaches the controller", () => {
  it("accepts a refusal live and in messages.window, and never shows the prompt it replaced", async () => {
    const h = await deviceHarness();
    const c = await testController(socketCarrier(() => h.socketPath));
    await pairWithHarness(h, c, { web: FULL });
    const events: RemoteHostEventView[] = [];
    const session = await connected(c, { onEvent: event => events.push(event) });
    const turn = await startTurn(session);
    const providerRequestId = h.port.editPermission(turn.turnId);
    h.port.finish(turn.turnId);
    await until(() => events.some(event => event.kind === "done"), "the turn's end");
    expect(h.port.capabilityRefusals).toEqual([providerRequestId]);
    const refusal = { kind: "refused", workspaceId: turn.workspaceId, chatId: turn.chatId, turnId: turn.turnId, capability: "edit", reason: "capability-not-granted" };
    expect(events.map(event => event.kind)).toEqual(["refused", "done"]);
    expect(events[0]).toEqual(refusal);
    const window = await session.read("messages.window", workspaceDestination(turn.workspaceId), { chatId: turn.chatId });
    expect(window).toMatchObject({ ok: true });
    expect((window as { result: { entries: unknown[] } }).result.entries).toContainEqual(
      { seq: expect.any(Number), turnId: turn.turnId, recordedAt: expect.any(Number), kind: "refused", capability: "edit", reason: "capability-not-granted" },
    );
    expect(session.closed).toBe(false);
  });
});

describe("a reply settles only what was asked", () => {
  it("accepts a skipped output prefix only for an explicit truncation, never a stale cursor", async () => {
    const h = await deviceHarness(), s = scripted(), c = await testController(s.carrier);
    await pairWithHarness(h, c, { web: [...FULL, "edit", "terminal"] });
    const session = await connected(c);
    const { workspaceId } = await workspace(session);
    const operationId = randomUUID();
    const log = (cursor: number, truncated: boolean) => ({ operationId, cursor, nextCursor: cursor + 2, more: false, truncated, log: "ok" });
    const ask = () => session.read("workspace.runLog", workspaceDestination(workspaceId), { actionId: "run", operationId, cursor: 5 });
    s.replaceNext("read", () => ({ ok: true, result: log(7, true) }));
    expect(await ask()).toEqual({ ok: true, result: log(7, true) });
    s.replaceNext("read", () => ({ ok: true, result: log(0, false) }));
    expect(await ask()).toEqual({ ok: false, reason: "invalid-response" });
  });

  it.each(["PTY_LIST", "PTY_RESIZE"] as const)("refuses an answer to %s about another terminal", async operation => {
    const h = await deviceHarness(), s = scripted(), c = await testController(s.carrier);
    await pairWithHarness(h, c, { web: [...FULL, "edit", "terminal"] });
    const session = await connected(c);
    const { workspaceId } = await workspace(session), destination = workspaceDestination(workspaceId);
    const terminalId = randomUUID(), other = randomUUID();
    if (operation === "PTY_LIST") {
      s.replaceNext("read", () => ({ ok: true, result: { terminalId: other, output: "theirs", next: 6, gap: false } }));
      expect(await session.read("PTY_LIST", destination, { terminalId })).toEqual({ ok: false, reason: "invalid-response" });
    } else {
      s.replaceNext("operate", () => ({ ok: true, result: { terminalId: other } }));
      expect(await session.operate("PTY_RESIZE", destination, { terminalId, cols: 80, rows: 24 })).toMatchObject({ ok: false, reason: "uncertain" });
    }
    expect(session.closed).toBe(true);
  });

  it("names the operation in the app's log when its answer ends the connection, and nothing when the person ends it", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {}); onTestFinished(() => { warn.mockRestore(); });
    const h = await deviceHarness(), s = scripted(), c = await testController(s.carrier), said = () => warn.mock.calls.flat();
    await pairWithHarness(h, c, { web: FULL });
    const session = await connected(c), { workspaceId } = await workspace(session);
    s.replaceNext("read", () => ({ ok: true, result: { words: "private" } }));
    expect(await session.read("workspace.get", workspaceDestination(workspaceId))).toEqual({ ok: false, reason: "invalid-response" });
    expect([session.closed, said()]).toEqual([true, [`[remote-hosts] connection ended here computer=${HOST.slice(0, 8)} reason=bad-answer detail=workspace.get`]]);
    warn.mockClear(); const next = await connected(c); c.controller.disconnect(HOST); await next.ended;
    expect(said()).toEqual([]);
  });

  it("rejects setup output in a status-only answer", async () => {
    const h = await deviceHarness(), s = scripted(), c = await testController(s.carrier);
    await pairWithHarness(h, c, { web: FULL });
    const session = await connected(c);
    const { workspaceId } = await workspace(session);
    const operationId = randomUUID();
    const latest = { state: "passed", operationId, mayStop: false };
    const output = { operationId, cursor: 0, nextCursor: 2, more: false, truncated: false, log: "ok" };
    s.replaceNext("read", () => ({ ok: true, result: { hasCommand: true, latest, output } }));
    expect(await session.read("workspace.setupInfo", workspaceDestination(workspaceId), { statusOnly: true }))
      .toEqual({ ok: false, reason: "invalid-response" });
  });

  it("refuses a well-formed reply about another workspace or chat, and learns nothing from it", async () => {
    const h = await deviceHarness();
    const s = scripted();
    const c = await testController(s.carrier);
    await pairWithHarness(h, c, { web: FULL });
    let session = await connected(c);
    const { workspaceId, chatId } = await workspace(session);
    const other = randomUUID();

    s.replaceNext("read", result => ({ ...result, result: { ...(result.result as Frame), workspaceId: other } }));
    expect(await session.read("workspace.get", workspaceDestination(workspaceId))).toEqual({ ok: false, reason: "invalid-response" });
    expect(session.closed).toBe(true);
    // The substituted workspace was never learned: nothing may be sent to it.
    session = await connected(c);
    expect(await session.read("chats.list", workspaceDestination(other))).toEqual({ ok: false, reason: "unknown-workspace" });

    s.replaceNext("read", result => ({ ...result, result: { ...(result.result as Frame), chatId: other } }));
    expect(await session.read("messages.window", workspaceDestination(workspaceId), { chatId })).toEqual({ ok: false, reason: "invalid-response" });
    expect(session.closed).toBe(true);

    // An upsert answered with another chat stays uncertain: the send is kept, the connection ends.
    session = await connected(c);
    const asked = randomUUID();
    s.replaceNext("operate", result => ({ ...result, result: { chat: { ...((result.result as Frame).chat as Frame), chatId: other } } }));
    const upsert = await session.operate("chats.upsert", workspaceDestination(workspaceId), { chat: { chatId: asked } });
    expect(upsert).toMatchObject({ ok: false, reason: "uncertain" });
    expect(session.closed).toBe(true);
    expect(c.controller.uncertainSends(HOST)).toEqual([expect.objectContaining({ operationId: upsert.operationId, status: "sent" })]);

    // Its status, answered about another chat, settles nothing either; the real answer does.
    session = await connected(c);
    s.replaceNext("status", result => {
      const status = result.result as { state: string; result?: { chat: Frame } };
      return { ...result, result: { ...status, result: { chat: { ...status.result!.chat, chatId: other } } } };
    });
    expect(await session.statusOf(upsert.operationId!)).toEqual({ ok: false, reason: "invalid-response" });
    expect(c.controller.uncertainSends(HOST)).toHaveLength(1);
    session = await connected(c);
    expect(await session.statusOf(upsert.operationId!)).toMatchObject({ ok: true, result: { state: "succeeded", result: { chat: { chatId: asked } } } });
    expect(c.controller.uncertainSends(HOST)).toEqual([]);
  });
});

describe("a refusal that does not rule out a run", () => {
  it("keeps a send the host refused as payload-changed, which it also says when reconciling an existing receipt", async () => {
    await deviceHarness();
    const s = scripted();
    const c = await testController(s.carrier);
    await pairWithHarness(harnesses[0]!, c, { web: FULL });
    const session = await connected(c);
    s.replaceNext("operate", () => ({ ok: false, reason: "payload-changed" }));
    const sent = await session.operate("workspace.create", repoDestination("web"), {});
    expect(sent).toMatchObject({ ok: false, reason: "payload-changed" });
    expect(c.controller.uncertainSends(HOST)).toEqual([expect.objectContaining({ operationId: sent.operationId, status: "may-have-run" })]);
  });
});

describe("a replay restores the prompts still waiting", () => {
  it("can answer a prompt shown before the disconnect, and drops one answered from another connection meanwhile", async () => {
    const h = await deviceHarness();
    const s = scripted();
    const c = await testController(s.carrier);
    await pairWithHarness(h, c, { web: FULL });
    const events: RemoteHostEventView[] = [];
    const syncs: Array<readonly RemoteHostPrompt[]> = [];
    const options: ConnectOptions = { onEvent: event => events.push(event), onSync: sync => syncs.push(sync.requests) };
    let session = await connected(c, options);
    const turn = await startTurn(session);
    const answerFor = (prompt: RemoteHostPrompt) => ({
      destination: { hostId: HOST, workspaceId: prompt.workspaceId }, requestId: prompt.requestId,
      resolverEpoch: prompt.resolverEpoch, turnId: prompt.turnId, kind: prompt.kind,
    });
    const shown = () => events.filter((event): event is Extract<RemoteHostPrompt, { kind: "permission" }> => event.kind === "permission");

    h.port.permission(turn.turnId, "Edit README.md");
    await until(() => shown().length === 1, "the first prompt");
    const first = shown()[0]!;
    session.close();
    await session.ended;

    // Same boot: a replay. The prompt came before the saved cursor, so only the refreshed list brings it back.
    session = await connected(c, options);
    expect(session.mode).toBe("replayed");
    expect(syncs.at(-1)!.map(prompt => prompt.requestId)).toEqual([first.requestId]);
    const answers = s.sent.answer ?? 0;
    expect(await session.answer(answerFor(first), { decision: "allow" })).toEqual({ ok: true, result: { answered: true } });
    expect(s.sent.answer).toBe(answers + 1);

    h.port.permission(turn.turnId, "Edit package.json");
    await until(() => shown().length === 2, "the second prompt");
    const second = shown()[1]!;
    const principal = session.principal;
    session.close();
    await session.ended;
    // Answered on another connection of this controller while this one was away.
    expect(await h.adapter.answer(principal, { principal, answer: answerFor(second), response: { decision: "deny" } }))
      .toMatchObject({ ok: true });
    // And a newer prompt arrives meanwhile: it comes back both in the list and as a replayed event.
    h.port.permission(turn.turnId, "Run tests");
    await hostPrompt(h, principal, "Run tests");

    session = await connected(c, options);
    expect(session.mode).toBe("replayed");
    const waiting = syncs.at(-1)!.map(prompt => prompt.requestId);
    expect(waiting).not.toContain(second.requestId);
    expect(waiting).toHaveLength(1);
    const third = shown().at(-1)!;
    expect(third.title).toBe("Run tests");
    expect(waiting).toEqual([third.requestId]);
    const before = s.sent.answer ?? 0;
    expect(await session.answer(answerFor(second), { decision: "allow" })).toEqual({ ok: false, reason: "wrong-request" });
    expect(s.sent.answer ?? 0).toBe(before);
    expect(await session.answer(answerFor(third), { decision: "allow" })).toEqual({ ok: true, result: { answered: true } });
  });
});

describe("the cursor moves past an event only once the consumer took it", () => {
  it("replays an event the consumer threw on, live and during a replay", async () => {
    const h = await deviceHarness();
    const c = await testController(socketCarrier(() => h.socketPath));
    await pairWithHarness(h, c, { web: FULL });
    const texts: string[] = [];
    let failOn: string | null = "boom";
    const options: ConnectOptions = {
      onEvent: event => {
        if (event.kind !== "text") return;
        if (event.text === failOn) throw new Error("renderer busy");
        texts.push(event.text);
      },
    };
    const session = await connected(c, options);
    const turn = await startTurn(session);
    h.port.text(turn.turnId, "one");
    await until(() => texts.length === 1, "the first event");
    h.port.text(turn.turnId, "boom");
    expect(await session.ended).toEqual({ state: "unreachable", cause: "delivery-failed" });

    // The replay brings it again; the consumer throws again, so this connection is not published either.
    h.port.text(turn.turnId, "two");
    await hostText(h, session.principal, turn.workspaceId, turn.chatId, "two");
    expect(await c.controller.connect(HOST, options)).toEqual({ ok: false, reading: { state: "unreachable", cause: "delivery-failed" } });
    expect(texts).toEqual(["one"]);

    failOn = null;
    const back = await connected(c, options);
    expect(back.mode).toBe("replayed");
    expect(texts).toEqual(["one", "boom", "two"]);
    h.port.text(turn.turnId, "three");
    await until(() => texts.length === 4, "a live event after recovery");
    expect(texts).toEqual(["one", "boom", "two", "three"]);
  });
});

describe("a read is bound to the request as it was sent", () => {
  it("matches the reply against the copy it sent, whatever the caller changes while it is out", async () => {
    const h = await deviceHarness();
    const s = scripted();
    const c = await testController(s.carrier);
    await pairWithHarness(h, c, { web: FULL });
    let session = await connected(c);
    const { workspaceId, chatId } = await workspace(session);
    const other = randomUUID();

    // The genuine reply for what was sent still counts after the caller points its objects elsewhere.
    const destination = { kind: "workspace" as const, hostId: HOST, workspaceId };
    const read = session.read("workspace.get", destination);
    destination.workspaceId = other;
    expect(await read).toMatchObject({ ok: true, result: { workspaceId } });
    const params = { chatId };
    const window = session.read("messages.window", workspaceDestination(workspaceId), params);
    params.chatId = other;
    expect(await window).toMatchObject({ ok: true, result: { chatId } });
    expect(session.closed).toBe(false);

    // A reply about the id the caller switched to is still a reply about another one.
    s.replaceNext("read", result => ({ ...result, result: { ...(result.result as Frame), workspaceId: other } }));
    const moved = { kind: "workspace" as const, hostId: HOST, workspaceId };
    const substituted = session.read("workspace.get", moved);
    moved.workspaceId = other;
    expect(await substituted).toEqual({ ok: false, reason: "invalid-response" });
    expect(session.closed).toBe(true);

    session = await connected(c);
    s.replaceNext("read", result => ({ ...result, result: { ...(result.result as Frame), chatId: other } }));
    const switched = { chatId };
    const substitutedWindow = session.read("messages.window", workspaceDestination(workspaceId), switched);
    switched.chatId = other;
    expect(await substitutedWindow).toEqual({ ok: false, reason: "invalid-response" });
    expect(session.closed).toBe(true);
  });

  it("refuses an optional param set to undefined as invalid params, with nothing sent and no notice", async () => {
    const h = await deviceHarness();
    const s = scripted();
    const c = await testController(s.carrier);
    await pairWithHarness(h, c, { web: FULL });
    const session = await connected(c);
    const { workspaceId, chatId } = await workspace(session);
    const operates = s.sent.operate ?? 0;
    const reads = s.sent.read ?? 0;
    expect(await session.operate("workspace.create", repoDestination("web"), { baseBranch: undefined })).toEqual({ ok: false, reason: "invalid-params" });
    expect(await session.read("messages.window", workspaceDestination(workspaceId), { chatId, limit: undefined }))
      .toEqual({ ok: false, reason: "invalid-params" });
    expect(s.sent.operate ?? 0).toBe(operates);
    expect(s.sent.read ?? 0).toBe(reads);
    expect(c.controller.uncertainSends(HOST)).toEqual([]);
    expect(session.closed).toBe(false);
  });
});

describe("a pending refresh is authoritative for what came before it", () => {
  const answerFor = (prompt: RemoteHostPrompt) => ({
    destination: { hostId: HOST, workspaceId: prompt.workspaceId }, requestId: prompt.requestId,
    resolverEpoch: prompt.resolverEpoch, turnId: prompt.turnId, kind: prompt.kind,
  });
  const permissions = (events: RemoteHostEventView[]) =>
    events.filter((event): event is Extract<RemoteHostPrompt, { kind: "permission" }> => event.kind === "permission");

  it("never shows again a replayed prompt answered elsewhere before the refresh, and keeps one that arrives after it", async () => {
    const h = await deviceHarness();
    const sent: Record<string, number> = {};
    const hold = { events: false, pendingResult: false, pendingId: null as string | null, held: 0 };
    const arrived: string[] = [];
    const script: CarrierScript = {
      outbound: frame => {
        const type = String(frame.type);
        sent[type] = (sent[type] ?? 0) + 1;
        if (type === "pending" && hold.pendingResult && hold.pendingId === null) hold.pendingId = String(frame.id);
      },
      inbound: frame => {
        if (frame.type === "event") arrived.push(String((frame.event as { title?: string; kind: string }).title ?? (frame.event as { kind: string }).kind));
        if (hold.events && frame.type === "event") {
          hold.events = false;
          hold.held += 1;
          return "hold";
        }
        if (hold.pendingId !== null && frame.type === "result" && frame.id === hold.pendingId) {
          hold.pendingId = null;
          hold.pendingResult = false;
          hold.held += 1;
          return "hold";
        }
        return "pass";
      },
    };
    const carrier = socketCarrier(() => h.socketPath, undefined, script);
    const c = await testController(carrier);
    await pairWithHarness(h, c, { web: FULL });
    const events: RemoteHostEventView[] = [];
    const syncs: Array<readonly RemoteHostPrompt[]> = [];
    const options: ConnectOptions = { onEvent: event => events.push(event), onSync: sync => syncs.push(sync.requests) };
    let session = await connected(c, options);
    const turn = await startTurn(session);
    const principal = session.principal;
    session.close();
    await session.ended;

    // Raised while away, so it comes back as a replayed event; held there until another connection answered it.
    h.port.permission(turn.turnId, "Edit README.md");
    await hostPrompt(h, principal, "Edit README.md");
    hold.events = true;
    const connecting = c.controller.connect(HOST, options);
    await until(() => hold.held === 1, "the replayed prompt to be held");
    const [stale] = (await h.adapter.pendingRequests(principal) as { result: { requests: RemoteHostPrompt[] } }).result.requests;
    expect(await h.adapter.answer(principal, { principal, answer: answerFor(stale!), response: { decision: "deny" } })).toMatchObject({ ok: true });
    carrier.release();
    const outcome = await connecting;
    if (!outcome.ok) throw new Error(`connect failed: ${JSON.stringify(outcome.reading)}`);
    session = outcome.session;
    sessions.push(session);
    expect(session.mode).toBe("replayed");
    expect(syncs.at(-1)).toEqual([]);
    expect(permissions(events).map(prompt => prompt.requestId)).not.toContain(stale!.requestId);
    const answers = sent.answer ?? 0;
    expect(await session.answer(answerFor(stale!), { decision: "allow" })).toEqual({ ok: false, reason: "wrong-request" });
    expect(sent.answer ?? 0).toBe(answers);

    // A prompt raised after the refresh was asked is newer than its answer: shown and answerable.
    session.close();
    await session.ended;
    hold.pendingResult = true;
    const again = c.controller.connect(HOST, options);
    await until(() => hold.held === 2, "the pending result to be held");
    h.port.permission(turn.turnId, "Run tests");
    // Arrived behind the held pending result, so both reach the controller in one chunk.
    await until(() => arrived.includes("Run tests"), "the new prompt to be held behind the pending result");
    carrier.release();
    const back = await again;
    if (!back.ok) throw new Error(`connect failed: ${JSON.stringify(back.reading)}`);
    sessions.push(back.session);
    const fresh = permissions(events).at(-1)!;
    expect(fresh.title).toBe("Run tests");
    expect(await back.session.answer(answerFor(fresh), { decision: "allow" })).toEqual({ ok: true, result: { answered: true } });
  });

  it("never restores a prompt whose turn finished while an explicit refresh was out, even in the same chunk", async () => {
    const h = await deviceHarness();
    const sent: Record<string, number> = {};
    const hold = { pendingId: null as string | null, armed: false, held: false };
    const arrived: string[] = [];
    const carrier = socketCarrier(() => h.socketPath, undefined, {
      outbound: frame => {
        const type = String(frame.type);
        sent[type] = (sent[type] ?? 0) + 1;
        if (type === "pending" && hold.armed && hold.pendingId === null) hold.pendingId = String(frame.id);
      },
      inbound: frame => {
        if (hold.held && frame.type === "event") arrived.push((frame.event as { kind: string }).kind);
        if (!hold.held && frame.type === "result" && frame.id === hold.pendingId) {
          hold.held = true;
          return "hold";
        }
        return "pass";
      },
    });
    const c = await testController(carrier);
    await pairWithHarness(h, c, { web: FULL });
    const events: RemoteHostEventView[] = [];
    const session = await connected(c, { onEvent: event => events.push(event) });
    const turn = await startTurn(session);
    h.port.permission(turn.turnId, "Edit README.md");
    await until(() => permissions(events).length === 1, "the prompt");
    const shown = permissions(events)[0]!;

    // The host reads its list while the prompt is still open; the reply is held.
    hold.armed = true;
    const refreshing = session.pending();
    await until(() => hold.held, "the pending result to be held");
    // The turn finishes: its done event queues behind the held reply, and both arrive together.
    h.port.finish(turn.turnId);
    await until(() => arrived.includes("done"), "the done event to be held behind the pending result");
    carrier.release();

    expect(await refreshing).toEqual({ ok: true, result: { requests: [] } });
    expect(events.at(-1)).toMatchObject({ kind: "done", turnId: turn.turnId });
    const answers = sent.answer ?? 0;
    expect(await session.answer(answerFor(shown), { decision: "allow" })).toEqual({ ok: false, reason: "wrong-request" });
    expect(sent.answer ?? 0).toBe(answers);
  });

  it("drops on an explicit refresh a prompt shown earlier and answered elsewhere since", async () => {
    const h = await deviceHarness();
    const s = scripted();
    const c = await testController(s.carrier);
    await pairWithHarness(h, c, { web: FULL });
    const events: RemoteHostEventView[] = [];
    const session = await connected(c, { onEvent: event => events.push(event) });
    const turn = await startTurn(session);
    h.port.permission(turn.turnId, "Edit README.md");
    await until(() => permissions(events).length === 1, "the prompt");
    const shown = permissions(events)[0]!;
    const { principal } = session;
    expect(await h.adapter.answer(principal, { principal, answer: answerFor(shown), response: { decision: "deny" } })).toMatchObject({ ok: true });
    expect(await session.pending()).toEqual({ ok: true, result: { requests: [] } });
    const answers = s.sent.answer ?? 0;
    expect(await session.answer(answerFor(shown), { decision: "allow" })).toEqual({ ok: false, reason: "wrong-request" });
    expect(s.sent.answer ?? 0).toBe(answers);
  });
});

describe("a delivery failure right after a resync", () => {
  it("leaves no cursor past the event, so the next connection resyncs again and the host's state still has it", async () => {
    const h = await deviceHarness();
    const sealing = fixtureSealing();
    const first = await testController(socketCarrier(() => h.socketPath), { sealing });
    await pairWithHarness(h, first, { web: FULL });
    const before = await connected(first);
    const turn = await startTurn(before);
    before.close();
    await before.ended;

    // A restarted controller has no cursor: it resyncs. An event lands right behind the snapshot and the consumer throws on it.
    const hold = { snapshotId: null as string | null, held: false, after: [] as string[] };
    const carrier = socketCarrier(() => h.socketPath, undefined, {
      outbound: frame => {
        if (frame.type === "snapshot" && hold.snapshotId === null) hold.snapshotId = String(frame.id);
      },
      inbound: frame => {
        if (!hold.held && frame.type === "result" && frame.id === hold.snapshotId) {
          hold.held = true;
          return "hold";
        }
        if (hold.held && frame.type === "event") hold.after.push(String((frame.event as { text?: string }).text));
        return "pass";
      },
    });
    const restarted = await testController(carrier, { dir: first.dir, sealing });
    const texts: string[] = [];
    let failOn: string | null = "boom";
    const options: ConnectOptions = {
      onEvent: event => {
        if (event.kind !== "text") return;
        if (event.text === failOn) throw new Error("renderer busy");
        texts.push(event.text);
      },
    };
    const failing = restarted.controller.connect(HOST, options);
    await until(() => hold.held, "the snapshot to be held");
    h.port.text(turn.turnId, "boom");
    await until(() => hold.after.includes("boom"), "the event to be held behind the snapshot");
    carrier.release();
    expect(await failing).toEqual({ ok: false, reading: { state: "unreachable", cause: "delivery-failed" } });

    failOn = null;
    const back = await connected(restarted, options);
    expect(back.mode).toBe("resynced");
    // The event the consumer missed is in the new snapshot's transcript, not lost behind a cursor.
    const transcripts = (back.snapshot as { transcripts: Array<{ entries: Array<{ kind: string; text?: string }> }> }).transcripts;
    expect(transcripts.flatMap(transcript => transcript.entries).filter(entry => entry.kind === "text").map(entry => entry.text)).toEqual(["boom"]);
    h.port.text(turn.turnId, "after");
    await until(() => texts.includes("after"), "a live event after the second resync");
    expect(texts).not.toContain("boom");
  });
});

describe("account-bound queued delivery", () => {
  it.each(["queued", "running", "dropped"])("settles a saved host prompt as %s after a lost reply", async state => {
    const { s, session, scope, draft, queue } = await queued();
    await queue.putUnsent(scope, draft);
    s.replaceNext("operate", () => ({ ok: false, reason: "outcome-unknown" }));
    await session.deliverQueuedPrompt(queue, scope, () => scope);
    const result = { state, turnId: state === "running" ? randomUUID() : null };
    s.replaceNext("status", () => ({ ok: true, result }));
    expect(await session.deliverQueuedPrompt(queue, scope, () => scope)).toEqual({ ok: true, result });
    expect(await queue.list(scope)).toEqual(state === "queued" ? [{ ...draft, state: "waiting", receiptHeld: true }] : []);
    expect(await queue.failedDrafts(scope)).toEqual(state === "dropped" ? [draft] : []);
  });

  it("sends the next prompt behind one the host queued, with its own mode, model, effort and speed, and follows both by their ids", async () => {
    const { s, session, scope, draft, queue } = await queued();
    const next = { operationId: randomUUID(), text: "then this", modeId: "plan", modelId: "opus", effort: null, speed: "fast" as const };
    const answer = (type: string, result: unknown) => s.replaceNext(type, () => ({ ok: true, result }));
    await queue.putUnsent(scope, draft);
    await queue.putUnsent(scope, next);
    for (const ahead of [0, 1]) {
      answer("operate", { state: "queued", ahead });
      expect(await session.deliverQueuedPrompt(queue, scope, () => scope)).toMatchObject({ ok: true });
    }
    const prompts = s.frames.filter(frame => frame.type === "operate").slice(-2);
    expect(prompts).toMatchObject([{ request: { operationId: draft.operationId } }, { request: { operationId: next.operationId } }]);
    expect(prompts.map(frame => frame.params)).toEqual([{ chatId: scope.chatId, prompt: draft.text },
      { chatId: scope.chatId, prompt: next.text, modeId: "plan", modelId: "opus", effort: null, speed: "fast" }]);
    expect((await queue.list(scope)).map(item => item.state)).toEqual(["waiting", "waiting"]);
    expect(await session.deliverQueuedPrompt(queue, scope, () => scope)).toMatchObject({ ok: false, reason: "unknown-operation" });
    answer("status", { state: "running", turnId: randomUUID() });
    answer("status", { state: "unconfirmed", operationId: next.operationId });
    expect(await session.followQueuedPrompts(queue, scope, () => scope)).toEqual({ ok: true });
    expect(await queue.list(scope)).toEqual([]);
    // The host no longer knows it, so it never ran: the person has the text back.
    expect(await queue.failedDrafts(scope)).toEqual([{ operationId: next.operationId, text: next.text }]);
  });

  async function queued() {
    const h = await deviceHarness();
    const s = scripted();
    const c = await testController(s.carrier, { account: "arun" });
    await pairWithHarness(h, c, { web: FULL });
    const session = await connected(c);
    const chat = await workspace(session);
    const scope = { ...chat, accountId: "arun", deviceId: session.principal.controllerId, placement: "remote",
      owner: "personal", ownerId: "arun", projectId: "project", repositoryId: "web", accessRevision: "r1",
      pairingId: session.host.pairingAlias, hostId: HOST, profileId: session.principal.profileId,
      grantEpoch: session.principal.grantEpoch, bindingGeneration: 1 } as const;
    const draft = { operationId: randomUUID(), text: "one message" };
    const { queue } = createWorkspaceStorage(c.profile.root, c.sealing);
    return { h, s, c, session, scope, draft, queue };
  }

  it("leaves a draft with a non-host chat ID unsent and cancelable across restarts", async () => {
    const { s, c, session, scope, draft, queue } = await queued();
    const invalid = { ...scope, chatId: "chat-one" };
    await queue.putUnsent(invalid, draft);
    const sent = { ...s.sent };
    const reopened = createWorkspaceStorage(c.profile.root, c.sealing).queue;
    for (const store of [queue, reopened]) {
      expect(await session.deliverQueuedPrompt(store, invalid, () => invalid))
        .toMatchObject({ ok: false, reason: "invalid-params" });
      expect(await store.list(invalid)).toEqual([{ ...draft, state: "unsent" }]);
    }
    expect(s.sent.operate).toBe(sent.operate);
    expect(s.sent.status).toBe(sent.status);
    expect(await reopened.cancelUnsent(invalid, draft.operationId)).toBe(true);
  });

  it("reads the host binding generation for the selected chat without changing ordinary workspace replies", async () => {
    const { h, session, scope } = await queued();
    const binding = h.bindings.get(scope.workspaceId)!;
    const destination = workspaceDestination(scope.workspaceId);
    h.bindings.remap(scope.workspaceId, binding.generation, { repositoryId: scope.repositoryId, nativeWorkspaceId: binding.nativeWorkspaceId });
    expect((await session.read("workspace.get", destination)).result).not.toHaveProperty("promptTarget");
    const promptTarget = { chatId: scope.chatId };
    expect(await session.read("workspace.get", destination, { promptTarget }))
      .toMatchObject({ ok: true, result: { promptTarget: { ...promptTarget, bindingGeneration: binding.generation + 1 } } });
  });

  it("refuses discovery replies for a different chat in the same workspace", async () => {
    const { session, scope, s } = await queued();
    const promptTarget = { chatId: randomUUID(), bindingGeneration: scope.bindingGeneration };
    s.replaceNext("read", frame => ({ ...frame, result: { ...(frame.result as Frame), promptTarget } }));
    expect(await session.read("workspace.get", workspaceDestination(scope.workspaceId), { promptTarget: { chatId: scope.chatId } }))
      .toEqual({ ok: false, reason: "invalid-response" });
    expect(session.closed).toBe(true);
  });

  it.each(["rebound", "missing-chat"] as const)("leaves a %s target unsent until its host confirms the chat and binding", async kind => {
    const { h, session, scope, draft, queue, s } = await queued();
    const target = kind === "missing-chat" ? { ...scope, chatId: randomUUID() } : scope;
    if (kind === "rebound") {
      const binding = h.bindings.get(scope.workspaceId)!;
      h.bindings.remap(scope.workspaceId, scope.bindingGeneration,
        { repositoryId: scope.repositoryId, nativeWorkspaceId: binding.nativeWorkspaceId });
    }
    await queue.putUnsent(target, draft);
    const sent = s.sent.operate;
    expect(await session.deliverQueuedPrompt(queue, target, () => target)).toMatchObject({
      ok: false, reason: kind === "rebound" ? "binding-changed" : "invalid-request",
    });
    expect(s.sent.operate).toBe(sent);
    expect(await queue.list(target)).toEqual([{ ...draft, state: "unsent" }]);
    expect(await queue.cancelUnsent(target, draft.operationId)).toBe(true);
    expect(h.db.prepare("SELECT 1 FROM remote_receipts WHERE operation_id = ?").get(draft.operationId)).toBeUndefined();
  });

  it("retains an editable draft on an older host or a changed attachment during confirmation", async () => {
    const { s, session, scope, draft, queue } = await queued();
    const sent = s.sent.operate;
    await queue.putUnsent(scope, draft);
    s.replaceNext("read", () => ({ ok: false, reason: "invalid-params" }));
    expect(await session.deliverQueuedPrompt(queue, scope, () => scope)).toMatchObject({ ok: false, reason: "invalid-params" });
    let active = true;
    s.replaceNext("read", result => { active = false; return result; });
    expect(await session.deliverQueuedPrompt(queue, scope, () => active ? scope : undefined))
      .toMatchObject({ ok: false, reason: "identity-changed" });
    expect(s.sent.operate).toBe(sent);
    expect(await queue.list(scope)).toEqual([{ ...draft, state: "unsent" }]);
  });

  it("does not run a queued turn on a binding changed during the durable claim", async () => {
    const { h, session, scope, draft, queue } = await queued();
    await queue.putUnsent(scope, draft);
    const raced = { ...queue, claimUnsent: async (...args: Parameters<typeof queue.claimUnsent>) => {
      const claimed = await queue.claimUnsent(...args);
      const binding = h.bindings.get(scope.workspaceId)!;
      h.bindings.remap(scope.workspaceId, scope.bindingGeneration,
        { repositoryId: scope.repositoryId, nativeWorkspaceId: binding.nativeWorkspaceId });
      return claimed;
    } };
    expect(await session.deliverQueuedPrompt(raced, scope, () => scope)).toMatchObject({ ok: false });
    expect(h.db.prepare("SELECT 1 FROM remote_receipts WHERE operation_id = ?").get(draft.operationId)).toBeUndefined();
    expect(h.db.prepare("SELECT 1 FROM host_transcript WHERE chat_id = ?").get(scope.chatId)).toBeUndefined();
    expect(await queue.list(scope)).toEqual([{ ...draft, state: "uncertain" }]);
    expect(await session.deliverQueuedPrompt(queue, scope, () => scope, draft.operationId))
      .toMatchObject({ ok: false, reason: "binding-changed" });
    expect(h.db.prepare("SELECT 1 FROM remote_receipts WHERE operation_id = ?").get(draft.operationId)).toBeUndefined();
  });

  it("returns a pre-claim refusal to the editable device queue and stops before the next prompt", async () => {
    const { s, session, scope, draft, queue } = await queued();
    const later = { operationId: randomUUID(), text: "later" };
    await queue.putUnsent(scope, draft);
    await queue.putUnsent(scope, later);
    const before = s.sent.operate;
    s.replaceNext("operate", () => ({ ok: false, reason: "capability-not-granted", started: false }));
    expect(await session.deliverQueuedPrompt(queue, scope, () => scope)).toMatchObject({
      ok: false, reason: "capability-not-granted", started: false,
    });
    expect(s.sent.operate).toBe(before + 1);
    expect(await queue.list(scope)).toEqual([{ ...draft, state: "unsent" }, { ...later, state: "unsent" }]);
    expect(await queue.failedDrafts(scope)).toEqual([]);
    await queue.putUnsent(scope, { ...draft, text: "edited" });
    expect(await queue.cancelUnsent(scope, draft.operationId)).toBe(true);
    expect(await queue.list(scope)).toEqual([{ ...later, state: "unsent" }]);
  });

  it.each([false, true])("keeps failed text recoverable after the chat disappears during claim, lost reply %s", async lost => {
    const { h, s, c, session, scope, draft, queue } = await queued();
    const later = { operationId: randomUUID(), text: "next" };
    await queue.putUnsent(scope, draft);
    await queue.putUnsent(scope, later);
    const raced = { ...queue, claimUnsent: async (...args: Parameters<typeof queue.claimUnsent>) => {
      const claimed = await queue.claimUnsent(...args);
      h.port.chats.delete(scope.chatId);
      return claimed;
    } };
    if (lost) s.replaceNext("operate", () => ({ ok: false, reason: "outcome-unknown" }));
    const result = await session.deliverQueuedPrompt(raced, scope, () => scope);
    if (lost) {
      expect(result).toMatchObject({ ok: false, reason: "outcome-unknown" });
      expect((await queue.list(scope))[0]).toMatchObject({ ...draft, state: "uncertain" });
      expect(await session.deliverQueuedPrompt(queue, scope, () => scope)).toMatchObject({
        ok: true, result: { state: "failed", error: { code: "chat-not-in-workspace" } },
      });
    } else expect(result).toMatchObject({ ok: false, error: { code: "chat-not-in-workspace" } });
    expect(h.port.turns.size).toBe(0);
    const back = createWorkspaceStorage(c.profile.root, c.sealing).queue;
    expect(await back.list(scope)).toEqual([{ ...later, state: "unsent" }]);
    expect(await back.failedDrafts(scope)).toEqual([draft]);
    expect(await back.failedDrafts({ ...scope, grantEpoch: 2 })).toEqual([draft]);
    expect(await back.dismissFailedDraft(scope, draft.operationId)).toBe(true);
    expect(await queue.failedDrafts(scope)).toEqual([]);
  });

  it("does not claim an edit another window made after validation", async () => {
    const { s, c, session, scope, draft, queue } = await queued();
    const other = createWorkspaceStorage(c.profile.root, c.sealing).queue;
    const edited = { ...draft, text: "still editing" };
    await queue.putUnsent(scope, draft);
    const count = s.sent.operate;
    const raced = { ...queue, list: async () => {
      const pending = await queue.list(scope);
      await other.putUnsent(scope, edited);
      return pending;
    } };
    expect(await session.deliverQueuedPrompt(raced, scope, () => scope)).toMatchObject({ ok: false, reason: "superseded" });
    expect(s.sent.operate).toBe(count);
    expect(await other.list(scope)).toEqual([{ ...edited, state: "unsent" }]);
  });

  it.each(["unsent", "accepted"] as const)("follows a %s prompt through a changed grant without sending it twice", async state => {
    const { h, s, c, session, scope, draft, queue } = await queued();
    const next = { operationId: randomUUID(), text: "next" };
    const count = s.sent.operate!;
    await queue.putUnsent(scope, draft);
    await queue.putUnsent(scope, next);
    if (state === "accepted") {
      s.replaceNext("operate", () => ({ ok: false, reason: "outcome-unknown" }));
      expect(await session.deliverQueuedPrompt(queue, scope, () => scope)).toMatchObject({ ok: false });
    }
    h.controllers.regrant(scope.deviceId, { repositories: { web: FULL } });
    await session.ended;
    const back = await connected(c);
    await back.read("workspace.list");
    const changed = { ...scope, grantEpoch: back.principal.grantEpoch, accessRevision: "r2" };
    expect(changed.grantEpoch).toBe(scope.grantEpoch + 1);
    if (state === "accepted") {
      // The earlier receipt is readable only under the access it was accepted with.
      for (const retry of [undefined, draft.operationId])
        expect(await back.deliverQueuedPrompt(queue, changed, () => changed, retry)).toMatchObject({ ok: false });
      expect(await queue.dismissUncertain(changed, draft.operationId)).toBe(true);
    } else expect(await back.deliverQueuedPrompt(queue, changed, () => changed)).toMatchObject({ ok: true });
    expect(s.sent.operate).toBe(count + 1);
    expect(await back.deliverQueuedPrompt(queue, changed, () => changed)).toMatchObject({ ok: true });
    expect(await queue.list(changed)).toEqual([]);
    const said = h.db.prepare("SELECT body FROM host_transcript WHERE chat_id = ? AND kind = 'user'").all(scope.chatId);
    expect(said.map(row => (row as { body: string }).body).sort()).toEqual([next.text, draft.text].sort());
  });

  it.each(["forgotten", "revoked"] as const)("clears a %s host's saved history and keeps its unsent prompts", async how => {
    const { h, c, session, scope, draft, queue } = await queued();
    const { cache } = createWorkspaceStorage(c.profile.root, c.sealing);
    cache.keep(true);
    const other = { ...scope, hostId: randomUUID() };
    const page = { method: "history" as const, messages: [{ id: "m1", role: "agent" as const, text: "answer" }], before: null };
    for (const target of [scope, { ...scope, accessRevision: "r2" }, other]) await cache.store(target, page);
    await queue.putUnsent(scope, draft);
    if (how === "revoked") {
      h.controllers.revoke(scope.deviceId);
      await session.ended;
    } else c.controller.forget(HOST);
    await until(() => (c.controller.status(HOST).reading?.state ?? "") === (how === "revoked" ? "access-revoked" : "not-set-up"), "the lost access");
    expect(await cache.read(scope)).toBeNull();
    expect(await cache.read({ ...scope, accessRevision: "r2" })).toBeNull();
    expect(await cache.read(other)).toEqual(page);
    expect(await queue.list(scope)).toEqual([{ ...draft, state: "unsent" }]);
  });

  it("clears again on the next pairing change when saved history could not be cleared", async () => {
    const { c, scope } = await queued();
    const { cache } = createWorkspaceStorage(c.profile.root, c.sealing);
    cache.keep(true);
    await cache.store(scope, { method: "history", messages: [], before: null });
    const lock = acquireExclusiveLock({
      file: join(c.profile.root, "workspace-history.lock"), record: { kind: "zeros.workspace.storage.v1" }, classify: () => "live",
    });
    c.controller.forget(HOST);
    expect(await cache.read(scope)).not.toBeNull();
    lock();
    c.controller.abandonPairing("none");
    expect(await cache.read(scope)).toBeNull();
  });

  it("delivers a full host prompt without cutting a multibyte character", async () => {
    const { h, session, scope, draft, queue } = await queued();
    const text = "字".repeat(33_332) + "🙂";
    await queue.putUnsent(scope, { ...draft, text });
    expect(await session.deliverQueuedPrompt(queue, scope, () => scope)).toMatchObject({ ok: true });
    expect(h.db.prepare("SELECT body FROM host_transcript WHERE chat_id = ? AND kind = 'user'").get(scope.chatId))
      .toEqual({ body: text });
    expect(await queue.list(scope)).toEqual([]);
  });

  it.each(["before", "after"] as const)("resumes %s acceptance without automatically repeating a send", async point => {
    const { h, s, c, session, scope, draft, queue } = await queued();
    await queue.putUnsent(scope, draft);
    const count = s.sent.operate!;
    expect(await session.deliverQueuedPrompt(queue, scope, () => ({ ...scope, accessRevision: "r2" })))
      .toMatchObject({ ok: false, reason: "identity-changed" });
    expect(s.sent.operate).toBe(count);
    if (point === "before") {
      // The process was killed between its durable claim and the first network write.
      expect(await queue.claimUnsent(scope, draft.operationId)).toEqual(draft);
    } else {
      // Lose the result after the host has started the turn.
      s.replaceNext("operate", () => ({ ok: false, reason: "outcome-unknown" }));
      expect(await session.deliverQueuedPrompt(queue, scope, () => scope)).toMatchObject({ ok: false });
    }
    session.close();
    const restarted = await testController(s.carrier, { account: "arun", dir: c.dir, sealing: c.sealing });
    const back = await connected(restarted);
    await back.read("workspace.list");
    const restored = createWorkspaceStorage(c.profile.root, c.sealing).queue;
    if (point === "after") {
      // Once a host has acknowledged a receipt, a later inconsistent status
      // cannot turn it back into an unconfirmed prompt, even after restart.
      s.replaceNext("status", () => ({ ok: true, result: { state: "unconfirmed", operationId: draft.operationId } }));
      expect(await back.deliverQueuedPrompt(restored, scope, () => scope, draft.operationId))
        .toMatchObject({ ok: false, reason: "not-unconfirmed" });
      expect(s.sent.operate).toBe(count + 1);
    }
    const result = await back.deliverQueuedPrompt(restored, scope, () => scope);
    expect(result, result.reason).toMatchObject({ ok: true, result: { state: point === "before" ? "unconfirmed" : "succeeded" } });
    expect(s.sent.operate).toBe(count + (point === "before" ? 0 : 1));
    if (point === "before") {
      expect(await back.deliverQueuedPrompt(restored, scope, () => scope, randomUUID())).toMatchObject({ ok: false });
      expect(await back.deliverQueuedPrompt(restored, scope, () => scope, draft.operationId)).toMatchObject({ ok: true });
    }
    expect(s.sent.operate).toBe(count + 1);
    expect(await restored.list(scope)).toEqual([]);
    expect(h.db.prepare("SELECT state FROM remote_receipts WHERE operation_id = ?").get(draft.operationId))
      .toEqual({ state: "succeeded" });
  });
});

it("streams stored history only to the connection that read the chat, stopping after a move", async () => {
  const h = await deviceHarness();
  setZerosDbPathForTesting(join(h.dir, "local.db"));
  try {
    const c = await testController(socketCarrier(() => h.socketPath));
    const older = await testController(socketCarrier(() => h.socketPath));
    await pairWithHarness(h, c, { web: FULL });
    await pairWithHarness(h, older, { web: FULL });
    const events: RemoteHostEventView[] = [], other: RemoteHostEventView[] = [];
    const stream = await connected(c, { announce: ["operation-catalog"], onEvent: event => events.push(event) });
    const previous = await connected(older, { onEvent: event => other.push(event) });
    const { workspaceId, chatId } = await workspace(stream);
    const dest = workspaceDestination(workspaceId);
    const available = () => h.adapter.operationCatalog().operations.find(entry => entry.operation === "chats.history");
    expect(available()).toMatchObject({ state: "unavailable", reason: "not-on-this-placement" });
    let visible = true;
    Object.assign(h.port, { openHistory: (notify: (event: RemoteHostEventView) => void) => new StoredChatHistory({
      tripwire: new CredentialTripwire(), notify,
      resolve: (native, chat) => visible && chat === chatId && h.port.chats.get(chat)?.native === native ?
        { localId: "existing", checkout: "/project", home: "/home/user" } : null,
    }) });
    expect(available()).toMatchObject({ state: "available", revision: 1 });
    const save = (text: string) => upsertChatMessagesBulk("existing", [{ kind: "text", msgId: "one", createdAt: 1,
      payload: JSON.stringify({ kind: "text", id: "one", role: "agent", text, createdAt: 1 }) }]);
    save("existing message");
    const page = await stream.read("chats.history", dest, { chatId, limit: 20 });
    expect(page).toMatchObject({ ok: true, result: { chatId, rows: [{ msgId: "one", message: { text: "existing message" } }] } });
    const since = (page.result as { cursor: string }).cursor;
    save("changed on the Mac");
    await until(() => events.some(event => event.kind === "history"), "the history change");
    expect(await stream.read("chats.historyChanges", dest, { chatId, since })).toMatchObject({
      ok: true, result: { rows: [{ msgId: "one", message: { text: "changed on the Mac" } }], more: false },
    });
    expect(await stream.read("chats.history", dest, { chatId, limit: 20, beforeMsgId: "missing" }))
      .toMatchObject({ ok: true, result: { chatId, reset: true } });
    visible = false;
    save("now private");
    await settle(1150);
    expect(events.filter(event => event.kind === "history")).toHaveLength(1);
    expect(other.some(event => event.kind === "history")).toBe(false);
    expect((await previous.read("workspace.list")).ok).toBe(true);
    expect((await stream.read("chats.historyChanges", dest, { chatId, since })).ok).toBe(false);
  } finally {
    closeZerosDb();
    setZerosDbPathForTesting(null);
  }
});

describe("more requests at once than a host allows on one connection", () => {
  async function busy(options: ConnectOptions = {}, timeoutMs?: number) {
    const h = await deviceHarness();
    const sent: Frame[] = [], held = { on: false };
    const open = socketCarrier(() => h.socketPath, { dropNext: false }, {
      outbound: frame => { sent.push(frame); },
      inbound: () => held.on ? [] : "pass",
    });
    const c = await testController(open, timeoutMs === undefined ? {} : { timeoutMs });
    await pairWithHarness(h, c, { web: [...FULL, "read"] });
    const session = await connected(c, options);
    const { workspaceId } = (await session.operate("workspace.create", repoDestination("web"), {})).result as { workspaceId: string };
    const destination = workspaceDestination(workspaceId), chatId = randomUUID();
    await session.operate("chats.upsert", destination, { chat: { chatId } });
    const asked = (operation: string) => sent.filter(frame => (frame.request as { operation?: string } | undefined)?.operation === operation).length;
    return { c, session, held, destination, chatId, asked };
  }

  it("answers all of them, and keeps the connection", async () => {
    const { session, asked } = await busy();
    const before = asked("workspace.list");
    const answers = await Promise.all(Array.from({ length: 60 }, () => session.read("workspace.list")));
    expect(answers.filter(answer => !answer.ok)).toEqual([]);
    expect(asked("workspace.list") - before).toBe(60);
    expect(session.closed).toBe(false);
  });

  it("sends Stop past the ones that wait", async () => {
    const { session, held, destination, chatId, asked } = await busy();
    held.on = true;
    const reads = Array.from({ length: 40 }, () => session.read("workspace.get", destination));
    await until(() => asked("workspace.get") > 0, "the first reads");
    const stopped = session.operate("AGENT_CANCEL", destination, { chatId, turnId: randomUUID() });
    await until(() => asked("AGENT_CANCEL") === 1, "Stop");
    expect(asked("workspace.get")).toBeLessThan(40);
    session.close();
    await Promise.all([...reads, stopped]);
  });

  it("says a change that still waited never started, when the connection ends or this person is being checked again", async () => {
    for (const [how, reason] of [["ends", "not-connected"], ["checked", "revalidating"]] as const) {
      let may = true;
      const { c, session, held, destination, asked } = await busy({ mayDispatch: () => may }, 1_000);
      const upserts = asked("chats.upsert");
      held.on = true;
      const reads = Array.from({ length: 24 }, () => session.read("workspace.get", destination));
      const change = session.operate("chats.upsert", destination, { chat: { chatId: randomUUID() } });
      await until(() => c.controller.uncertainSends(HOST).length === 1, "the change to wait");
      // While the person is being checked, the reads run out of time and make room.
      if (how === "checked") may = false;
      else session.close();
      expect(await change, how).toMatchObject({ ok: false, started: false, reason });
      expect(c.controller.uncertainSends(HOST), how).toEqual([]);
      expect(asked("chats.upsert"), how).toBe(upserts);
      await Promise.all(reads);
    }
  });
});
