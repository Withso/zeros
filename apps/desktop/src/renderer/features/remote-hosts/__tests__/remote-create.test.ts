// Gate 2.6c: creating on a paired Mac is workspace.create, chats.upsert and
// AGENT_PROMPT, each with its own id. Each step recovers on its own, by its
// own id; a step already done is never sent again, so a lost prompt
// acknowledgement never makes a second workspace. Nothing falls back to Local.
import { describe, expect, it, vi } from "vitest";
import { classifySend, RemoteCreateFlow, RemoteCreates, startRemoteCreate, type RemoteCallResult, type RemoteCreateOps } from "../remote-create";
import { RemoteCreateDrafts } from "../remote-create-drafts";

const id = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, "0")}`;
const HOST = id(1), WS = id(2), CHAT = id(3), TURN = id(4);
const input = { hostId: HOST, repositoryId: "web", chatId: CHAT, prompt: "Fix the build" };

type Sent = { operation: string; destination: unknown; params: Record<string, unknown>; operationId: string };

/** A host that answers each operation from a script; every send gets a fresh id, as the controller gives it. */
function fakeHost(script: Partial<Record<string, (sent: Sent) => RemoteCallResult>> = {}) {
  const sent: Sent[] = [];
  const statuses = new Map<string, RemoteCallResult>();
  const retried: string[] = [];
  const checked: string[] = [];
  let next = 100;
  const ok: Record<string, (s: Sent) => RemoteCallResult> = {
    "workspace.create": s => ({ ok: true, operationId: s.operationId, result: { workspaceId: WS } }),
    "chats.upsert": s => ({ ok: true, operationId: s.operationId, result: { chat: { chatId: CHAT } } }),
    AGENT_PROMPT: s => ({ ok: true, operationId: s.operationId, result: { turnId: TURN } }),
  };
  const ops: RemoteCreateOps = {
    operate: async (destination, operation, params) => {
      const s = { operation, destination, params, operationId: id(next++) };
      sent.push(s);
      return (script[operation] ?? ok[operation])!(s);
    },
    checkStatus: async (_hostId, operationId) => {
      checked.push(operationId);
      return statuses.get(operationId) ?? { ok: false, reason: "uncertain" };
    },
    retry: async (_hostId, operationId) => {
      retried.push(operationId);
      const original = sent.find(s => s.operationId === operationId)!;
      return ok[original.operation]!(original);
    },
  };
  return { ops, sent, statuses, retried, checked, operations: () => sent.map(s => s.operation) };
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

  it("retries only an unconfirmed step, with its original id; an accepted or ambiguous one is never resent", async () => {
    const host = fakeHost({ "chats.upsert": s => ({ ok: false, reason: "uncertain", operationId: s.operationId }) });
    const flow = new RemoteCreateFlow(host.ops, input);
    await flow.run();
    const chatId = host.sent[1]!.operationId;
    host.statuses.set(chatId, { ok: true, result: { state: "accepted" } });
    expect(await flow.recover()).toMatchObject({ phase: "waiting", steps: { chat: { evidence: "accepted" } } });
    await flow.retryStep("chat");
    expect(host.retried).toEqual([]);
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
    expect(await flow.sendPromptAsNew()).toMatchObject({ phase: "done", turnId: TURN });
    expect(host.operations()).toEqual(["workspace.create", "chats.upsert", "AGENT_PROMPT", "AGENT_PROMPT"]);
  });

  it("never sends a prompt that merely may have run as new: it offers Check status and Dismiss", async () => {
    const host = fakeHost({ AGENT_PROMPT: s => ({ ok: false, reason: "host-error", operationId: s.operationId }) });
    const flow = new RemoteCreateFlow(host.ops, input);
    expect(await flow.run()).toMatchObject({ phase: "waiting", steps: { prompt: { status: "uncertain", evidence: "may-have-run" } } });
    expect(flow.stepActions("prompt")).toEqual(["check-status", "dismiss"]);
    expect(await flow.sendPromptAsNew()).toMatchObject({ phase: "waiting", steps: { prompt: { evidence: "may-have-run" } } });
    expect(host.operations()).toEqual(["workspace.create", "chats.upsert", "AGENT_PROMPT"]);
  });

  it("offers the same actions as any uncertain send, and never a new send of the workspace or chat", async () => {
    for (const step of ["workspace.create", "chats.upsert"] as const) {
      const host = fakeHost({ [step]: (s: Sent) => ({ ok: false, reason: "outcome-unknown", operationId: s.operationId }) });
      const flow = new RemoteCreateFlow(host.ops, input);
      await flow.run();
      const name = step === "workspace.create" ? "workspace" : "chat";
      expect(flow.stepActions(name)).toEqual(["dismiss"]);
      expect(await flow.sendPromptAsNew()).toMatchObject({ phase: "waiting" });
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
    const flow = flows.start("one", ops, input);
    const running = flow.run();
    // The create is out when remote workspaces turn off.
    await reached;
    flows.stopAll();
    release();
    expect(await running).toMatchObject({ phase: "stopped" });
    expect(base.operations()).toEqual(["workspace.create"]);
  });
});

describe("a confirmed step whose result this window can't read", () => {
  // What the bridge hands back for a change once access changed while it was out: the outcome, no content.
  const redacted = (s: Sent): RemoteCallResult => ({ ok: true, operationId: s.operationId });

  it("stays confirmed, is never sent again, and holds the chat and prompt until its result is read", async () => {
    const host = fakeHost({ "workspace.create": redacted });
    const flow = new RemoteCreateFlow(host.ops, input);
    expect(await flow.run()).toMatchObject({ phase: "waiting", workspaceId: null, steps: { workspace: { status: "confirmed" }, chat: { status: "todo" } } });
    expect(flow.stepActions("workspace")).toEqual(["check-status"]);
    expect(await flow.run()).toMatchObject({ phase: "waiting" });
    const createId = host.sent[0]!.operationId;
    // Still unreadable, or a status that would downgrade it: it stays confirmed.
    for (const reply of [{ state: "succeeded" }, { state: "unknown" }, { state: "failed" }, { state: "accepted" }]) {
      host.statuses.set(createId, { ok: true, result: reply });
      expect(await flow.recover()).toMatchObject({ phase: "waiting", steps: { workspace: { status: "confirmed", operationId: createId } } });
    }
    expect(host.operations()).toEqual(["workspace.create"]);
    host.statuses.set(createId, { ok: true, result: { state: "succeeded", result: { workspaceId: WS } } });
    expect(await flow.recover()).toMatchObject({ phase: "done", workspaceId: WS, turnId: TURN });
    expect(host.operations()).toEqual(["workspace.create", "chats.upsert", "AGENT_PROMPT"]);
  });

  it("a confirmed prompt with an unreadable turn ends the create: nothing depends on it", async () => {
    const host = fakeHost({ AGENT_PROMPT: redacted });
    const flow = new RemoteCreateFlow(host.ops, input);
    expect(await flow.run()).toMatchObject({ phase: "done", turnId: null, steps: { prompt: { status: "confirmed" } } });
    expect(flow.stepActions("prompt")).toEqual(["check-status"]);
    expect(await flow.sendPromptAsNew()).toMatchObject({ phase: "done" });
    expect(host.operations()).toEqual(["workspace.create", "chats.upsert", "AGENT_PROMPT"]);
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
