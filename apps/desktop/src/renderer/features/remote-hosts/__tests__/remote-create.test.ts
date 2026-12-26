// Gate 2.6c: creating on a paired Mac is workspace.create, chats.upsert and
// AGENT_PROMPT, each with its own id. Each step recovers on its own, by its
// own id; a step already done is never sent again, so a lost prompt
// acknowledgement never makes a second workspace. Nothing falls back to Local.
import type { RemoteAgentRow, RemoteAgentsList } from "@zeros/protocol/remote-agents";
import { describe, expect, it, vi } from "vitest";
import { RemoteRefusedError } from "../../../platform/bridge/remote-unavailable";
import { classifySend, RemoteCreateFlow, RemoteCreates, startRemoteCreate, type RemoteCallResult, type RemoteCreateOps } from "../remote-create";
import { RemoteCreateDrafts } from "../remote-create-drafts";

const id = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, "0")}`;
const HOST = id(1), WS = id(2), CHAT = id(3), TURN = id(4);
const input = { hostId: HOST, repositoryId: "web", chatId: CHAT, prompt: "Fix the build" };

type Sent = { operation: string; destination: unknown; params: Record<string, unknown>; operationId: string };

/**
 * A host behind the real controller's rules: every send gets a fresh id; a
 * send whose fate is known (a success, or a status that settled it) is
 * forgotten, so Check status and retry on it answer `unknown-operation`, as
 * the service does once the controller settled it.
 */
function fakeHost(script: Partial<Record<string, (sent: Sent) => RemoteCallResult>> = {}) {
  const sent: Sent[] = [];
  const statuses = new Map<string, RemoteCallResult>();
  const retried: string[] = [];
  const checked: string[] = [];
  const settled = new Set<string>();
  const settle = (reply: RemoteCallResult, operationId: string) => {
    if (reply.ok) settled.add(operationId);
    return reply;
  };
  let next = 100;
  const ok: Record<string, (s: Sent) => RemoteCallResult> = {
    "workspace.create": s => ({ ok: true, operationId: s.operationId, result: { workspaceId: WS } }),
    "chats.upsert": s => ({ ok: true, operationId: s.operationId, result: { chat: s.params.chat } }),
    AGENT_PROMPT: s => ({ ok: true, operationId: s.operationId, result: { turnId: TURN } }),
  };
  const ops: RemoteCreateOps = {
    operate: async (destination, operation, params) => {
      const s = { operation, destination, params, operationId: id(next++) };
      sent.push(s);
      return settle((script[operation] ?? ok[operation])!(s), s.operationId);
    },
    checkStatus: async (_hostId, operationId) => {
      checked.push(operationId);
      if (settled.has(operationId)) return { ok: false, reason: "unknown-operation" };
      const reply = statuses.get(operationId) ?? { ok: false, reason: "uncertain" };
      const state = (reply.result as { state?: string } | undefined)?.state;
      if (reply.ok && (state === "succeeded" || state === "failed" || state === "running" || state === "queued" || state === "dropped")) settled.add(operationId);
      return reply;
    },
    retry: async (_hostId, operationId) => {
      retried.push(operationId);
      if (settled.has(operationId)) return { ok: false, reason: "unknown-operation" };
      const original = sent.find(s => s.operationId === operationId)!;
      return settle(ok[original.operation]!(original), operationId);
    },
  };
  return { ops, sent, statuses, retried, checked, settled, operations: () => sent.map(s => s.operation) };
}

describe("remote create sequence", () => {
  it("runs the three steps in order, each its own operation, with the prompt only in AGENT_PROMPT", async () => {
    const host = fakeHost();
    const state = await new RemoteCreateFlow(host.ops, input).run();
    expect(state).toMatchObject({ phase: "done", workspaceId: WS, turnId: TURN });
    expect(host.operations()).toEqual(["workspace.create", "chats.upsert", "AGENT_PROMPT"]);
    expect(new Set(host.sent.map(s => s.operationId)).size).toBe(3);
    expect(host.sent[0]).toMatchObject({ destination: { kind: "repository", hostId: HOST, repositoryId: "web" }, params: { agentId: "fixture" } });
    expect(host.sent[0]!.params).not.toHaveProperty("prompt");
    expect(host.sent[1]).toMatchObject({ destination: { kind: "workspace", hostId: HOST, workspaceId: WS }, params: { chat: { chatId: CHAT } } });
    expect(host.sent[2]).toMatchObject({ params: { chatId: CHAT, prompt: "Fix the build" } });
  });

  it("accepts a legacy fixture chat without an agent id but never prompts a provider in its place", async () => {
    const legacy = fakeHost({ "chats.upsert": () => ({ ok: true, result: { chat: { chatId: CHAT } } }) });
    expect(await new RemoteCreateFlow(legacy.ops, input).run()).toMatchObject({ phase: "done" });
    const other = fakeHost({ "chats.upsert": () => ({ ok: true, result: { chat: { chatId: CHAT, agentId: "codex" } } }) });
    expect(await new RemoteCreateFlow(other.ops, input).run()).toMatchObject({ phase: "unreadable" });
    expect(other.operations()).toEqual(["workspace.create", "chats.upsert"]);
  });

  it("a lost prompt acknowledgement never creates another workspace: recovery follows the prompt up by its own id", async () => {
    const host = fakeHost({ AGENT_PROMPT: s => ({ ok: false, reason: "uncertain", operationId: s.operationId }) });
    const flow = new RemoteCreateFlow(host.ops, input);
    expect(await flow.run()).toMatchObject({ phase: "waiting", workspaceId: WS, steps: { prompt: { status: "uncertain", evidence: "sent" } } });
    const promptId = host.sent[2]!.operationId;
    host.statuses.set(promptId, { ok: true, result: { state: "succeeded", result: { turnId: TURN } } });
    expect(await flow.recover()).toMatchObject({ phase: "done", turnId: TURN });
    expect(await flow.run()).toMatchObject({ phase: "done" });
    expect(host.operations()).toEqual(["workspace.create", "chats.upsert", "AGENT_PROMPT"]);
    expect(host.checked).toEqual([promptId]);
  });

  it.each(["running", "queued", "dropped"])("settles a lost prompt once as %s and keeps dropped text recoverable", async state => {
    const host = fakeHost({ AGENT_PROMPT: s => ({ ok: false, reason: "uncertain", operationId: s.operationId }) });
    const flow = new RemoteCreateFlow(host.ops, input);
    await flow.run();
    const prompt = host.sent[2]!.operationId;
    const turnId = state === "running" ? TURN : null;
    host.statuses.set(prompt, { ok: true, result: { state, turnId } });
    const result = await flow.recover();
    if (state === "dropped") expect(result).toMatchObject({
      phase: "failed", steps: { prompt: { status: "failed", reason: "dropped" } }, input: { prompt: input.prompt },
    });
    else expect(result).toMatchObject({ phase: "done", steps: { prompt: { status: "done" } }, turnId });
    expect(flow.stepActions("prompt")).toEqual([]);
    await flow.recover();
    expect(host.checked).toEqual([prompt]);
    expect(host.operations()).toEqual(["workspace.create", "chats.upsert", "AGENT_PROMPT"]);
  });

  it("keeps a prompt refused before queue admission out of recovery without losing its text", async () => {
    const host = fakeHost({ AGENT_PROMPT: s => ({
      ok: false, operationId: s.operationId, reason: "capability-not-granted",
      started: false,
    }) });
    const flow = new RemoteCreateFlow(host.ops, input);
    expect(await flow.run()).toMatchObject({ phase: "failed", input: { prompt: input.prompt },
      steps: { prompt: { status: "failed", reason: "capability-not-granted" } } });
    expect(flow.stepActions("prompt")).toEqual([]);
  });

  it("recovers an uncertain create by its id, then continues with the chat and prompt", async () => {
    const host = fakeHost({ "workspace.create": s => ({ ok: false, reason: "uncertain", operationId: s.operationId }) });
    const flow = new RemoteCreateFlow(host.ops, input);
    expect(await flow.run()).toMatchObject({ phase: "waiting", workspaceId: null });
    // Still unknown: running again sends nothing.
    expect(await flow.run()).toMatchObject({ phase: "waiting" });
    expect(host.operations()).toEqual(["workspace.create"]);
    host.statuses.set(host.sent[0]!.operationId, { ok: true, result: { state: "succeeded", result: { workspaceId: WS } } });
    expect(await flow.recover()).toMatchObject({ phase: "done", workspaceId: WS });
    expect(host.operations()).toEqual(["workspace.create", "chats.upsert", "AGENT_PROMPT"]);
  });

  // Separate cases: the controller never turns a held (accepted) receipt back into unconfirmed.
  it("never resends an accepted step", async () => {
    const host = fakeHost({ "chats.upsert": s => ({ ok: false, reason: "uncertain", operationId: s.operationId }) });
    const flow = new RemoteCreateFlow(host.ops, input);
    await flow.run();
    const chatId = host.sent[1]!.operationId;
    host.statuses.set(chatId, { ok: true, result: { state: "accepted" } });
    expect(await flow.recover()).toMatchObject({ phase: "waiting", steps: { chat: { evidence: "accepted" } } });
    expect(await flow.retryStep("chat")).toMatchObject({ phase: "waiting", steps: { chat: { evidence: "accepted" } } });
    expect(host.retried).toEqual([]);
    expect(host.operations()).toEqual(["workspace.create", "chats.upsert"]);
  });

  it("retries an unconfirmed step once, with its original id", async () => {
    const host = fakeHost({ "chats.upsert": s => ({ ok: false, reason: "uncertain", operationId: s.operationId }) });
    const flow = new RemoteCreateFlow(host.ops, input);
    await flow.run();
    const chatId = host.sent[1]!.operationId;
    host.statuses.set(chatId, { ok: true, result: { state: "unconfirmed", operationId: chatId } });
    await flow.recover();
    expect(await flow.retryStep("chat")).toMatchObject({ phase: "done" });
    expect(host.retried).toEqual([chatId]);
    expect(host.operations()).toEqual(["workspace.create", "chats.upsert", "AGENT_PROMPT"]);
  });

  it("sends only the prompt as new, after an unknown outcome; the workspace and chat are never sent again", async () => {
    const host = fakeHost({ AGENT_PROMPT: s => host.sent.filter(x => x.operation === "AGENT_PROMPT").length === 1
      ? { ok: false, reason: "outcome-unknown", operationId: s.operationId }
      : { ok: true, operationId: s.operationId, result: { turnId: TURN } } });
    const flow = new RemoteCreateFlow(host.ops, input);
    expect(await flow.run()).toMatchObject({ steps: { prompt: { status: "uncertain", evidence: "unknown" } } });
    expect(await flow.sendPromptAsNew(host.sent[2]!.operationId)).toMatchObject({ phase: "done", turnId: TURN });
    expect(host.operations()).toEqual(["workspace.create", "chats.upsert", "AGENT_PROMPT", "AGENT_PROMPT"]);
  });

  it("never sends a prompt that merely may have run as new: it offers Check status and Dismiss", async () => {
    const host = fakeHost({ AGENT_PROMPT: s => ({ ok: false, reason: "host-error", operationId: s.operationId }) });
    const flow = new RemoteCreateFlow(host.ops, input);
    expect(await flow.run()).toMatchObject({ phase: "waiting", steps: { prompt: { status: "uncertain", evidence: "may-have-run" } } });
    expect(flow.stepActions("prompt")).toEqual(["check-status", "dismiss"]);
    expect(await flow.sendPromptAsNew(host.sent[2]!.operationId)).toMatchObject({ phase: "waiting", steps: { prompt: { evidence: "may-have-run" } } });
    expect(host.operations()).toEqual(["workspace.create", "chats.upsert", "AGENT_PROMPT"]);
  });

  it("offers the same actions as any uncertain send, and never a new send of the workspace or chat", async () => {
    for (const step of ["workspace.create", "chats.upsert"] as const) {
      const host = fakeHost({ [step]: (s: Sent) => ({ ok: false, reason: "outcome-unknown", operationId: s.operationId }) });
      const flow = new RemoteCreateFlow(host.ops, input);
      await flow.run();
      const name = step === "workspace.create" ? "workspace" : "chat";
      expect(flow.stepActions(name)).toEqual(["dismiss"]);
      expect(await flow.sendPromptAsNew(host.sent[0]!.operationId)).toMatchObject({ phase: "waiting" });
      expect(host.sent.filter(s => s.operation === step)).toHaveLength(1);
    }
    const host = fakeHost({ AGENT_PROMPT: s => ({ ok: false, reason: "uncertain", operationId: s.operationId }) });
    const flow = new RemoteCreateFlow(host.ops, input);
    await flow.run();
    expect(flow.stepActions("prompt")).toEqual(["check-status"]);
    expect(flow.stepActions("workspace")).toEqual([]);
    host.statuses.set(host.sent[2]!.operationId, { ok: true, result: { state: "unconfirmed" } });
    await flow.recover();
    expect(flow.stepActions("prompt")).toEqual(["retry", "dismiss"]);
    host.statuses.set(host.sent[2]!.operationId, { ok: true, result: { state: "outcome-unknown" } });
    await flow.recover();
    expect(flow.stepActions("prompt")).toEqual(["send-as-new", "dismiss"]);
  });

  it("a refusal before any receipt fails the step; a create with no text sends no prompt", async () => {
    expect(classifySend({ ok: false, reason: "not-available" })).toEqual({ status: "failed", reason: "not-available" });
    expect(classifySend({ ok: false, reason: "invalid-params", operationId: id(9) })).toMatchObject({ status: "failed" });
    expect(classifySend({ ok: false, reason: "host-error", operationId: id(9) })).toMatchObject({ status: "uncertain", evidence: "may-have-run" });
    const host = fakeHost();
    expect(await new RemoteCreateFlow(host.ops, { ...input, prompt: "  " }).run()).toMatchObject({ phase: "done", turnId: null });
    expect(host.operations()).toEqual(["workspace.create", "chats.upsert"]);
  });

  it("a stopped create sends nothing more", async () => {
    let release!: () => void, entered!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const reached = new Promise<void>(resolve => { entered = resolve; });
    const base = fakeHost();
    const ops: RemoteCreateOps = { ...base.ops, operate: async (...args) => { entered(); await held; return base.ops.operate(...args); } };
    const flows = new RemoteCreates();
    const flow = flows.begin({ account: "account-a", hostId: HOST, repositoryId: "web" }, "one", ops, input)!;
    const running = flow.run();
    // The create is out when remote workspaces turn off.
    await reached;
    flows.stopAll();
    release();
    expect(await running).toMatchObject({ phase: "stopped" });
    expect(base.operations()).toEqual(["workspace.create"]);
  });
});

describe("a confirmed step whose result this window can't read (review 30)", () => {
  // What the bridge hands back for a change once access changed while it was out: the outcome, no content.
  const redacted = (s: Sent): RemoteCallResult => ({ ok: true, operationId: s.operationId });

  it("ends the create as unreadable: never sent again, no Check status (the controller settled it), no chat or prompt", async () => {
    const host = fakeHost({ "workspace.create": redacted });
    const flow = new RemoteCreateFlow(host.ops, input);
    expect(await flow.run()).toMatchObject({ phase: "unreadable", workspaceId: null, steps: { workspace: { status: "confirmed" }, chat: { status: "todo" } } });
    expect(flow.stepActions("workspace")).toEqual([]);
    expect(await flow.run()).toMatchObject({ phase: "unreadable" });
    expect(await flow.recover()).toMatchObject({ phase: "unreadable" });
    // Nothing asks the host about a send the controller no longer knows.
    expect(host.checked).toEqual([]);
    expect(host.operations()).toEqual(["workspace.create"]);
  });

  it("an uncertain create whose status comes back without its result ends unreadable; the settled id is never asked again", async () => {
    const host = fakeHost({ "workspace.create": s => ({ ok: false, reason: "uncertain", operationId: s.operationId }) });
    const flow = new RemoteCreateFlow(host.ops, input);
    await flow.run();
    const createId = host.sent[0]!.operationId;
    // What the bridge hands back once access changed: the receipt state only.
    host.statuses.set(createId, { ok: true, result: { state: "succeeded" } });
    expect(await flow.recover()).toMatchObject({ phase: "unreadable", steps: { workspace: { status: "confirmed", operationId: createId } } });
    expect(host.settled.has(createId)).toBe(true);
    expect(await flow.recover()).toMatchObject({ phase: "unreadable" });
    expect(host.checked).toEqual([createId]);
    expect(host.operations()).toEqual(["workspace.create"]);
  });

  it("a chat upsert that succeeds without its chat (access changed) holds the prompt", async () => {
    for (const reply of [redacted, (s: Sent) => ({ ok: true, operationId: s.operationId, result: { chat: { chatId: id(77) } } })]) {
      const host = fakeHost({ "chats.upsert": reply });
      const flow = new RemoteCreateFlow(host.ops, input);
      expect(await flow.run()).toMatchObject({ phase: "unreadable", workspaceId: WS, steps: { chat: { status: "confirmed" }, prompt: { status: "todo" } } });
      expect(host.operations()).toEqual(["workspace.create", "chats.upsert"]);
    }
  });

  it("a confirmed prompt with an unreadable turn ends the create: nothing depends on it", async () => {
    const host = fakeHost({ AGENT_PROMPT: redacted });
    const flow = new RemoteCreateFlow(host.ops, input);
    expect(await flow.run()).toMatchObject({ phase: "done", turnId: null, steps: { prompt: { status: "confirmed" } } });
    expect(flow.stepActions("prompt")).toEqual([]);
    expect(await flow.sendPromptAsNew(host.sent[2]!.operationId)).toMatchObject({ phase: "done" });
    expect(host.operations()).toEqual(["workspace.create", "chats.upsert", "AGENT_PROMPT"]);
  });
});

describe("follow-ups that never send twice (review 30)", () => {
  it("a retry refused here keeps the step's id and evidence", async () => {
    for (const reason of ["revalidating", "not-connected", "expired"]) {
      const host = fakeHost({ "chats.upsert": s => ({ ok: false, reason: "uncertain", operationId: s.operationId }) });
      const chatOp = () => host.sent[1]!.operationId;
      const flow = new RemoteCreateFlow({ ...host.ops, retry: async () => ({ ok: false, reason }) }, input);
      await flow.run();
      host.statuses.set(chatOp(), { ok: true, result: { state: "unconfirmed", operationId: chatOp() } });
      await flow.recover();
      expect(await flow.retryStep("chat")).toMatchObject({ phase: "waiting", steps: { chat: { status: "uncertain", operationId: chatOp(), evidence: "unconfirmed" } } });
      expect(flow.stepActions("chat")).toEqual(["retry", "dismiss"]);
    }
  });

  it("Send as new is bound to the send whose warning was acknowledged: a second unknown outcome needs a new decision", async () => {
    const host = fakeHost({ AGENT_PROMPT: s => ({ ok: false, reason: "outcome-unknown", operationId: s.operationId }) });
    const flow = new RemoteCreateFlow(host.ops, input);
    await flow.run();
    const first = host.sent[2]!.operationId;
    // Two queued presses for the same warning.
    const [one, two] = await Promise.all([flow.sendPromptAsNew(first), flow.sendPromptAsNew(first)]);
    expect(one).toMatchObject({ steps: { prompt: { status: "uncertain", evidence: "unknown" } } });
    const second = host.sent[3]!.operationId;
    expect(two).toMatchObject({ steps: { prompt: { operationId: second } } });
    expect(host.operations()).toEqual(["workspace.create", "chats.upsert", "AGENT_PROMPT", "AGENT_PROMPT"]);
    // A new decision, for the new send, sends once more.
    await flow.sendPromptAsNew(second);
    expect(host.operations().filter(name => name === "AGENT_PROMPT")).toHaveLength(3);
  });

  it("frees its queue once the last call settles", async () => {
    const flow = new RemoteCreateFlow(fakeHost().ops, input);
    const running = flow.run();
    expect(flow.busy).toBe(true);
    await running;
    await Promise.resolve();
    expect(flow.busy).toBe(false);
  });

  it("hands out frozen state: changing a snapshot changes nothing that is sent", async () => {
    const host = fakeHost({ "workspace.create": s => ({ ok: false, reason: "uncertain", operationId: s.operationId }) });
    const given = { ...input };
    const flow = new RemoteCreateFlow(host.ops, given);
    given.prompt = "something else";
    given.repositoryId = "other";
    const state = await flow.run();
    expect(Object.isFrozen(state) && Object.isFrozen(state.input) && Object.isFrozen(state.steps) && Object.isFrozen(state.steps.workspace)).toBe(true);
    expect(() => {
      (state.steps as Record<string, unknown>).workspace = { status: "todo" };
    }).toThrow();
    host.statuses.set(host.sent[0]!.operationId, { ok: true, result: { state: "succeeded", result: { workspaceId: WS } } });
    await flow.recover();
    expect(host.sent.map(s => s.params.prompt).filter(Boolean)).toEqual(["Fix the build"]);
    expect(host.sent[0]).toMatchObject({ destination: { repositoryId: "web" } });
  });
});

describe("starting a create in one scope (account, Mac, repository)", () => {
  const account = "account-a";
  const scope = { account, hostId: HOST, repositoryId: "web" };
  const setup = (ops: RemoteCreateOps) => {
    const drafts = new RemoteCreateDrafts();
    const creates = new RemoteCreates();
    let n = 50;
    const deps = { ops, drafts, creates, id: () => id(n++) };
    return { drafts, creates, busy: () => creates.holding(scope) !== undefined, start: () => startRemoteCreate(scope, deps) };
  };
  const flowOf = (started: ReturnType<typeof startRemoteCreate>) => {
    if (!started.ok) throw new Error(started.reason);
    return started.flow;
  };

  const ready: RemoteAgentRow = {
    provider: "opencode", allowed: true, installed: null, runtime: { source: "managed", version: "2.4.4", supported: true },
    signIn: "configured", unavailable: [],
  };
  const admitted = (agents: () => Promise<RemoteAgentsList>) => ({
    host: () => ({ hostId: HOST, pairing: "original", connected: true, grant: { repositories: { web: ["read", "create-workspace", "run-agent", "edit", "terminal"] } } }),
    agents,
  });

  it("uses only the explicit provider of the admitted Mac, even when the workspace reply needs recovery", async () => {
    const host = fakeHost({ "workspace.create": s => ({ ok: false, reason: "uncertain", operationId: s.operationId }) });
    const agents = vi.fn(async () => ({ agents: [{ ...ready, provider: "codex" as const }, ready], checkedAt: 1 }));
    const ops = { ...host.ops, ...admitted(agents) };
    const { drafts, creates } = setup(ops);
    drafts.set(scope, { text: "For this provider" });
    const choice = { ...scope, agentId: ready.provider };
    const flow = flowOf(startRemoteCreate(choice, { ops, creates, drafts, id: () => CHAT }));
    choice.agentId = "codex";
    expect(await flow.run()).toMatchObject({ phase: "waiting" });
    expect(agents).toHaveBeenCalledWith(HOST, { refresh: true });
    host.statuses.set(host.sent[0]!.operationId, { ok: true, result: { state: "succeeded", result: { workspaceId: WS } } });
    expect(await flow.recover()).toMatchObject({ phase: "done", turnId: TURN });
    expect(host.operations()).toEqual(["workspace.create", "chats.upsert", "AGENT_PROMPT"]);
    expect(host.sent.map(s => s.params)).toEqual([
      { agentId: "opencode" }, { chat: { chatId: CHAT, agentId: "opencode" } }, { chatId: CHAT, prompt: "For this provider" },
    ]);
    expect(agents).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a missing choice", undefined, [ready]],
    ["a different provider", "codex", [ready]],
    ["a refused provider", "opencode", [{ ...ready, allowed: false }]],
    ["a changed runtime", "opencode", [{ ...ready, unavailable: ["changed"] }]],
    ["an unsupported runtime", "opencode", [{ ...ready, runtime: { ...ready.runtime!, supported: false } }]],
    ["a signed-out account", "opencode", [{ ...ready, signIn: "signed-out" }]],
  ] as const)("keeps the draft and sends no operation for %s", async (_why, agentId, rows) => {
    const host = fakeHost();
    const ops = { ...host.ops, ...admitted(async () => ({ agents: rows.map(row => ({ ...row, unavailable: [...row.unavailable] })), checkedAt: 1 })) };
    const { drafts, creates, busy } = setup(ops);
    drafts.set(scope, { text: "Keep me" });
    const flow = flowOf(startRemoteCreate({ ...scope, ...(agentId ? { agentId } : {}) }, { ops, creates, drafts, id: () => CHAT }));
    expect(await flow.run()).toMatchObject({ phase: "failed", steps: { workspace: { reason: "agent-unavailable" } } });
    expect(host.sent).toEqual([]);
    expect(busy()).toBe(false);
    expect(drafts.get(scope)).toEqual({ text: "Keep me" });
  });

  it("begins with an agent whose program that computer brings for the first message, and not with one it can't bring", async () => {
    const claude: RemoteAgentRow = { ...ready, provider: "claude", runtime: null, signIn: "unavailable", unavailable: ["not-installed"] };
    const run = async (coming: RemoteAgentRow["coming"]) => {
      const host = fakeHost(), ops = { ...host.ops, ...admitted(async () => ({ agents: [{ ...claude, coming }], checkedAt: 1 })) }, { drafts, creates } = setup(ops);
      drafts.set(scope, { text: "Begin" });
      const flow = flowOf(startRemoteCreate({ ...scope, agentId: "claude" }, { ops, creates, drafts, id: () => CHAT }));
      return { ended: (await flow.run()).phase, sent: host.operations() };
    };
    expect(await run({})).toEqual({ ended: "done", sent: ["workspace.create", "chats.upsert", "AGENT_PROMPT"] });
    expect(await run({ failed: "not-started" })).toEqual({ ended: "failed", sent: [] });
    expect(await run(undefined)).toEqual({ ended: "failed", sent: [] });
  });

  it("says that there is no space left, not that the agent can't start", async () => {
    const host = fakeHost(), ops = { ...host.ops, ...admitted(async () => { throw new RemoteRefusedError("no-space"); }) };
    const { drafts, creates } = setup(ops);
    drafts.set(scope, { text: "Keep me" });
    const flow = flowOf(startRemoteCreate({ ...scope, agentId: ready.provider }, { ops, creates, drafts, id: () => CHAT }));
    expect(await flow.run()).toMatchObject({ phase: "failed", steps: { workspace: { reason: "no-space" } } });
    expect([host.sent, drafts.get(scope)]).toEqual([[], { text: "Keep me" }]);
  });

  it("retains the unconfirmed workspace id if a provider becomes unavailable before retry", async () => {
    const host = fakeHost({ "workspace.create": s => ({ ok: false, reason: "uncertain", operationId: s.operationId }) });
    let available = true;
    const ops = { ...host.ops, ...admitted(async () => ({ agents: available ? [ready] : [], checkedAt: 1 })) };
    const flow = new RemoteCreateFlow(ops, { ...input, agentId: ready.provider });
    await flow.run();
    const operationId = host.sent[0]!.operationId;
    host.statuses.set(operationId, { ok: true, result: { state: "unconfirmed" } });
    await flow.recover();
    available = false;
    expect(await flow.retryStep("workspace")).toMatchObject({ phase: "waiting", steps: { workspace: { operationId, evidence: "unconfirmed" } } });
    expect(host.retried).toEqual([]);
    available = true;
    expect(await flow.retryStep("workspace")).toMatchObject({ phase: "done" });
    expect(host.retried).toEqual([operationId]);
  });

  it.each(["account", "pairing", "inventory error"])("retains the draft if the provider check loses its caller or fails (%s)", async reason => {
    let resolve!: (value: RemoteAgentsList) => void;
    const read = new Promise<RemoteAgentsList>(done => { resolve = done; });
    const host = fakeHost();
    const agents = vi.fn(async () => {
      const result = await read;
      if (reason === "inventory error") throw new Error("host-changed");
      return result;
    });
    const ops = { ...host.ops, ...admitted(agents) };
    const { drafts, creates } = setup(ops);
    drafts.set(scope, { text: "Keep me" });
    const flow = flowOf(startRemoteCreate({ ...scope, agentId: "opencode" }, { ops, creates, drafts, id: () => CHAT }));
    await vi.waitFor(() => expect(agents).toHaveBeenCalledOnce());
    if (reason === "account") creates.retainAccount("account-b");
    if (reason === "pairing") {
      const host = ops.host();
      ops.host = () => ({ ...host, pairing: "replacement" });
    }
    resolve({ agents: [ready], checkedAt: 1 });
    expect(await flow.run()).toMatchObject({ phase: reason === "account" ? "stopped" : "failed" });
    expect(host.sent).toEqual([]);
    expect(drafts.get(scope)).toEqual({ text: "Keep me" });
  });

  it("does not prompt a chat returned for a different provider", async () => {
    const host = fakeHost({ "chats.upsert": () => ({ ok: true, result: { chat: { chatId: CHAT, agentId: "codex" } } }) });
    const ops = { ...host.ops, ...admitted(async () => ({ agents: [ready], checkedAt: 1 })) };
    expect(await new RemoteCreateFlow(ops, { ...input, agentId: "opencode" }).run()).toMatchObject({ phase: "unreadable" });
    expect(host.operations()).toEqual(["workspace.create", "chats.upsert"]);
  });

  it("sends only that scope's remote draft: never another Mac's, repository's or account's text", async () => {
    const host = fakeHost();
    const { drafts, start } = setup(host.ops);
    drafts.set(scope, { text: "Remote plan" });
    drafts.set({ ...scope, repositoryId: "docs" }, { text: "Docs plan" });
    drafts.set({ ...scope, account: "account-b" }, { text: "Other account" });
    await flowOf(start()).run();
    expect(host.sent.filter(s => s.operation === "AGENT_PROMPT").map(s => s.params.prompt)).toEqual(["Remote plan"]);
    expect(drafts.get({ ...scope, repositoryId: "docs" })).toEqual({ text: "Docs plan" });
    expect(drafts.get({ ...scope, account: "account-b" })).toEqual({ text: "Other account" });
  });

  it("a double submit sends one workspace.create: the second is refused while the first is out", async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const base = fakeHost();
    const { drafts, busy, start } = setup({ ...base.ops, operate: async (...args) => { await held; return base.ops.operate(...args); } });
    drafts.set(scope, { text: "Fix the build" });
    const first = flowOf(start());
    expect(start()).toEqual({ ok: false, reason: "create-in-progress" });
    expect(busy()).toBe(true);
    release();
    expect(await first.run()).toMatchObject({ phase: "done" });
    expect(base.operations()).toEqual(["workspace.create", "chats.upsert", "AGENT_PROMPT"]);
    // Settled: the scope is free again.
    expect(busy()).toBe(false);
  });

  it("a lost prompt acknowledgement holds the scope until the person abandons it; no second workspace", async () => {
    const host = fakeHost({ AGENT_PROMPT: s => ({ ok: false, reason: "uncertain", operationId: s.operationId }) });
    const { drafts, creates, busy, start } = setup(host.ops);
    drafts.set(scope, { text: "Fix the build" });
    expect(await flowOf(start()).run()).toMatchObject({ phase: "waiting" });
    expect(start()).toEqual({ ok: false, reason: "create-in-progress" });
    expect(host.operations()).toEqual(["workspace.create", "chats.upsert", "AGENT_PROMPT"]);
    // The workspace left, so its text left with it.
    expect(drafts.get(scope)).toBeUndefined();
    creates.abandon(scope);
    expect(busy()).toBe(false);
    expect(start().ok).toBe(true);
  });

  it("keeps the draft when the workspace is refused before it leaves, and frees the scope", async () => {
    const host = fakeHost({ "workspace.create": () => ({ ok: false, reason: "not-available" }) });
    const { drafts, busy, start } = setup(host.ops);
    drafts.set(scope, { text: "Fix the build" });
    expect(await flowOf(start()).run()).toMatchObject({ phase: "failed" });
    expect(drafts.get(scope)).toEqual({ text: "Fix the build" });
    expect(busy()).toBe(false);
  });

  it("answers a host call refused in this window: the create is interrupted, keeps its draft and holds the scope", async () => {
    const base = fakeHost();
    const { drafts, creates, busy, start } = setup({ ...base.ops, operate: async () => { throw new Error("REMOTE_UNAVAILABLE"); } });
    drafts.set(scope, { text: "Fix the build" });
    const flow = flowOf(start());
    await expect(flow.run()).resolves.toMatchObject({ phase: "interrupted", steps: { workspace: { status: "interrupted" } } });
    expect(flow.stepActions("workspace")).toEqual([]);
    expect(drafts.get(scope)).toEqual({ text: "Fix the build" });
    expect(start()).toEqual({ ok: false, reason: "create-in-progress" });
    creates.abandon(scope);
    expect(busy()).toBe(false);
    expect(drafts.get(scope)).toEqual({ text: "Fix the build" });
  });

  it("leaves a draft the person changed while the create was out", async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const base = fakeHost();
    const { drafts, start } = setup({ ...base.ops, operate: async (...args) => { await held; return base.ops.operate(...args); } });
    drafts.set(scope, { text: "Fix the build" });
    const flow = flowOf(start());
    drafts.set(scope, { text: "Next idea" });
    release();
    await flow.run();
    expect(drafts.get(scope)).toEqual({ text: "Next idea" });
  });

  it("a status check refused in this window leaves the step to follow up by its id", async () => {
    const host = fakeHost({ "workspace.create": s => ({ ok: false, reason: "uncertain", operationId: s.operationId }) });
    const flow = new RemoteCreateFlow({ ...host.ops, checkStatus: async () => { throw new Error("REMOTE_UNAVAILABLE"); } }, input);
    await flow.run();
    await expect(flow.recover()).resolves.toMatchObject({ phase: "waiting", steps: { workspace: { status: "uncertain" } } });
    expect(host.operations()).toEqual(["workspace.create"]);
  });

  it("refuses a prompt over the host's 100,000 UTF-8 bytes before anything is sent, and keeps the draft whole", () => {
    const host = fakeHost();
    const { drafts, busy, start } = setup(host.ops);
    // 50,001 characters, 100,002 bytes.
    const long = "é".repeat(50_001);
    drafts.set(scope, { text: long });
    expect(start()).toEqual({ ok: false, reason: "prompt-too-long" });
    expect(host.sent).toEqual([]);
    expect(drafts.get(scope)?.text).toBe(long);
    expect(busy()).toBe(false);
    drafts.set(scope, { text: "é".repeat(50_000) });
    expect(start().ok).toBe(true);
  });

  it("refuses a chat title over the host's 512 before a workspace is made", () => {
    const host = fakeHost();
    const drafts = new RemoteCreateDrafts();
    const creates = new RemoteCreates();
    let n = 50;
    const deps = { ops: host.ops, drafts, creates, id: () => id(n++) };
    drafts.set(scope, { text: "Fix the build" });
    expect(startRemoteCreate(scope, deps, "t".repeat(513))).toEqual({ ok: false, reason: "title-too-long" });
    expect(host.sent).toEqual([]);
    expect(drafts.get(scope)).toEqual({ text: "Fix the build" });
    expect(startRemoteCreate(scope, deps, "t".repeat(512)).ok).toBe(true);
  });

  it("a scope changed by its caller during a suspended create can't clear another repository's draft", async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const base = fakeHost();
    const drafts = new RemoteCreateDrafts();
    const creates = new RemoteCreates();
    let n = 50;
    const deps = { ops: { ...base.ops, operate: async (...args: Parameters<RemoteCreateOps["operate"]>) => { await held; return base.ops.operate(...args); } }, drafts, creates, id: () => id(n++) };
    const given = { ...scope };
    drafts.set(scope, { text: "Same text" });
    drafts.set({ ...scope, repositoryId: "docs" }, { text: "Same text" });
    const flow = flowOf(startRemoteCreate(given, deps));
    given.repositoryId = "docs";
    release();
    await flow.run();
    expect(drafts.get(scope)).toBeUndefined();
    expect(drafts.get({ ...scope, repositoryId: "docs" })).toEqual({ text: "Same text" });
    expect(base.sent[0]).toMatchObject({ destination: { repositoryId: "web" } });
  });

  it("an account switch drops the other account's creates, finished or failed, and their prompts with them", async () => {
    const host = fakeHost();
    const { drafts, creates, start } = setup(host.ops);
    drafts.set(scope, { text: "Account A's secret plan" });
    const done = flowOf(start());
    expect(await done.run()).toMatchObject({ phase: "done" });
    // Settled, it no longer holds the scope, but it is still listed for its own account.
    expect(creates.holding(scope)).toBeUndefined();
    expect(creates.list().map(state => state.input.prompt)).toEqual(["Account A's secret plan"]);
    creates.retainAccount("account-b");
    expect(creates.list()).toEqual([]);
    expect(creates.get(id(50))).toBeUndefined();

    const refused = fakeHost({ "workspace.create": () => ({ ok: false, reason: "not-available" }) });
    const second = setup(refused.ops);
    second.drafts.set(scope, { text: "Another plan" });
    expect(await flowOf(second.start()).run()).toMatchObject({ phase: "failed" });
    second.creates.retainAccount("account-b");
    expect(second.creates.list()).toEqual([]);
  });

  it("a new create in a scope drops that scope's settled one; other scopes keep theirs", async () => {
    const host = fakeHost();
    const { drafts, creates, start } = setup(host.ops);
    const docs = { ...scope, repositoryId: "docs" };
    let n = 90;
    drafts.set(docs, { text: "Docs plan" });
    await flowOf(startRemoteCreate(docs, { ops: host.ops, drafts, creates, id: () => id(n++) })).run();
    drafts.set(scope, { text: "First" });
    await flowOf(start()).run();
    drafts.set(scope, { text: "Second" });
    await flowOf(start()).run();
    expect(creates.list().map(state => state.input.prompt).sort()).toEqual(["Docs plan", "Second"]);
  });

  it("an unreadable create holds its scope until the person lets it go", async () => {
    const host = fakeHost({ "workspace.create": s => ({ ok: true, operationId: s.operationId }) });
    const { drafts, creates, busy, start } = setup(host.ops);
    drafts.set(scope, { text: "Fix the build" });
    expect(await flowOf(start()).run()).toMatchObject({ phase: "unreadable" });
    expect(start()).toEqual({ ok: false, reason: "create-in-progress" });
    creates.abandon(scope);
    expect(busy()).toBe(false);
  });

  it("an account change or a forgotten Mac stops its creates and frees their scopes", async () => {
    const held = new Promise<never>(() => undefined);
    const base = fakeHost();
    const sent: string[] = [];
    const { creates, start } = setup({ ...base.ops, operate: (_destination, operation) => (sent.push(operation), held) });
    const flow = flowOf(start());
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    creates.retainAccount("account-b");
    expect(creates.holding(scope)).toBeUndefined();
    expect(flow.snapshot().phase).toBe("stopped");
    const again = flowOf(start());
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    creates.retainHosts(new Set());
    expect(creates.holding(scope)).toBeUndefined();
    expect(again.snapshot().phase).toBe("stopped");
    // Each create sent its workspace once and nothing more after it stopped.
    expect(sent).toEqual(["workspace.create", "workspace.create"]);
  });
});
