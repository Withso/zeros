// What the controller sends and accepts, checked against review 11: a
// request leaves only in a shape the host admits, a reply settles only what
// was asked, a replay restores the prompts still waiting, and the cursor
// moves past an event only once the consumer took it.

import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import type { RemoteDestination } from "@zeros/protocol/remote-host";
import {
  FULL, HOST, repoDestination, settle, startHarness, tempDir, workspaceDestination, type Harness,
} from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import type { ConnectOptions, RemoteHostEventView, RemoteHostPrompt, RemoteHostSession } from "../controller";
import { pairWithHarness, socketCarrier, testController, type CarrierScript, type DropGate, type TestController } from "./controller-fixtures";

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
  const state: { type: string | null; id: string | null; replace: ((result: Frame) => Frame) | null } = { type: null, id: null, replace: null };
  const script: CarrierScript = {
    outbound: frame => {
      const type = String(frame.type);
      sent[type] = (sent[type] ?? 0) + 1;
      if (state.type === type && state.id === null) state.id = String(frame.id);
    },
    inbound: frame => {
      if (frame.type !== "result" || state.id === null || frame.id !== state.id || !state.replace) return "pass";
      const replaced = { ...frame, result: state.replace(frame.result as Frame) };
      state.type = state.id = null;
      state.replace = null;
      return [replaced];
    },
  };
  return {
    sent,
    carrier: socketCarrier(() => harnesses.at(-1)!.socketPath, gate, script),
    /** The next request of this type gets `replace` applied to its result. */
    replaceNext(type: string, replace: (result: Frame) => Frame) {
      state.type = type;
      state.id = null;
      state.replace = replace;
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
      [session.operate("workspace.create", repo, { agentId: "claude" }), "invalid-params", "agent the host does not run"],
      [session.operate("chats.upsert", ws, { chat: { chatId: chatId.toUpperCase() } }), "invalid-params", "uppercase chat id"],
      [session.read("messages.window", ws, { chatId, limit: 500 }), "invalid-params", "window too large"],
      [session.read("git.diff", ws, { path: "README.md" }), "invalid-params", "diff params"],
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
});

describe("a reply settles only what was asked", () => {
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
    await settle(40);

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
    await settle(40);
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
